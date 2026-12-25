"""All Networks Client Example.

Demonstrates how to create a client that supports all available networks with
optional chain configuration via environment variables.

New chain support should be added here in alphabetic order by network prefix
(e.g., "canton" before "cardano" before "eip155" before "solana" before "tvm").
"""

import asyncio
import os
import sys

from dotenv import load_dotenv
from eth_account import Account

from x402 import x402Client
from x402.http import x402HTTPClient
from x402.http.clients import x402HttpxClient
from x402.mechanisms.canton import ExternalPartySigner, LedgerClient, ScanClient
from x402.mechanisms.canton.exact import ExactCantonClientScheme
from x402.mechanisms.cardano import (
    BlockfrostConfig,
    CardanoProviderConfig,
    ClientCardanoSignerConfig,
    to_client_cardano_signer,
)
from x402.mechanisms.cardano.exact import ExactCardanoClientScheme
from x402.mechanisms.evm import EthAccountSigner
from x402.mechanisms.evm.exact.register import register_exact_evm_client
from x402.mechanisms.svm import KeypairSigner
from x402.mechanisms.svm.exact.register import register_exact_svm_client
from x402.mechanisms.tvm import (
    TVM_MAINNET,
    TVM_PROVIDER_TONAPI,
    TVM_TESTNET,
    WalletV5R1Config,
    WalletV5R1MnemonicSigner,
)
from x402.mechanisms.tvm.exact import ExactTvmClientScheme

# Load environment variables
load_dotenv()


def validate_environment() -> tuple[
    str | None, str | None, str | None, str | None, str | None, str, str
]:
    """Validate required environment variables.

    Returns:
        Tuple of (canton_private_key, cardano_mnemonic, evm_private_key, svm_private_key, tvm_private_key, base_url, endpoint_path).

    Raises:
        SystemExit: If required environment variables are missing.
    """
    canton_private_key = os.getenv("CANTON_PRIVATE_KEY")
    cardano_mnemonic = os.getenv("CARDANO_MNEMONIC")
    evm_private_key = os.getenv("EVM_PRIVATE_KEY")
    svm_private_key = os.getenv("SVM_PRIVATE_KEY")
    tvm_private_key = os.getenv("TVM_PRIVATE_KEY")
    base_url = os.getenv("RESOURCE_SERVER_URL")
    endpoint_path = os.getenv("ENDPOINT_PATH")

    # Validate at least one signer credential is provided
    if (
        not canton_private_key
        and not cardano_mnemonic
        and not evm_private_key
        and not svm_private_key
        and not tvm_private_key
    ):
        print(
            "❌ Configure CANTON_PRIVATE_KEY, CARDANO_MNEMONIC, EVM_PRIVATE_KEY, SVM_PRIVATE_KEY, or TVM_PRIVATE_KEY"
        )
        print("Please copy .env-local to .env and fill in the values.")
        sys.exit(1)

    if not base_url:
        print("❌ RESOURCE_SERVER_URL is required")
        sys.exit(1)

    if not endpoint_path:
        print("❌ ENDPOINT_PATH is required")
        sys.exit(1)

    return (
        canton_private_key,
        cardano_mnemonic,
        evm_private_key,
        svm_private_key,
        tvm_private_key,
        base_url,
        endpoint_path,
    )


async def main() -> None:
    """Main entry point demonstrating httpx with x402 payments."""
    # Validate environment
    (
        canton_private_key,
        cardano_mnemonic,
        evm_private_key,
        svm_private_key,
        tvm_private_key,
        base_url,
        endpoint_path,
    ) = validate_environment()

    # Create x402 client
    client = x402Client()

    # Register the Canton payment scheme if private key provided
    if canton_private_key:
        canton_signer = ExternalPartySigner(
            os.environ["CANTON_PARTY"],
            canton_private_key,
            ledger=LedgerClient(
                os.environ["CANTON_PARTICIPANT_URL"],
                user_id=os.environ["CANTON_USER_ID"],
                synchronizer_id=os.environ["CANTON_SYNCHRONIZER_ID"],
                token=os.getenv("CANTON_TOKEN"),
            ),
            scan=ScanClient(os.environ["CANTON_SCAN_URL"]),
        )
        client.register("canton:*", ExactCantonClientScheme(canton_signer))
        print(f"Initialized Canton party: {canton_signer.party}")

    if cardano_mnemonic:
        network = os.getenv("CARDANO_NETWORK", "cardano:preprod")
        signer = to_client_cardano_signer(
            ClientCardanoSignerConfig(
                cardano_mnemonic,
                network,
                CardanoProviderConfig(
                    blockfrost=BlockfrostConfig(
                        os.getenv(
                            "CARDANO_RPC_URL",
                            "https://cardano-preprod.blockfrost.io/api/v0",
                        ),
                        os.environ["BLOCKFROST_PROJECT_ID"],
                    )
                ),
            )
        )
        client.register("cardano:*", ExactCardanoClientScheme(signer))
        print(f"Initialized Cardano account: {signer.get_address()}")

    # Register EVM payment scheme if private key provided
    if evm_private_key:
        account = Account.from_key(evm_private_key)
        register_exact_evm_client(client, EthAccountSigner(account))
        print(f"Initialized EVM account: {account.address}")

    # Register SVM payment scheme if private key provided
    if svm_private_key:
        svm_signer = KeypairSigner.from_base58(svm_private_key)
        register_exact_svm_client(client, svm_signer)
        print(f"Initialized SVM account: {svm_signer.address}")

    # Register TVM payment scheme if private key provided
    if tvm_private_key:
        tvm_network = os.getenv("TVM_NETWORK", TVM_TESTNET)
        if tvm_network not in {TVM_TESTNET, TVM_MAINNET}:
            print(f"❌ Unsupported TVM network: {tvm_network}")
            sys.exit(1)

        tvm_config = WalletV5R1Config.from_private_key(tvm_network, tvm_private_key)
        tvm_provider = (os.getenv("TVM_PROVIDER") or "").strip().lower()
        tvm_config.provider = tvm_provider or tvm_config.provider
        tvm_config.api_key = (
            os.getenv("TONAPI_API_KEY")
            if tvm_provider == TVM_PROVIDER_TONAPI
            else os.getenv("TONCENTER_API_KEY")
        )
        tvm_config.provider_base_url = (
            os.getenv("TONAPI_BASE_URL")
            if tvm_provider == TVM_PROVIDER_TONAPI
            else os.getenv("TONCENTER_BASE_URL")
        )
        tvm_signer = WalletV5R1MnemonicSigner(tvm_config)
        client.register(tvm_network, ExactTvmClientScheme(tvm_signer))
        print(f"Initialized TVM account: {tvm_signer.address}")

    # Create HTTP client helper for payment response extraction
    http_client = x402HTTPClient(client)

    # Build full URL
    url = f"{base_url}{endpoint_path}"
    print(f"\nMaking request to: {url}\n")

    # Make request using async context manager
    async with x402HttpxClient(
        client, timeout=120.0 if cardano_mnemonic else 30.0
    ) as http:
        response = await http.get(url)
        await response.aread()

        print(f"Response status: {response.status_code}")
        print(f"Response body: {response.text}")

        # Extract and print payment response if present
        try:
            settle_response = http_client.get_payment_settle_response(
                lambda name: response.headers.get(name)
            )
            print(f"\nPayment response: {settle_response.model_dump_json(indent=2)}")
        except ValueError:
            print("\nNo payment response header found")


if __name__ == "__main__":
    asyncio.run(main())

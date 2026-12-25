"""Networks, limits and reason codes of the Canton exact scheme."""

SCHEME_EXACT = "exact"
ASSET_TRANSFER_METHOD = "transfer-factory"
HASHING_SCHEME_VERSION_V2 = "HASHING_SCHEME_VERSION_V2"

# The identifier names the network tier; the synchronizer travels in extra.synchronizerId.
CANTON_MAINNET_CAIP2 = "canton:mainnet"
CANTON_TESTNET_CAIP2 = "canton:testnet"
CANTON_DEVNET_CAIP2 = "canton:devnet"
CANTON_NETWORKS = (CANTON_MAINNET_CAIP2, CANTON_TESTNET_CAIP2, CANTON_DEVNET_CAIP2)

# Ledger Decimals carry 10 fraction digits: 1 CC is 1e10 atomic units.
CANTON_COIN_SYMBOL = "CC"
CANTON_COIN_ALIAS = "canton-coin"
CANTON_COIN_INSTRUMENT_ID = "Amulet"
LEDGER_DECIMALS = 10

# Meta key of the transfer that carries extra.memo.
MEMO_META_KEY = "x402.memo"

MAX_COMPRESSED_BYTES = 8192
MAX_DECOMPRESSED_BYTES = 65536
MAX_SIGNATURE_CHARS = 256
MAX_PREPARED_TX_HASH_CHARS = 128

ERR_AMOUNT_MISMATCH = "invalid_exact_canton_amount_mismatch"
ERR_EXECUTE_BEFORE_TOO_FAR = "invalid_exact_canton_execute_before_too_far"
ERR_EXECUTE_FAILED = "invalid_exact_canton_execute_failed"
ERR_EXPIRED = "invalid_exact_canton_expired"
ERR_FEE_PAYER_MISMATCH = "invalid_exact_canton_fee_payer_mismatch"
ERR_INSTRUMENT_ID_MISMATCH = "invalid_exact_canton_instrument_id_mismatch"
ERR_INSUFFICIENT_INPUTS = "invalid_exact_canton_insufficient_inputs"
ERR_MALFORMED_PAYLOAD = "invalid_exact_canton_malformed_payload"
ERR_MEMO_MISMATCH = "invalid_exact_canton_memo_mismatch"
ERR_MERCHANT_MISMATCH = "invalid_exact_canton_merchant_mismatch"
ERR_MERCHANT_NOT_REGISTERED = "invalid_exact_canton_merchant_not_registered"
ERR_MISSING_PROOF = "invalid_exact_canton_missing_proof"
ERR_PREAPPROVAL_MISSING = "invalid_exact_canton_preapproval_missing"
ERR_SELF_PAYMENT = "invalid_exact_canton_self_payment"
ERR_SIGNATURE_INVALID = "invalid_exact_canton_signature_invalid"
ERR_UNEXPECTED_LEDGER_ERROR = "unexpected_canton_ledger_error"
ERR_INVALID_NETWORK = "invalid_network"
ERR_SETTLEMENT_PENDING = "settlement_pending"
ERR_UNSUPPORTED_SCHEME = "unsupported_scheme"


def is_canton_network(network: str) -> bool:
    """Whether a CAIP-2 identifier names a Canton network."""
    return network in CANTON_NETWORKS

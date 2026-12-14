import { ClearingEvmScheme } from "@x402/base/clearing/client";
import { config } from "dotenv";
import { formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

config();

const NETWORK = "eip155:84532" as const;

const evmPrivateKey = process.env.EVM_PRIVATE_KEY?.trim() as `0x${string}` | undefined;
const operatorUrl = process.env.CLEARING_OPERATOR_URL?.trim();
const accessKey = process.env.CLEARING_ACCESS_KEY?.trim();

/** Fetches and prints the payer's current clearing balance for the open epoch. */
async function main(): Promise<void> {
  if (!evmPrivateKey) {
    console.error("Missing required EVM_PRIVATE_KEY environment variable");
    process.exit(1);
  }

  const signer = privateKeyToAccount(evmPrivateKey);
  const scheme = new ClearingEvmScheme(signer, {
    ...(operatorUrl ? { operatorUrl } : {}),
    ...(accessKey ? { accessKey } : {}),
  });

  const account = await scheme.getAccount(NETWORK);
  console.log(`Account:   ${signer.address}`);
  console.log(`Epoch:     ${account.epoch}`);
  console.log(
    `Spendable: ${formatUnits(BigInt(account.spendable), 6)} USDC (${account.spendable} atomic)`,
  );
  console.log(
    `Received:  ${formatUnits(BigInt(account.received), 6)} USDC (${account.received} atomic)`,
  );
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

import { ClearingEvmScheme } from "@x402/base/clearing/client";
import { config } from "dotenv";
import { privateKeyToAccount } from "viem/accounts";

config();

const NETWORK = "eip155:84532" as const;

const evmPrivateKey = process.env.EVM_PRIVATE_KEY?.trim() as `0x${string}` | undefined;
const rpcUrl =
  process.env.EVM_RPC_URL?.trim() || process.env.BASE_SEPOLIA_RPC_URL?.trim() || undefined;
const operatorUrl = process.env.CLEARING_OPERATOR_URL?.trim();
const accessKey = process.env.CLEARING_ACCESS_KEY?.trim();

/** Deposits USDC into the clearing settlement contract and waits for spendable balance. */
async function main(): Promise<void> {
  const amount = process.argv
    .slice(2)
    .filter(arg => arg !== "--")[0]
    ?.trim();
  if (!amount) {
    console.error("Usage: pnpm dev:deposit -- <amountUSDC> (e.g. 1.01 or $1.01)");
    process.exit(1);
  }
  if (!evmPrivateKey) {
    console.error("Missing required EVM_PRIVATE_KEY environment variable");
    process.exit(1);
  }

  const signer = privateKeyToAccount(evmPrivateKey);
  const scheme = new ClearingEvmScheme(signer, {
    ...(operatorUrl ? { operatorUrl } : {}),
    ...(accessKey ? { accessKey } : {}),
  });

  const before = await scheme.getAccount(NETWORK);
  console.log(`Depositing ${amount} for ${signer.address}`);
  console.log(`Spendable before: ${before.spendable} (atomic USDC)`);

  const result = await scheme.deposit(NETWORK, amount, rpcUrl ? { rpcUrl } : undefined);
  console.log(`approve: ${result.approveTxHash}`);
  console.log(`deposit: ${result.depositTxHash}`);
  console.log(`Spendable now: ${result.spendable ?? "unknown"} (atomic USDC)`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

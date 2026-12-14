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

/** Requests a clearing withdrawal from the operator and claims the payout on Base Sepolia. */
async function main(): Promise<void> {
  const cliArg = process.argv
    .slice(2)
    .filter(arg => arg !== "--")[0]
    ?.trim();
  if (!cliArg) {
    console.error("Usage: pnpm dev:withdraw -- <amountUSDC> | all (e.g. 0.5 or all)");
    process.exit(1);
  }
  if (!evmPrivateKey) {
    console.error("Missing required EVM_PRIVATE_KEY environment variable");
    process.exit(1);
  }

  const amountOrAll = cliArg.toLowerCase() === "all" ? "all" : cliArg;
  const signer = privateKeyToAccount(evmPrivateKey);
  const scheme = new ClearingEvmScheme(signer, {
    ...(operatorUrl ? { operatorUrl } : {}),
    ...(accessKey ? { accessKey } : {}),
  });

  const open = await scheme.getAccount(NETWORK);
  console.log(`Withdrawing ${amountOrAll} for ${signer.address}`);
  console.log(`Open epoch: ${open.epoch}, spendable: ${open.spendable} (atomic USDC)`);

  const result = await scheme.withdraw(NETWORK, amountOrAll, rpcUrl ? { rpcUrl } : undefined);
  console.log({
    id: result.id,
    epoch: result.epoch,
    released: result.released.toString(),
    transaction: result.claimTxHash,
  });
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

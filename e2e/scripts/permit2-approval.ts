/**
 * Permit2 Approval Script
 *
 * Thin CLI wrapper around `src/permit2.ts`. Manages Permit2 allowance for the
 * client wallet (grant unlimited approval or revoke existing approval).
 *
 * Usage:
 *   pnpm tsx scripts/permit2-approval.ts approve [tokenAddress]
 *   pnpm tsx scripts/permit2-approval.ts revoke  [tokenAddress]
 *
 * If tokenAddress is not provided, processes all known tokens.
 *
 * Environment variables required:
 *   CLIENT_EVM_PRIVATE_KEY - Private key of the client wallet
 */

import { config } from 'dotenv';
import {
  ensurePermit2Approved,
  logPermit2TokenStates,
  revokePermit2Approval,
} from '../src/permit2';

config();

async function main() {
  const action = process.argv[2];
  const tokenAddressArg = process.argv[3];

  if (!action || (action !== 'approve' && action !== 'revoke')) {
    console.log(`
Permit2 Approval Script

Usage:
  pnpm tsx scripts/permit2-approval.ts approve [tokenAddress]
  pnpm tsx scripts/permit2-approval.ts revoke  [tokenAddress]

If tokenAddress is not provided, processes all known tokens (USDC and MockERC20).

Environment variables required:
  CLIENT_EVM_PRIVATE_KEY - Private key of the client wallet
`);
    process.exit(1);
  }

  if (!process.env.CLIENT_EVM_PRIVATE_KEY) {
    console.error('❌ CLIENT_EVM_PRIVATE_KEY environment variable is required');
    process.exit(1);
  }

  const evm = {
    caip2: process.env.EVM_NETWORK || 'eip155:84532',
    rpcUrl: process.env.EVM_RPC_URL,
  };

  await logPermit2TokenStates(evm, tokenAddressArg, console.log);

  const ok =
    action === 'revoke'
      ? await revokePermit2Approval(evm, tokenAddressArg, { logFn: console.log })
      : await ensurePermit2Approved(evm, tokenAddressArg, { logFn: console.log });

  if (!ok) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error('Error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});

import {
  createPublicClient,
  createWalletClient,
  formatUnits,
  getAddress,
  http,
  parseAbi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import type { NetworkConfig } from './networks/networks';
import { errorLog, verboseLog } from './logger';

/** Permit2 canonical address (same on all EVM chains). */
export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3' as const;

/** Maximum uint256 for unlimited Permit2 approval. */
export const MAX_UINT256 = 2n ** 256n - 1n;

export interface KnownPermit2Token {
  address: `0x${string}`;
  decimals: number;
  name: string;
}

export const KNOWN_PERMIT2_TOKENS_BY_NETWORK: Record<string, Record<string, KnownPermit2Token>> = {
  'eip155:84532': {
    USDC: {
      address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      decimals: 6,
      name: 'USDC',
    },
    MockERC20: {
      address: '0xeED520980fC7C7B4eB379B96d61CEdea2423005a',
      decimals: 6,
      name: 'MockERC20',
    },
  },
  'eip155:8453': {
    USDC: {
      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      decimals: 6,
      name: 'USDC',
    },
  },
};

export const erc20ApprovalAbi = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
]);

const PERMIT2_POLL_INTERVAL_MS = 250;
const ALLOWANCE_PROPAGATION_TIMEOUT_MS = 5_000;
const ALLOWANCE_PROPAGATION_INTERVAL_MS = 200;

function createPermit2Clients(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  privateKey: string,
) {
  const chain = evm.caip2 === 'eip155:8453' ? base : baseSepolia;
  const account = privateKeyToAccount(privateKey as `0x${string}`);
  const transport = http(evm.rpcUrl);

  const publicClient = createPublicClient({
    chain,
    transport,
    pollingInterval: PERMIT2_POLL_INTERVAL_MS,
  });
  const walletClient = createWalletClient({
    account,
    chain,
    transport,
  });

  return {
    key: `${evm.caip2}::${evm.rpcUrl ?? ''}::${privateKey}`,
    account,
    publicClient,
    walletClient,
  };
}

type CachedPermit2Clients = ReturnType<typeof createPermit2Clients>;

let cachedClients: CachedPermit2Clients | null = null;

function getPermit2Clients(evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>): CachedPermit2Clients {
  const privateKey = process.env.CLIENT_EVM_PRIVATE_KEY;
  if (!privateKey) {
    throw new Error('CLIENT_EVM_PRIVATE_KEY environment variable is required');
  }

  const cacheKey = `${evm.caip2}::${evm.rpcUrl ?? ''}::${privateKey}`;
  if (cachedClients && cachedClients.key === cacheKey) {
    return cachedClients;
  }

  const created = createPermit2Clients(evm, privateKey);
  cachedClients = created;
  return created;
}

export function resolveTokensToProcess(
  caip2: string,
  tokenAddress?: string,
): KnownPermit2Token[] {
  const known = Object.values(
    KNOWN_PERMIT2_TOKENS_BY_NETWORK[caip2] ?? KNOWN_PERMIT2_TOKENS_BY_NETWORK['eip155:84532'],
  );

  if (!tokenAddress) {
    return known;
  }

  const normalized = getAddress(tokenAddress) as `0x${string}`;
  const match = known.find(token => getAddress(token.address) === normalized);
  if (match) {
    return [match];
  }

  return [{ address: normalized, decimals: 6, name: normalized }];
}

function isRetryableNonceError(err: Error): boolean {
  const msg = err.message.toLowerCase();
  return (
    msg.includes('nonce') ||
    msg.includes('replacement') ||
    msg.includes('underpriced')
  );
}

async function waitForAllowanceState(
  publicClient: CachedPermit2Clients['publicClient'],
  tokenAddress: `0x${string}`,
  owner: `0x${string}`,
  predicate: (allowance: bigint) => boolean,
): Promise<boolean> {
  const deadline = Date.now() + ALLOWANCE_PROPAGATION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const allowance = await publicClient.readContract({
      address: tokenAddress,
      abi: erc20ApprovalAbi,
      functionName: 'allowance',
      args: [owner, PERMIT2_ADDRESS],
    });
    if (predicate(allowance)) {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, ALLOWANCE_PROPAGATION_INTERVAL_MS));
  }
  return false;
}

async function setPermit2Allowance(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  targetAmount: bigint,
  tokenAddress?: string,
  options?: { logFn?: (msg: string) => void },
): Promise<boolean> {
  const logFn = options?.logFn ?? verboseLog;
  const actionLabel = targetAmount === 0n ? 'Revoke' : 'Approve';

  try {
    const { account, publicClient, walletClient } = getPermit2Clients(evm);
    const tokens = resolveTokensToProcess(evm.caip2, tokenAddress);

    for (const token of tokens) {
      const currentAllowance = await publicClient.readContract({
        address: token.address,
        abi: erc20ApprovalAbi,
        functionName: 'allowance',
        args: [account.address, PERMIT2_ADDRESS],
      });

      if (targetAmount === 0n && currentAllowance === 0n) {
        logFn(`  ✅ ${token.name}: Permit2 approval already revoked (allowance is 0)`);
        continue;
      }
      if (targetAmount === MAX_UINT256 && currentAllowance === MAX_UINT256) {
        logFn(`  ✅ ${token.name}: Permit2 already has unlimited approval`);
        continue;
      }

      logFn(
        targetAmount === 0n
          ? `  🔓 ${token.name}: Revoking Permit2 approval...`
          : `  🔓 ${token.name}: Granting unlimited Permit2 approval...`,
      );

      let hash: `0x${string}` | undefined;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          await new Promise(resolve => setTimeout(resolve, 250 * attempt));
        }
        try {
          const nonce = await publicClient.getTransactionCount({
            address: account.address,
            blockTag: 'pending',
          });
          hash = await walletClient.writeContract({
            account,
            chain: walletClient.chain,
            address: token.address,
            abi: erc20ApprovalAbi,
            functionName: 'approve',
            args: [PERMIT2_ADDRESS, targetAmount],
            nonce,
          });
          break;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (!isRetryableNonceError(lastErr)) {
            break;
          }
        }
      }

      if (!hash) {
        const errLine = lastErr?.message.split('\n')[0]?.trim() ?? 'unknown error';
        errorLog(`  ❌ Permit2 ${actionLabel.toLowerCase()} failed for ${token.name}: ${errLine}`);
        return false;
      }

      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        errorLog(`  ❌ Permit2 ${actionLabel.toLowerCase()} transaction reverted: ${hash}`);
        return false;
      }

      const propagated = await waitForAllowanceState(
        publicClient,
        token.address,
        account.address,
        targetAmount === 0n
          ? allowance => allowance === 0n
          : allowance => allowance >= targetAmount,
      );
      if (!propagated) {
        logFn(`  ⚠️  ${token.name}: allowance read not yet updated on RPC after receipt ${hash}`);
      }

      logFn(`  ✅ ${token.name}: Permit2 ${actionLabel.toLowerCase()} confirmed (tx: ${hash})`);
    }

    return true;
  } catch (err) {
    errorLog(
      `  ❌ Permit2 ${actionLabel.toLowerCase()} error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Check whether any target token currently has a non-zero Permit2 allowance.
 */
export async function hasNonZeroPermit2Allowance(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  tokenAddress?: string,
): Promise<boolean> {
  const { account, publicClient } = getPermit2Clients(evm);
  const tokens = resolveTokensToProcess(evm.caip2, tokenAddress);
  const allowances = await Promise.all(
    tokens.map(token =>
      publicClient.readContract({
        address: token.address,
        abi: erc20ApprovalAbi,
        functionName: 'allowance',
        args: [account.address, PERMIT2_ADDRESS],
      }),
    ),
  );
  return allowances.some(allowance => allowance > 0n);
}

/**
 * Check whether any target token lacks unlimited Permit2 allowance.
 */
export async function needsPermit2Approval(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  tokenAddress?: string,
): Promise<boolean> {
  const { account, publicClient } = getPermit2Clients(evm);
  const tokens = resolveTokensToProcess(evm.caip2, tokenAddress);
  const allowances = await Promise.all(
    tokens.map(token =>
      publicClient.readContract({
        address: token.address,
        abi: erc20ApprovalAbi,
        functionName: 'allowance',
        args: [account.address, PERMIT2_ADDRESS],
      }),
    ),
  );
  return allowances.some(allowance => allowance < MAX_UINT256);
}

/**
 * Ensure Permit2 has unlimited allowance for `tokenAddress` (or all known tokens
 * on the network if omitted), waiting deterministically for the onchain receipt.
 */
export async function ensurePermit2Approved(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  tokenAddress?: string,
  options?: { logFn?: (msg: string) => void },
): Promise<boolean> {
  return setPermit2Allowance(evm, MAX_UINT256, tokenAddress, options);
}

/**
 * Revoke Permit2 allowance (set to 0) for `tokenAddress` (or all known tokens
 * on the network if omitted), waiting deterministically for the receipt and
 * verifying `allowance === 0n`.
 */
export async function revokePermit2Approval(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  tokenAddress?: string,
  options?: { logFn?: (msg: string) => void },
): Promise<boolean> {
  return setPermit2Allowance(evm, 0n, tokenAddress, options);
}

/** Read and print balances + Permit2 allowances (used by the standalone CLI script). */
export async function logPermit2TokenStates(
  evm: Pick<NetworkConfig, 'caip2' | 'rpcUrl'>,
  tokenAddress?: string,
  logFn: (msg: string) => void = console.log,
): Promise<void> {
  const { account, publicClient } = getPermit2Clients(evm);
  const chainName = evm.caip2 === 'eip155:8453' ? base.name : baseSepolia.name;
  const tokens = resolveTokensToProcess(evm.caip2, tokenAddress);

  logFn(`\n🔑 Wallet: ${account.address}`);
  logFn(`📍 Network: ${chainName} (${evm.caip2})`);
  logFn(`🔐 Permit2: ${PERMIT2_ADDRESS}\n`);

  for (const token of tokens) {
    const [balance, allowance] = await Promise.all([
      publicClient.readContract({
        address: token.address,
        abi: erc20ApprovalAbi,
        functionName: 'balanceOf',
        args: [account.address],
      }),
      publicClient.readContract({
        address: token.address,
        abi: erc20ApprovalAbi,
        functionName: 'allowance',
        args: [account.address, PERMIT2_ADDRESS],
      }),
    ]);

    const formattedBalance = `${formatUnits(balance, token.decimals)} ${token.name}`;
    const formattedAllowance =
      allowance === MAX_UINT256
        ? 'unlimited'
        : `${formatUnits(allowance, token.decimals)} ${token.name}`;

    logFn(`💰 ${token.name} (${token.address})`);
    logFn(`   💵 Balance: ${formattedBalance}`);
    logFn(`   📋 Permit2 Allowance: ${formattedAllowance}`);
  }
  logFn('');
}

import { describe, expect, it, vi } from "vitest";
import { hashTypedData, recoverAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";

import { ClearingEvmScheme } from "../../../src/clearing/client/scheme";
import {
  buildWithdrawalTypedData,
  parseClearingLedgerAmount,
  type ClearingPublicClient,
  type ClearingWalletClient,
} from "../../../src/clearing/client/ledger";
import {
  CLEARING_CANONICAL_OPERATOR_URLS,
  CLEARING_MAX_U64,
} from "../../../src/clearing/constants";
import { ClearingOperatorError } from "../../../src/clearing/operator";
import { deploymentId } from "../../../src/clearing/signature";
import type { ResolvedClearingDeployment } from "../../../src/clearing/types";
import { FEE_ACCOUNT, NETWORK, PAYER_KEY, SELLER, USDC } from "../../helpers/fakeOperator";

const CANONICAL: ResolvedClearingDeployment = {
  network: NETWORK,
  asset: USDC,
  operator: "0x6473E0E83Eb43fA19c144f09d08D5165F64F30F2",
  feeAccount: FEE_ACCOUNT,
  operatorUrl: CLEARING_CANONICAL_OPERATOR_URLS[NETWORK]!,
  epochSeconds: 60,
  settlement: "0x8De03F800104B52a9105475d1213E2e614f8C561",
  salt: "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca",
};
const DEPLOYMENT_ID = deploymentId(CANONICAL);
const PAYER = privateKeyToAccount(PAYER_KEY);
const OTHER_ACCOUNT = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

const APPROVE_HASH = ("0x" + "aa".repeat(32)) as Hex;
const DEPOSIT_HASH = ("0x" + "bb".repeat(32)) as Hex;
const CLAIM_HASH = ("0x" + "cc".repeat(32)) as Hex;
const PROOF = ("0x" + "12".repeat(64)) as Hex;

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function createMockClients(opts?: { revertOnHash?: Hex }) {
  const writes: Array<{
    address: Hex;
    functionName: string;
    args?: readonly unknown[];
  }> = [];
  const receiptsWaited: Hex[] = [];
  const hashes = [APPROVE_HASH, DEPOSIT_HASH, CLAIM_HASH];
  let idx = 0;

  const walletClient: ClearingWalletClient = {
    writeContract: vi.fn(async params => {
      writes.push({
        address: params.address,
        functionName: params.functionName,
        args: params.args,
      });
      return hashes[idx++] ?? CLAIM_HASH;
    }),
  };

  const publicClient: ClearingPublicClient = {
    waitForTransactionReceipt: vi.fn(async ({ hash }) => {
      receiptsWaited.push(hash);
      return { status: opts?.revertOnHash === hash ? "reverted" : "success" };
    }),
  };

  return { walletClient, publicClient, writes, receiptsWaited };
}

describe("clearing client ledger helpers", () => {
  it("parses Money and bigint amounts and enforces decimal and uint64 limits", () => {
    expect(parseClearingLedgerAmount("$1.50", 6)).toBe(1_500_000n);
    expect(parseClearingLedgerAmount("2.25 USDC", 6)).toBe(2_250_000n);
    expect(parseClearingLedgerAmount(0.5, 6)).toBe(500_000n);
    expect(parseClearingLedgerAmount(1000n, 6)).toBe(1000n);

    expect(() => parseClearingLedgerAmount("1 ETH", 6)).toThrow(/USD or USDC/);
    expect(() => parseClearingLedgerAmount("0.0000001", 6)).toThrow(/decimal places/);
    expect(() => parseClearingLedgerAmount(0n, 6)).toThrow(/greater than zero/);
    expect(() => parseClearingLedgerAmount(-5n, 6)).toThrow(/greater than zero/);
    expect(() => parseClearingLedgerAmount(CLEARING_MAX_U64 + 1n, 6)).toThrow(/uint64/);
  });

  it("builds EIP-712 Withdrawal typed data that signs and recovers to the account", async () => {
    const td = buildWithdrawalTypedData(CANONICAL, {
      epoch: 42n,
      account: PAYER.address,
      amount: CLEARING_MAX_U64,
      tag: 0n,
    });
    expect(td.domain).toEqual({
      name: "Base Micropayments",
      version: "1",
      chainId: 84532,
      verifyingContract: CANONICAL.settlement,
      salt: CANONICAL.salt,
    });
    const sig = await PAYER.signTypedData(td);
    const digest = hashTypedData(td);
    const recovered = await recoverAddress({ hash: digest, signature: sig });
    expect(recovered.toLowerCase()).toBe(PAYER.address.toLowerCase());
  });

  it("reads account state via getAccount and rejects unknown networks", async () => {
    const fetchMock: typeof fetch = vi.fn(async input => {
      const url = String(input);
      expect(url).toBe(`${CANONICAL.operatorUrl}/v1/accounts/${PAYER.address}`);
      return jsonResponse({
        open: {
          epoch: "12",
          spendable: "5000000",
          received: "250000",
          deploymentId: DEPLOYMENT_ID,
        },
      });
    });

    const scheme = new ClearingEvmScheme(PAYER, {
      deployment: CANONICAL,
      fetch: fetchMock,
    });

    const account = await scheme.getAccount(NETWORK);
    expect(account).toEqual({
      epoch: "12",
      spendable: "5000000",
      received: "250000",
      deploymentId: DEPLOYMENT_ID,
    });

    await expect(scheme.getAccount("eip155:1")).rejects.toThrow(/not a pinned deployment/);
  });

  it("deposits ERC-20 via approve + settlement.deposit and waits for spendable balance", async () => {
    let accountReads = 0;
    const fetchMock: typeof fetch = vi.fn(async () => {
      accountReads += 1;
      const spendable = accountReads < 3 ? "1000000" : "2500000";
      return jsonResponse({
        open: {
          epoch: "12",
          spendable,
          received: "0",
          deploymentId: DEPLOYMENT_ID,
        },
      });
    });

    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });
    const { walletClient, publicClient, writes, receiptsWaited } = createMockClients();

    const result = await scheme.deposit(NETWORK, "$1.50", {
      walletClient,
      publicClient,
      pollIntervalMs: 1,
    });

    expect(result).toEqual({
      amount: 1_500_000n,
      approveTxHash: APPROVE_HASH,
      depositTxHash: DEPOSIT_HASH,
      spendable: 2_500_000n,
    });
    expect(writes).toEqual([
      {
        address: CANONICAL.asset,
        functionName: "approve",
        args: [CANONICAL.settlement, 1_500_000n],
      },
      {
        address: CANONICAL.settlement,
        functionName: "deposit",
        args: [1_500_000n],
      },
    ]);
    expect(receiptsWaited).toEqual([APPROVE_HASH, DEPOSIT_HASH]);
    expect(accountReads).toBe(3);
  });

  it("supports waitForSpendable: false and rejects reverted deposit transactions", async () => {
    const fetchMock: typeof fetch = vi.fn();
    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });
    const { walletClient, publicClient } = createMockClients();

    const result = await scheme.deposit(NETWORK, 2_000_000n, {
      walletClient,
      publicClient,
      waitForSpendable: false,
    });
    expect(result).toEqual({
      amount: 2_000_000n,
      approveTxHash: APPROVE_HASH,
      depositTxHash: DEPOSIT_HASH,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const reverted = createMockClients({ revertOnHash: DEPOSIT_HASH });
    await expect(
      scheme.deposit(NETWORK, "$1", {
        walletClient: reverted.walletClient,
        publicClient: reverted.publicClient,
        waitForSpendable: false,
      }),
    ).rejects.toThrow(/reverted/);
  });

  it("withdraws 'all' by signing EIP-712 Withdrawal, polling status & payout, and claiming onchain", async () => {
    let withdrawalPolls = 0;
    let payoutPolls = 0;
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v1/accounts/${PAYER.address}`)) {
        return jsonResponse({
          open: {
            epoch: "15",
            spendable: "3000000",
            received: "0",
            deploymentId: DEPLOYMENT_ID,
          },
        });
      }
      if (url.endsWith("/v1/withdrawals") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse(
          {
            id: "wd-1",
            epoch: "15",
            account: PAYER.address,
            status: "requested",
            released: null,
          },
          201,
        );
      }
      if (url.endsWith("/v1/withdrawals/wd-1")) {
        withdrawalPolls += 1;
        if (withdrawalPolls === 1) {
          return new Response("busy", { status: 503 });
        }
        if (withdrawalPolls === 2) {
          return jsonResponse({
            id: "wd-1",
            epoch: "15",
            account: PAYER.address,
            status: "cut",
            released: null,
          });
        }
        return jsonResponse({
          id: "wd-1",
          epoch: "15",
          account: PAYER.address,
          status: "ready",
          released: "3000000",
        });
      }
      if (url.endsWith(`/v1/epochs/15/payouts/${PAYER.address}`)) {
        payoutPolls += 1;
        if (payoutPolls === 1) {
          return jsonResponse({ error: { code: "unknown_epoch", message: "not yet" } }, 404);
        }
        return jsonResponse({
          epoch: 15,
          index: 7402,
          proof: PROOF,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });
    const { walletClient, publicClient, writes } = createMockClients();

    const result = await scheme.withdraw(NETWORK, "all", {
      walletClient,
      publicClient,
      pollIntervalMs: 1,
    });

    expect(result).toEqual({
      id: "wd-1",
      epoch: "15",
      released: 3_000_000n,
      claimTxHash: APPROVE_HASH,
    });
    expect(capturedBody).toMatchObject({
      account: PAYER.address,
      withdrawal: {
        action: "all",
        deployment: DEPLOYMENT_ID,
        epoch: "15",
        tag: "0",
      },
    });
    const td = buildWithdrawalTypedData(CANONICAL, {
      epoch: 15n,
      account: PAYER.address,
      amount: CLEARING_MAX_U64,
      tag: 0n,
    });
    const recovered = await recoverAddress({
      hash: hashTypedData(td),
      signature: capturedBody!.signature as Hex,
    });
    expect(recovered.toLowerCase()).toBe(PAYER.address.toLowerCase());

    expect(writes).toEqual([
      {
        address: CANONICAL.settlement,
        functionName: "withdrawPayout",
        args: [15n, PROOF],
      },
    ]);
    expect(withdrawalPolls).toBe(3);
    expect(payoutPolls).toBe(2);
  });

  it("withdraws a specific amount and rejects zero/insufficient spendable, invalid status, or no_payout", async () => {
    let spendable = "1000000";
    let withdrawalStatus = "ready";
    let released: string | null = "500000";
    let payoutNoPayout = false;
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v1/accounts/${PAYER.address}`)) {
        return jsonResponse({
          open: { epoch: "20", spendable, received: "0", deploymentId: DEPLOYMENT_ID },
        });
      }
      if (url.endsWith("/v1/withdrawals") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse(
          {
            id: "wd-2",
            epoch: "20",
            account: PAYER.address,
            status: withdrawalStatus,
            released,
          },
          201,
        );
      }
      if (url.endsWith("/v1/withdrawals/wd-2")) {
        return jsonResponse({
          id: "wd-2",
          epoch: "20",
          account: PAYER.address,
          status: "unexpected_status",
          released: null,
        });
      }
      if (url.endsWith(`/v1/epochs/20/payouts/${PAYER.address}`)) {
        if (payoutNoPayout) {
          return jsonResponse({ error: { code: "no_payout", message: "no payout" } }, 404);
        }
        return jsonResponse({ epoch: 20, index: 1, proof: PROOF });
      }
      return new Response("not found", { status: 404 });
    });

    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });
    const { walletClient, publicClient } = createMockClients();

    const ok = await scheme.withdraw(NETWORK, "$0.50", {
      walletClient,
      publicClient,
      tag: 7n,
      pollIntervalMs: 1,
    });
    expect(ok.released).toBe(500_000n);
    expect(capturedBody).toMatchObject({
      withdrawal: {
        action: "amount",
        amount: "500000",
        epoch: "20",
        tag: "7",
      },
    });

    await expect(
      scheme.withdraw(NETWORK, "$2.00", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/spendable/);

    spendable = "0";
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/spendable balance is zero/);

    spendable = "1000000";
    withdrawalStatus = "requested";
    released = null;
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toBeInstanceOf(ClearingOperatorError);

    withdrawalStatus = "ready";
    released = "0";
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/released zero/);

    released = "500000";
    payoutNoPayout = true;
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toMatchObject({ code: "no_payout", status: 404 });
  });

  it("surfaces malformed operator responses as ClearingOperatorError", async () => {
    const fetchMock: typeof fetch = vi.fn(async () => jsonResponse({ wrong: true }));
    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });
    await expect(scheme.getAccount(NETWORK)).rejects.toBeInstanceOf(ClearingOperatorError);
  });

  it("rejects out-of-range pollIntervalMs and waitTimeoutMs values", async () => {
    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: vi.fn() });
    const { walletClient, publicClient, writes } = createMockClients();
    await expect(
      scheme.deposit(NETWORK, "$1", {
        walletClient,
        publicClient,
        waitForSpendable: false,
        pollIntervalMs: 2_147_483_648,
      }),
    ).rejects.toThrow(/pollIntervalMs/);

    await expect(
      scheme.deposit(NETWORK, "$1", {
        walletClient,
        publicClient,
        waitForSpendable: false,
        waitTimeoutMs: 0,
      }),
    ).rejects.toThrow(/waitTimeoutMs/);
    expect(writes).toEqual([]);
  });

  it("retries transient 503 and transport errors while waiting for deposit spendable balance", async () => {
    let calls = 0;
    const fetchMock: typeof fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          open: { epoch: "12", spendable: "1000000", received: "0", deploymentId: DEPLOYMENT_ID },
        });
      }
      if (calls === 2) {
        return new Response("busy", { status: 503 });
      }
      if (calls === 3) {
        throw new TypeError("socket hang up");
      }
      return jsonResponse({
        open: { epoch: "12", spendable: "2500000", received: "0", deploymentId: DEPLOYMENT_ID },
      });
    });

    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });
    const { walletClient, publicClient } = createMockClients();

    const result = await scheme.deposit(NETWORK, "$1.50", {
      walletClient,
      publicClient,
      pollIntervalMs: 1,
      waitTimeoutMs: 5_000,
    });

    expect(result).toEqual({
      amount: 1_500_000n,
      approveTxHash: APPROVE_HASH,
      depositTxHash: DEPOSIT_HASH,
      spendable: 2_500_000n,
    });
    expect(calls).toBe(4);
  });

  it("includes approve and deposit tx hashes when spendable wait times out or fails", async () => {
    const timeoutFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({
        open: { epoch: "12", spendable: "1000000", received: "0", deploymentId: DEPLOYMENT_ID },
      }),
    );

    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: timeoutFetch });
    const timeoutClients = createMockClients();

    await expect(
      scheme.deposit(NETWORK, "$1.00", {
        walletClient: timeoutClients.walletClient,
        publicClient: timeoutClients.publicClient,
        pollIntervalMs: 5,
        waitTimeoutMs: 15,
      }),
    ).rejects.toThrow(
      new RegExp(`approveTxHash=${APPROVE_HASH}.*depositTxHash=${DEPOSIT_HASH}.*within 15ms`),
    );

    let errorCalls = 0;
    const nonRetryableFetch: typeof fetch = vi.fn(async () => {
      errorCalls += 1;
      if (errorCalls === 1) {
        return jsonResponse({
          open: { epoch: "12", spendable: "1000000", received: "0", deploymentId: DEPLOYMENT_ID },
        });
      }
      return jsonResponse({ error: { code: "unauthorized", message: "bad key" } }, 401);
    });

    const errScheme = new ClearingEvmScheme(PAYER, {
      deployment: CANONICAL,
      fetch: nonRetryableFetch,
    });
    const errClients = createMockClients();

    await expect(
      errScheme.deposit(NETWORK, "$1.00", {
        walletClient: errClients.walletClient,
        publicClient: errClients.publicClient,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(new RegExp(`approveTxHash=${APPROVE_HASH}.*depositTxHash=${DEPOSIT_HASH}`));
  });

  it("lazily resolves and pins GET /v1/deployment on first async call, deduplicating and retrying on failure", async () => {
    let deploymentFetches = 0;
    let failFirst = true;
    const deploymentBody = {
      deploymentId: DEPLOYMENT_ID,
      chainId: "84532",
      settlement: CANONICAL.settlement,
      salt: CANONICAL.salt,
      operator: CANONICAL.operator,
      feeAccount: CANONICAL.feeAccount,
      asset: CANONICAL.asset,
      epochSeconds: 60,
    };
    const fetchMock: typeof fetch = vi.fn(async input => {
      const url = String(input);
      if (url === `${CANONICAL.operatorUrl}/v1/deployment`) {
        deploymentFetches += 1;
        if (failFirst) {
          failFirst = false;
          return jsonResponse({ error: { code: "busy", message: "try again" } }, 503);
        }
        return jsonResponse(deploymentBody);
      }
      if (url === `${CANONICAL.operatorUrl}/v1/accounts/${PAYER.address}`) {
        return jsonResponse({
          open: { epoch: "12", spendable: "5000000", received: "0", deploymentId: DEPLOYMENT_ID },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const scheme = new ClearingEvmScheme(PAYER, { fetch: fetchMock });
    expect(deploymentFetches).toBe(0);

    // First attempt fails transiently; pending promise must clear so retry succeeds
    await expect(scheme.getAccount(NETWORK)).rejects.toBeInstanceOf(ClearingOperatorError);
    expect(deploymentFetches).toBe(1);

    // Concurrent calls share a single GET /v1/deployment request and pin the deployment
    const [a1, a2] = await Promise.all([scheme.getAccount(NETWORK), scheme.getAccount(NETWORK)]);
    expect(deploymentFetches).toBe(2);
    expect(a1.spendable).toBe("5000000");
    expect(a2.spendable).toBe("5000000");

    // Subsequent calls reuse the pinned deployment without re-fetching /v1/deployment
    await scheme.getAccount(NETWORK);
    expect(deploymentFetches).toBe(2);
  });

  it("rejects mismatched deposit sender account and mismatched chain up front", async () => {
    const fetchMock: typeof fetch = vi.fn(async () =>
      jsonResponse({
        open: { epoch: "12", spendable: "1000000", received: "0", deploymentId: DEPLOYMENT_ID },
      }),
    );
    const scheme = new ClearingEvmScheme(PAYER, { deployment: CANONICAL, fetch: fetchMock });

    // Mismatched walletClient.account
    const { walletClient: wrongAcctWallet, publicClient } = createMockClients();
    wrongAcctWallet.account = OTHER_ACCOUNT;
    await expect(
      scheme.deposit(NETWORK, "$1.00", { walletClient: wrongAcctWallet, publicClient }),
    ).rejects.toThrow(/deposit sender.*does not match signer address/);
    expect(wrongAcctWallet.writeContract).not.toHaveBeenCalled();

    // Mismatched options.account (string address on walletClient)
    const { walletClient: wrongAddrWallet } = createMockClients();
    wrongAddrWallet.account = SELLER;
    await expect(
      scheme.deposit(NETWORK, "$1.00", { walletClient: wrongAddrWallet, publicClient }),
    ).rejects.toThrow(/deposit sender.*does not match signer address/);
    expect(wrongAddrWallet.writeContract).not.toHaveBeenCalled();

    // Mismatched options.account without walletClient
    await expect(
      scheme.deposit(NETWORK, "$1.00", {
        account: OTHER_ACCOUNT,
        publicClient,
        rpcUrl: "http://127.0.0.1:8545",
      }),
    ).rejects.toThrow(/deposit sender.*does not match signer address/);

    // Mismatched walletClient.chain (Base mainnet 8453 vs deployment Base Sepolia 84532)
    const { walletClient: wrongChainWallet } = createMockClients();
    wrongChainWallet.account = PAYER;
    wrongChainWallet.chain = base;
    await expect(
      scheme.deposit(NETWORK, "$1.00", { walletClient: wrongChainWallet, publicClient }),
    ).rejects.toThrow(/walletClient chain id \(8453\) does not match/);
    expect(wrongChainWallet.writeContract).not.toHaveBeenCalled();

    // Mismatched publicClient.chain
    const { walletClient: okWallet, publicClient: wrongChainPublic } = createMockClients();
    okWallet.account = PAYER;
    okWallet.chain = baseSepolia;
    wrongChainPublic.chain = base;
    await expect(
      scheme.deposit(NETWORK, "$1.00", {
        walletClient: okWallet,
        publicClient: wrongChainPublic,
      }),
    ).rejects.toThrow(/publicClient chain id \(8453\) does not match/);

    // Mismatched options.chain on withdraw
    await expect(
      scheme.withdraw(NETWORK, "all", {
        walletClient: okWallet,
        publicClient,
        chain: base,
      }),
    ).rejects.toThrow(/chain id \(8453\) does not match/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("bounds waitForWithdrawalReady and waitForPayout with waitTimeoutMs and reports id and epoch", async () => {
    const readyTimeoutFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith(`/v1/accounts/${PAYER.address}`)) {
        return jsonResponse({
          open: { epoch: "42", spendable: "1000000", received: "0", deploymentId: DEPLOYMENT_ID },
        });
      }
      if (url.endsWith("/v1/withdrawals") && method === "POST") {
        return jsonResponse(
          {
            id: "wd-timeout-1",
            epoch: "42",
            account: PAYER.address,
            status: "requested",
            released: null,
          },
          201,
        );
      }
      if (url.endsWith("/v1/withdrawals/wd-timeout-1")) {
        return jsonResponse({
          id: "wd-timeout-1",
          epoch: "42",
          account: PAYER.address,
          status: "requested",
          released: null,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const readyScheme = new ClearingEvmScheme(PAYER, {
      deployment: CANONICAL,
      fetch: readyTimeoutFetch,
    });
    const { walletClient, publicClient } = createMockClients();

    await expect(
      readyScheme.withdraw(NETWORK, "all", {
        walletClient,
        publicClient,
        pollIntervalMs: 5,
        waitTimeoutMs: 15,
      }),
    ).rejects.toThrow(/id=wd-timeout-1, epoch=42.*within 15ms/);

    const payoutTimeoutFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith(`/v1/accounts/${PAYER.address}`)) {
        return jsonResponse({
          open: { epoch: "43", spendable: "1000000", received: "0", deploymentId: DEPLOYMENT_ID },
        });
      }
      if (url.endsWith("/v1/withdrawals") && method === "POST") {
        return jsonResponse(
          {
            id: "wd-timeout-2",
            epoch: "43",
            account: PAYER.address,
            status: "ready",
            released: "1000000",
          },
          200,
        );
      }
      if (url.endsWith(`/v1/epochs/43/payouts/${PAYER.address}`)) {
        return jsonResponse({ error: { code: "unknown_epoch", message: "not closed yet" } }, 404);
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const payoutScheme = new ClearingEvmScheme(PAYER, {
      deployment: CANONICAL,
      fetch: payoutTimeoutFetch,
    });

    await expect(
      payoutScheme.withdraw(NETWORK, "all", {
        walletClient,
        publicClient,
        pollIntervalMs: 5,
        waitTimeoutMs: 15,
      }),
    ).rejects.toThrow(/id=wd-timeout-2, epoch=43.*within 15ms/);
  });
});

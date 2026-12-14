import { describe, expect, it, vi } from "vitest";
import { hashTypedData, recoverAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { ClearingEvmScheme } from "../../../src/clearing/client/scheme";
import {
  buildWithdrawalTypedData,
  parseClearingLedgerAmount,
  type ClearingPublicClient,
  type ClearingWalletClient,
} from "../../../src/clearing/client/ledger";
import {
  CLEARING_CANONICAL_DEPLOYMENTS,
  CLEARING_KEY_HEADER,
  CLEARING_MAX_U64,
  CLEARING_REFUSAL_HEADER,
} from "../../../src/clearing/constants";
import { ClearingOperatorError } from "../../../src/clearing/operator";
import { deploymentId } from "../../../src/clearing/signature";
import { NETWORK, PAYER_KEY } from "../../helpers/fakeOperator";

const CANONICAL = CLEARING_CANONICAL_DEPLOYMENTS[NETWORK]!;
const DEPLOYMENT_ID = deploymentId(CANONICAL);
const PAYER = privateKeyToAccount(PAYER_KEY);

const APPROVE_HASH = ("0x" + "aa".repeat(32)) as Hex;
const DEPOSIT_HASH = ("0x" + "bb".repeat(32)) as Hex;
const CLAIM_HASH = ("0x" + "cc".repeat(32)) as Hex;
const PROOF = ("0x" + "12".repeat(64)) as Hex;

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

  it("reads account state via getAccount with accessKey and rejects unknown networks", async () => {
    const seenHeaders: Record<string, string | null> = {};
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      expect(url).toBe(`${CANONICAL.operatorUrl}/v1/accounts/${PAYER.address}`);
      const headers = new Headers(init?.headers);
      seenHeaders.key = headers.get(CLEARING_KEY_HEADER);
      return new Response(
        JSON.stringify({
          open: {
            epoch: "12",
            spendable: "5000000",
            received: "250000",
            deploymentId: DEPLOYMENT_ID,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const scheme = new ClearingEvmScheme(PAYER, {
      accessKey: "secret-key",
      fetch: fetchMock,
    });

    const account = await scheme.getAccount(NETWORK);
    expect(account).toEqual({
      epoch: "12",
      spendable: "5000000",
      received: "250000",
      deploymentId: DEPLOYMENT_ID,
    });
    expect(seenHeaders.key).toBe("secret-key");

    await expect(scheme.getAccount("eip155:1")).rejects.toThrow(/not a pinned deployment/);
  });

  it("deposits ERC-20 via approve + settlement.deposit and waits for spendable balance", async () => {
    let accountReads = 0;
    const fetchMock: typeof fetch = vi.fn(async () => {
      accountReads += 1;
      // 1st read: before deposit (1_000_000); 2nd read: still 1_000_000; 3rd read: 2_500_000
      const spendable = accountReads < 3 ? "1000000" : "2500000";
      return new Response(
        JSON.stringify({
          open: {
            epoch: "12",
            spendable,
            received: "0",
            deploymentId: DEPLOYMENT_ID,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const scheme = new ClearingEvmScheme(PAYER, { fetch: fetchMock });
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
    const scheme = new ClearingEvmScheme(PAYER, { fetch: fetchMock });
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
        return new Response(
          JSON.stringify({
            open: {
              epoch: "15",
              spendable: "3000000",
              received: "0",
              deploymentId: DEPLOYMENT_ID,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/withdrawals") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "wd-1",
            epoch: "15",
            account: PAYER.address,
            status: "pending",
            released: "0",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/withdrawals/wd-1")) {
        withdrawalPolls += 1;
        if (withdrawalPolls === 1) {
          return new Response("busy", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            id: "wd-1",
            epoch: "15",
            account: PAYER.address,
            status: "ready",
            released: "3000000",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith(`/v1/epochs/15/payouts/${PAYER.address}`)) {
        payoutPolls += 1;
        if (payoutPolls === 1) {
          return new Response(JSON.stringify({ error: { code: "unknown_epoch" } }), {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              [CLEARING_REFUSAL_HEADER]: "true",
            },
          });
        }
        return new Response(
          JSON.stringify({
            epoch: "15",
            proof: PROOF,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const scheme = new ClearingEvmScheme(PAYER, { fetch: fetchMock });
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
    // Verify the EIP-712 signature recovers to PAYER for amount = CLEARING_MAX_U64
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
    expect(withdrawalPolls).toBe(2);
    expect(payoutPolls).toBe(2);
  });

  it("withdraws a specific amount and rejects zero/insufficient spendable or terminal failures", async () => {
    let spendable = "1000000";
    let withdrawalStatus = "ready";
    let released = "500000";
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v1/accounts/${PAYER.address}`)) {
        return new Response(
          JSON.stringify({
            open: { epoch: "20", spendable, received: "0", deploymentId: DEPLOYMENT_ID },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/withdrawals") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "wd-2",
            epoch: "20",
            account: PAYER.address,
            status: withdrawalStatus,
            released,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/withdrawals/wd-2")) {
        return new Response(
          JSON.stringify({
            id: "wd-2",
            epoch: "20",
            account: PAYER.address,
            status: "rejected",
            released: "0",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith(`/v1/epochs/20/payouts/${PAYER.address}`)) {
        return new Response(JSON.stringify({ epoch: "20", proof: PROOF }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const scheme = new ClearingEvmScheme(PAYER, { fetch: fetchMock });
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

    // Insufficient spendable balance
    await expect(
      scheme.withdraw(NETWORK, "$2.00", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/spendable/);

    // Zero spendable balance
    spendable = "0";
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/spendable balance is zero/);

    // Terminal failure status during polling
    spendable = "1000000";
    withdrawalStatus = "pending";
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/ended in status rejected/);

    // Released zero
    withdrawalStatus = "ready";
    released = "0";
    await expect(
      scheme.withdraw(NETWORK, "all", { walletClient, publicClient, pollIntervalMs: 1 }),
    ).rejects.toThrow(/released zero/);
  });

  it("surfaces malformed operator responses as ClearingOperatorError", async () => {
    const fetchMock: typeof fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ wrong: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const scheme = new ClearingEvmScheme(PAYER, { fetch: fetchMock });
    await expect(scheme.getAccount(NETWORK)).rejects.toBeInstanceOf(ClearingOperatorError);
  });
});

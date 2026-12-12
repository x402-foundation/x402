import {
  generateKeyPairSigner,
  address,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getBase64Codec,
} from "@solana/kit";
import type { SettleResponse } from "@x402/core/types";
import { InMemoryPendingSettlementStore } from "@x402/core/facilitator";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { BatchSvmScheme as BatchFacilitatorScheme } from "../../src/batch-settlement/facilitator/scheme";
import { InMemoryPaymentChannelStorage } from "../../src/payment-channels/storage";
import { InMemoryDuplicateSettlementStore } from "../../src/batch-settlement/facilitator/recovery";
import {
  ChannelBroadcastConfirmationError,
  broadcastOpen,
} from "../../src/payment-channels/facilitator";
import { USDC_DEVNET_ADDRESS } from "../../src/defaultAssets";
import { SOLANA_DEVNET_CAIP2, MEMO_PROGRAM_ADDRESS } from "../../src/constants";
import { toFacilitatorSvmSigner } from "../../src/signer";

const NETWORK = SOLANA_DEVNET_CAIP2;
const KEY = "batch:claim:test";

/** Reaches the private broadcast path the settle handlers share. */
type Durable = {
  broadcastDurably(
    key: string,
    network: string,
    payer: string,
    broadcast: (onBroadcast: (signature: string, wire: string) => Promise<void>) => Promise<string>,
  ): Promise<{ ok: true; signature: string } | { ok: false; response: unknown }>;
  settleDurably(options: {
    key: string;
    network: string;
    payer: string;
    send: ReturnType<typeof vi.fn>;
    postcondition: ReturnType<typeof vi.fn>;
  }): Promise<SettleResponse | { signature: string; channel: string }>;
};

describe("batch-settlement pending settlement", () => {
  let payer: string;

  beforeAll(async () => {
    payer = (await generateKeyPairSigner()).address;
  });

  /**
   * A facilitator whose confirmations always succeed, over `store`.
   *
   * @param store - The pending-settlement store to use
   * @returns The facilitator, reached through its durable broadcast path
   */
  async function facilitator(
    store: InMemoryPendingSettlementStore,
    duplicates = new InMemoryDuplicateSettlementStore(),
  ): Promise<Durable> {
    const signer = toFacilitatorSvmSigner(await generateKeyPairSigner(), {
      defaultRpcUrl: "http://127.0.0.1:9",
    });
    const scheme = new BatchFacilitatorScheme(
      { ...signer, confirmTransaction: async () => undefined },
      {
        channelStorage: new InMemoryPaymentChannelStorage(),
        pendingSettlementStore: store,
        duplicateSettlementStore: duplicates,
      },
    );
    return scheme as unknown as Durable;
  }

  it.each(["redemption", "open"])(
    "does not repeat the successful confirmation RPC for %s",
    async kind => {
      const wallet = await generateKeyPairSigner();
      const confirm = vi.fn().mockResolvedValue({ slot: 432n });
      let wire = "";
      const transport = {
        ...toFacilitatorSvmSigner(wallet),
        getLatestBlockhash: vi
          .fn()
          .mockResolvedValue({ blockhash: USDC_DEVNET_ADDRESS, lastValidBlockHeight: 1n }),
        simulateTransaction: vi.fn().mockResolvedValue(undefined),
        sendTransaction: vi.fn(async (bytes: string) => {
          wire = bytes;
          return getSignatureFromTransaction(
            getTransactionDecoder().decode(getBase64Codec().encode(bytes)),
          );
        }),
        confirmTransaction: confirm,
        getAccountInfo: vi.fn().mockResolvedValue(null),
      };
      const scheme = new BatchFacilitatorScheme(transport, {
        channelStorage: new InMemoryPaymentChannelStorage(),
      });
      const internals = scheme as any;
      const instructions = [
        {
          programAddress: address(MEMO_PROGRAM_ADDRESS),
          accounts: [],
          data: new TextEncoder().encode("RPC budget"),
        },
      ];
      const result = await internals.submitRedemption(
        wallet.address,
        NETWORK,
        instructions,
        "redemption",
        payer,
      );
      expect(result.ok).toBe(true);
      if (kind === "open") {
        confirm.mockClear();
        transport.signTransaction = vi.fn().mockImplementation(async () => wire);
        await internals.broadcastDurably("open", NETWORK, payer, (onPrepared: any) =>
          broadcastOpen(internals.signer, wallet.address, NETWORK, wire, undefined, onPrepared),
        );
      }
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0]).toHaveLength(2); // no history search on fresh submission
      await internals.readChannel(NETWORK, wallet.address);
      expect(transport.getAccountInfo).toHaveBeenCalledWith(
        wallet.address,
        NETWORK,
        expect.objectContaining({ minContextSlot: 432n }),
      );
      // Reconciliation is allowed to search older transaction history, without building new bytes.
      confirm.mockClear();
      await internals.reconcileBroadcast(kind, result.signature, NETWORK, payer);
      expect(confirm).toHaveBeenCalledWith(result.signature, NETWORK, {
        searchTransactionHistory: true,
      });
    },
  );

  it("reconciles a pending signature once across workers and removes it only after observation", async () => {
    const store = new InMemoryPendingSettlementStore();
    const duplicates = new InMemoryDuplicateSettlementStore();
    const first = await facilitator(store, duplicates);
    const second = await facilitator(store, duplicates);
    await store.set(KEY, "recorded-signature");
    const send = vi.fn();
    const postcondition = vi.fn(async () => {
      expect(await store.get(KEY)).toBe("recorded-signature");
      return { ok: true, channel: "observed" };
    });
    const args = { key: KEY, network: NETWORK, payer, send, postcondition };
    const results = await Promise.all([first.settleDurably(args), second.settleDurably(args)]);
    expect(results).toEqual(
      expect.arrayContaining([
        { signature: "recorded-signature", channel: "observed" },
        expect.objectContaining({ success: false, errorReason: "duplicate_settlement" }),
      ]),
    );
    expect(send).not.toHaveBeenCalled();
    expect(postcondition).toHaveBeenCalledOnce();
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("reserves atomically across replicas before send and leaves the happy path out of pending storage", async () => {
    const store = new InMemoryPendingSettlementStore();
    const duplicates = new InMemoryDuplicateSettlementStore();
    const first = await facilitator(store, duplicates);
    const second = await facilitator(store, duplicates);
    const get = vi.spyOn(store, "get");
    const set = vi.spyOn(store, "set");
    const sent = vi.fn();
    const args = {
      key: KEY,
      network: NETWORK,
      payer,
      send: vi.fn(async prepare => {
        await prepare("signature", "wire");
        sent();
        return "signature";
      }),
      postcondition: vi.fn().mockResolvedValue({ ok: true, channel: "observed" }),
    };
    const results = await Promise.all([first.settleDurably(args), second.settleDurably(args)]);
    expect(results).toEqual(
      expect.arrayContaining([
        { signature: "signature", channel: "observed" },
        expect.objectContaining({ success: false, errorReason: "duplicate_settlement" }),
      ]),
    );
    expect(sent).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledTimes(2);
    expect(set).not.toHaveBeenCalled();
  });

  it("records only a timeout and returns only its signature, never signed bytes", async () => {
    const store = new InMemoryPendingSettlementStore();
    const durable = await facilitator(store);
    const result = await durable.broadcastDurably(KEY, NETWORK, payer, async prepare => {
      await prepare("in-flight-signature", "signed-wire");
      expect(await store.get(KEY)).toBeUndefined();
      throw new ChannelBroadcastConfirmationError("in-flight-signature", new Error("timeout"));
    });
    expect(result).toMatchObject({
      ok: false,
      response: { errorReason: "settlement_pending", transaction: "in-flight-signature" },
    });
    expect(JSON.stringify(result)).not.toContain("signed-wire");
    expect(JSON.parse((await store.get(KEY))!)).toMatchObject({
      signature: "in-flight-signature",
      wire: "signed-wire",
      reservation: KEY,
    });
  });

  it("releases a failed send but never a successor's reservation after expiry", async () => {
    const store = new InMemoryPendingSettlementStore();
    const duplicates = new InMemoryDuplicateSettlementStore();
    const durable = await facilitator(store, duplicates);
    await expect(
      durable.broadcastDurably(KEY, NETWORK, payer, async prepare => {
        await prepare("not-sent", "wire");
        throw new Error("not sent");
      }),
    ).rejects.toThrow("not sent");
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      expect(await duplicates.reserve(KEY, "first", 10)).toBe(true);
      expect(await duplicates.reserve(KEY, "second", 10)).toBe(false);
      now.mockReturnValue(10);
      expect(await duplicates.reserve(KEY, "second", 10)).toBe(true);
      await duplicates.release(KEY, "first");
      expect(await duplicates.reserve(KEY, "third", 10)).toBe(false);
      await duplicates.release(KEY, "second");
      expect(await duplicates.reserve(KEY, "third", 10)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });
});

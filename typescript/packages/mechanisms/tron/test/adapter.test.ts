import { describe, expect, it, vi } from "vitest";
import { TronWeb, utils } from "tronweb";
import { createClientTronSigner, createFacilitatorTronSigner } from "../src/adapters";
import { ExactTronScheme as Client } from "../src/exact/client";
import { ExactTronScheme as Facilitator } from "../src/exact/facilitator";
import { MemorySettlementStore } from "../src/settlement";
import { buildTypedData, buildSettlementCall } from "../src/typedData";
import { normalizeAddress } from "../src/utils";
import { requirements } from "./fixtures";

// Public deterministic test key, never funded. No real chain writes in these tests.
const key = "01".repeat(32);
function wallet() {
  return new TronWeb({ fullHost: "https://nile.trongrid.io", privateKey: key });
}

describe("TronWeb adapter", () => {
  it("creates a real recoverable Permit2 signature using the specified deployment", async () => {
    const tw = wallet();
    const client = new Client(createClientTronSigner(tw, requirements.network));
    const result = await client.createPaymentPayload(2, requirements);
    const data = buildTypedData(result.payload as any, requirements);
    const recovered = utils.typedData.verifyTypedData(
      data.domain,
      Object.fromEntries(Object.entries(data.types).map(([k, v]) => [k, [...v]])),
      data.message,
      (result.payload as any).signature,
    );
    expect(normalizeAddress(recovered)).toBe(normalizeAddress(tw.defaultAddress.base58 as string));
  });
  it("verifies a real TIP-3009 signature through the complete facilitator preflight", async () => {
    const tw = wallet();
    const r = {
      ...requirements,
      extra: { assetTransferMethod: "tip3009", name: "Example", version: "1" },
    };
    const result = await new Client(createClientTronSigner(tw, r.network)).createPaymentPayload(
      2,
      r,
    );
    const relayer = new TronWeb({
      fullHost: "https://nile.trongrid.io",
      privateKey: "02".repeat(32),
    });
    const signer = createFacilitatorTronSigner(relayer, r.network);
    signer.getChainTime = async () => ({
      timestamp: Math.floor(Date.now() / 1000),
      observedAt: Date.now(),
    });
    signer.isReady = async () => true;
    signer.simulateContract = async () => "unavailable";
    signer.readContract = async call =>
      call.functionName === "authorizationState" ? false : 10000n;
    const f = new Facilitator(signer, {
      store: new MemorySettlementStore(),
      assets: [{ address: r.asset, methods: ["tip3009"] }],
    });
    expect(
      await f.verify({ x402Version: 2, accepted: r, payload: result.payload }, r),
    ).toMatchObject({ isValid: true, payer: tw.defaultAddress.base58 });
  });
  it.each([
    [2, true, 1, false],
    [1, false, 1, false],
    [2, true, 2, true],
    [1, true, 1, true],
  ])(
    "checks owner signing weight before readiness: threshold=%s ownKey=%s weight=%s",
    async (threshold, ownKey, weight, expected) => {
      const tw = wallet();
      vi.spyOn(tw.trx, "getAccount").mockResolvedValue({
        address: String(tw.defaultAddress.hex),
        balance: 200000000,
        owner_permission: {
          type: 0,
          permission_name: "owner",
          threshold: Number(threshold),
          keys: [
            {
              address: ownKey ? String(tw.defaultAddress.hex) : "41" + "22".repeat(20),
              weight: Number(weight),
            },
          ],
        },
      });
      expect(await createFacilitatorTronSigner(tw, requirements.network).isReady()).toBe(expected);
    },
  );
  it("does not equate an empty simulation-output list with successful execution", async () => {
    const tw = wallet();
    vi.spyOn(tw.fullNode, "request").mockResolvedValue({
      result: { result: true },
      constant_result: [],
    });
    const p = await new Client(
      createClientTronSigner(tw, requirements.network),
    ).createPaymentPayload(2, requirements);
    expect(
      await createFacilitatorTronSigner(tw, requirements.network).simulateContract!(
        buildSettlementCall(p.payload as any, requirements),
      ),
    ).toBe("unavailable");
  });
  it("rejects a definite execution failure even when simulation return data is absent", async () => {
    const tw = wallet();
    vi.spyOn(tw.fullNode, "request").mockResolvedValue({
      result: { result: true },
      transaction: { ret: [{ contractRet: "REVERT" }] },
    });
    const client = new Client(createClientTronSigner(tw, requirements.network));
    const p = await client.createPaymentPayload(2, requirements);
    const call = buildSettlementCall(p.payload as any, requirements);
    expect(
      await createFacilitatorTronSigner(tw, requirements.network).simulateContract!(call),
    ).toBe("reverted");
  });
  it("derives txID before submission and rejects a wallet that changes raw data", async () => {
    const tw = wallet();
    const result = await new Client(
      createClientTronSigner(tw, requirements.network),
    ).createPaymentPayload(2, requirements);
    const call = buildSettlementCall(result.payload as any, requirements);
    let unsigned: any;
    tw.transactionBuilder.triggerSmartContract = async (
      address,
      selector,
      _options,
      params,
      issuer,
    ) => {
      const hex = (a: string) => "41" + normalizeAddress(a).slice(2);
      const raw_data = {
        contract: [
          {
            type: "TriggerSmartContract",
            parameter: {
              type_url: "type.googleapis.com/protocol.TriggerSmartContract",
              value: {
                owner_address: hex(issuer!),
                contract_address: hex(address),
                data:
                  TronWeb.sha3(selector!).slice(2, 10) +
                  utils.abi
                    .encodeParams(
                      params!.map(p => p.type),
                      params!.map(p => p.value),
                    )
                    .replace(/^0x/, ""),
              },
            },
          },
        ],
        ref_block_bytes: "1234",
        ref_block_hash: "12".repeat(8),
        expiration: Date.now() + 60000,
        timestamp: Date.now(),
        fee_limit: 100000000,
      };
      const pb = utils.transaction.txJsonToPb({ raw_data });
      unsigned = {
        raw_data,
        raw_data_hex: utils.transaction.txPbToRawDataHex(pb),
        txID: utils.transaction.txPbToTxID(pb).replace(/^0x/, ""),
      };
      return { result: { result: true }, transaction: unsigned } as any;
    };
    const adapter = createFacilitatorTronSigner(tw, requirements.network);
    const prepared = await adapter.prepareContract(call);
    expect(prepared.txID).toMatch(/^[0-9a-f]{64}$/);
    expect(prepared.txID).toBe(
      utils.transaction.txPbToTxID(utils.transaction.txJsonToPb(unsigned)).replace(/^0x/, ""),
    );
    const sign = tw.trx.sign.bind(tw.trx);
    tw.trx.sign = async tx => {
      const signed = (await sign(tx as any)) as any;
      signed.raw_data.expiration += 1000;
      return signed;
    };
    await expect(adapter.prepareContract(call)).rejects.toThrow();
    tw.trx.sign = async tx => utils.crypto.signTransaction("02".repeat(32), tx as any) as any;
    await expect(adapter.prepareContract(call)).rejects.toThrow(
      "Wallet signed with an unexpected key",
    );
  });
});

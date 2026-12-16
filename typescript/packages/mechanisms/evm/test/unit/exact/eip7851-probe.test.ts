import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import { verifyEIP3009 } from "../../../src/exact/facilitator/eip3009";
import * as Errors from "../../../src/exact/facilitator/errors";
import { isEip7851Code } from "../../../src/exact/facilitator/eip7851";
import type { ExactEIP3009Payload } from "../../../src/types";

// Rows of the fixture from siriusthemaster/ecrecover-lockout-harness, pinned by commit on its main
// (https://github.com/siriusthemaster/ecrecover-lockout-harness/blob/5ba5acda4472c1daeaa150c919c0dbda666e3413/fixtures/x402-4741-revert-texts.json,
// issue #4741). Its devnet calls read hegota-devnet-0 block 9490 by hash
// 0xcce77c793eca84f4c5eff04d1080f4025a5997b1520829ec5c837239d7cf8da9.
interface Fixture {
  devnet: { block: number; blockHash: string };
  devnetResults: {
    state: string;
    accountCode: string;
    families: Record<string, { settled: boolean; revertDecoded: string }>;
  }[];
}

const fixture: Fixture = JSON.parse(
  readFileSync(new URL("./testdata/x402-4741-revert-texts.json", import.meta.url), "utf8"),
);

const PAYER = "0xabcA8d06A3925a6C06D142788a1A90ae431ccB00" as const;
const PAY_TO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C" as const;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;

function requirements(): PaymentRequirements {
  return {
    scheme: "exact",
    network: "eip155:84532",
    asset: ASSET,
    amount: "10000",
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { name: "USDC", version: "2" },
  };
}

function payload(req: PaymentRequirements): PaymentPayload {
  return { x402Version: 2, accepted: req, payload: {} };
}

function eip3009(): ExactEIP3009Payload {
  return {
    signature: `0x${"11".repeat(32)}${"22".repeat(32)}1b`,
    authorization: {
      from: PAYER,
      to: PAY_TO,
      value: "10000",
      validAfter: "0",
      validBefore: "9999999999",
      nonce: `0x${"11".repeat(32)}`,
    },
  };
}

/** Whether the payer's delegate accepts the presented signature over ERC-1271. */
function erc1271Accepts(state: string, family: string): boolean {
  if (state === "eip7702_0xef0100_delegate_ecdsa_1271") return true;
  // The healthy row carries the new key's signature on the ERC-1271 capable paths.
  if (state === "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271") {
    return family === "eip3009_usdc_style";
  }
  return false;
}

function revertError(decoded: string): Error {
  if (!decoded || decoded === "empty revert data") return new Error("execution reverted");
  const text = decoded.replace(/^Error\(string\): /, "").replace(/^"|"$/g, "");
  return new Error(`execution reverted: ${text}`);
}

function signerFor(
  code: string,
  erc1271: boolean,
  cell: { settled: boolean; revertDecoded: string },
) {
  return {
    getAddresses: () => [],
    readContract: vi.fn(async (args: { functionName?: string }) => {
      if (args?.functionName === "isValidSignature") {
        if (erc1271) return "0x1626ba7e";
        throw new Error("execution reverted");
      }
      if (args?.functionName === "transferWithAuthorization") {
        if (cell.settled) return true;
        throw revertError(cell.revertDecoded);
      }
      if (args?.functionName === "tryAggregate") {
        return [
          { success: true, returnData: "0x" },
          { success: false, returnData: "0x" },
          { success: false, returnData: "0x" },
          { success: false, returnData: "0x" },
        ];
      }
      return "0x6080604052";
    }),
    verifyTypedData: vi.fn(),
    writeContract: vi.fn(),
    sendTransaction: vi.fn(),
    waitForTransactionReceipt: vi.fn(),
    getCode: vi.fn(async ({ address }: { address: `0x${string}` }) =>
      address.toLowerCase() === PAYER.toLowerCase() ? code : "0x6080604052",
    ),
  } as unknown as FacilitatorEvmSigner;
}

describe("verifyEIP3009: EIP-7851 payer probe against the #4741 fixture", () => {
  it("uses the pinned fixture block", () => {
    expect(fixture.devnet.block).toBe(9490);
    expect(fixture.devnet.blockHash).toBe(
      "0xcce77c793eca84f4c5eff04d1080f4025a5997b1520829ec5c837239d7cf8da9",
    );
    expect(fixture.devnetResults).toHaveLength(6);
  });

  for (const row of fixture.devnetResults) {
    if (row.state === "control_plain_eoa") continue; // needs a signature by the payer key
    for (const family of ["eip3009_ecdsa_only", "eip3009_usdc_style"]) {
      const cell = row.families[family];
      const migrated = row.state.startsWith("eip7851_");
      it(`${row.state} / ${family}`, async () => {
        const req = requirements();
        const signer = signerFor(row.accountCode, erc1271Accepts(row.state, family), cell);
        const { response } = await verifyEIP3009(signer, payload(req), req, eip3009());
        if (cell.settled && row.state !== "eip7702_0xef0100_delegate_without_1271") {
          expect(response.isValid).toBe(true);
          return;
        }
        expect(response.isValid).toBe(false);
        if (migrated) {
          // Split by the account's own ERC-1271 answer: rejected or reverted is ECDSA disabled;
          // accepted, while the token still rejects, is the scheme limitation.
          expect(response.invalidReason).toBe(
            erc1271Accepts(row.state, family)
              ? Errors.ErrPayerValidatedSchemeNoErc1271
              : Errors.ErrPayerEcdsaDisabled,
          );
        } else {
          // 0xef0100 keeps its ECDSA key: never reported as ECDSA disabled or as the scheme
          // limitation.
          expect(response.invalidReason).not.toBe(Errors.ErrPayerEcdsaDisabled);
          expect(response.invalidReason).not.toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
        }
      });
    }
  }
});

describe("isEip7851Code", () => {
  const delegate = "ab".repeat(20);
  it("matches only the 23-byte 0xef0101 marker", () => {
    expect(isEip7851Code(`0xef0101${delegate}`)).toBe(true);
    expect(isEip7851Code(`0xEF0101${delegate}`)).toBe(true);
    expect(isEip7851Code(`0xef0100${delegate}`)).toBe(false);
    expect(isEip7851Code(`0xef0101${delegate}00`)).toBe(false);
    expect(isEip7851Code("0x")).toBe(false);
    expect(isEip7851Code(undefined)).toBe(false);
  });
});

// In the fixture the healthy 0xef0101 row carries the old key's signature on the ECDSA only
// family, and its delegate checks the new key, so the account rejects it there (ECDSA disabled,
// asserted above). Here the same delegate gets the new key's signature, which it accepts over
// ERC-1271, while an ECDSA only token still rejects through ecrecover.
describe("verifyEIP3009: healthy 0xef0101 delegate with the new key's signature", () => {
  const healthy = fixture.devnetResults.find(
    r => r.state === "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271",
  )!;

  it("ECDSA only token rejects: scheme limitation, never ECDSA disabled", async () => {
    const req = requirements();
    const signer = signerFor(healthy.accountCode, true, {
      settled: false,
      revertDecoded: "ECDSAInvalidSignature()",
    });
    const { response } = await verifyEIP3009(signer, payload(req), req, eip3009());
    expect(response.isValid).toBe(false);
    expect(response.invalidReason).toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
    expect(response.invalidReason).not.toBe(Errors.ErrPayerEcdsaDisabled);
  });

  it("USDC style token accepts: still verifies", async () => {
    const req = requirements();
    const cell = healthy.families["eip3009_usdc_style"];
    expect(cell.settled).toBe(true);
    const signer = signerFor(healthy.accountCode, true, cell);
    const { response } = await verifyEIP3009(signer, payload(req), req, eip3009());
    expect(response.isValid).toBe(true);
  });
});

// A 0xef0101 payer whose account accepts the presented signature reaches the simulation. Only a
// signature-class revert, or a revert with no data, is the scheme limitation. Any other revert
// keeps its own reason.
describe("verifyEIP3009: 0xef0101 payer whose account accepts, unrelated and empty reverts", () => {
  const healthy = fixture.devnetResults.find(
    r => r.state === "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271",
  )!;

  it.each([
    ["ERC20: transfer amount exceeds balance", Errors.ErrEip3009InsufficientBalance],
    ["FiatTokenV2: authorization is used or canceled", Errors.ErrEip3009NonceAlreadyUsed],
    ["Pausable: paused", undefined],
  ])("revert %j keeps its own reason, never the scheme reason", async (text, own) => {
    const req = requirements();
    const signer = signerFor(healthy.accountCode, true, { settled: false, revertDecoded: text });
    const { response } = await verifyEIP3009(signer, payload(req), req, eip3009());
    expect(response.isValid).toBe(false);
    expect(response.invalidReason).not.toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
    expect(response.invalidReason).not.toBe(Errors.ErrPayerEcdsaDisabled);
    if (own) expect(response.invalidReason).toBe(own);
  });

  it("revert with empty data (delegate without isValidSignature): scheme reason", async () => {
    const req = requirements();
    const signer = signerFor(healthy.accountCode, true, {
      settled: false,
      revertDecoded: "empty revert data",
    });
    const { response } = await verifyEIP3009(signer, payload(req), req, eip3009());
    expect(response.isValid).toBe(false);
    expect(response.invalidReason).toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
  });
});

// viem names the error ContractFunctionRevertedError and leaves raw undefined when the RPC returns
// the revert text without data. The reason is then only in the message.
describe("verifyEIP3009: 0xef0101 payer, viem ContractFunctionRevertedError without raw data", () => {
  const healthy = fixture.devnetResults.find(
    r => r.state === "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271",
  )!;

  it("paused revert without raw data keeps its own reason, never the scheme reason", async () => {
    const req = requirements();
    const signer = signerFor(healthy.accountCode, true, { settled: false, revertDecoded: "" });
    const reverted = Object.assign(
      new Error(
        'The contract function "transferWithAuthorization" reverted with the following reason:\nPausable: paused',
      ),
      { name: "ContractFunctionRevertedError", raw: undefined },
    );
    const read = signer.readContract as unknown as ReturnType<typeof vi.fn>;
    read.mockImplementation(async (args: { functionName?: string }) => {
      if (args?.functionName === "transferWithAuthorization") throw reverted;
      if (args?.functionName === "isValidSignature") return "0x1626ba7e";
      return "0x6080604052";
    });
    const { response } = await verifyEIP3009(signer, payload(req), req, eip3009());
    expect(response.isValid).toBe(false);
    expect(response.invalidReason).not.toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
    expect(response.invalidReason).not.toBe(Errors.ErrPayerEcdsaDisabled);
    expect(response.invalidReason).toBe(Errors.ErrEip3009SimulationFailed);
  });
});

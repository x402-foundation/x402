import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ExactEvmScheme } from "../../../src/exact/facilitator/scheme";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import type { PaymentRequirements, PaymentPayload } from "@x402/core/types";
import * as Errors from "../../../src/exact/facilitator/errors";

// Same fixture as the verify probe test: siriusthemaster/ecrecover-lockout-harness at commit
// 5ba5acd on main, fixtures/x402-4741-revert-texts.json (issue #4741), devnet block 9490 read by
// hash 0xcce77c793eca84f4c5eff04d1080f4025a5997b1520829ec5c837239d7cf8da9.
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

const PAYER = "0xabcA8d06A3925a6C06D142788a1A90ae431ccB00";
const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "1000000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" },
};

function revertError(decoded: string): Error {
  if (!decoded || decoded === "empty revert data") return new Error("execution reverted");
  const text = decoded.replace(/^Error\(string\): /, "").replace(/^"|"$/g, "");
  return new Error(
    `The contract function "transferWithAuthorization" reverted with the following reason:\n${text}`,
  );
}

/**
 * Settle where the payer's code at settle time is settleCode, which can differ from the code
 * verify saw, and the broadcast fails with the fixture cell's revert. erc1271 is the account's
 * ERC-1271 answer for the presented signature: when it accepts and simulation is off in settle,
 * verify passes and the broadcast failure is mapped; when it rejects, settle stops in verify.
 */

/** Whether the payer's delegate accepts the presented signature over ERC-1271. */
function erc1271Accepts(state: string, family: string): boolean {
  if (state === "eip7702_0xef0100_delegate_ecdsa_1271") return true;
  // The healthy row carries the new key's signature on the ERC-1271 capable paths.
  if (state === "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271") {
    return family === "eip3009_usdc_style";
  }
  return false;
}
async function settleReason(
  settleCode: string,
  cell: { settled: boolean; revertDecoded: string },
  simulationAlsoFails = true,
  erc1271 = true,
): Promise<string | undefined> {
  const signer = {
    getAddresses: () => ["0x742D35CC6634c0532925A3b844BC9E7595F0BEb0"],
    readContract: vi.fn(async (args: { functionName?: string }) => {
      if (args?.functionName === "isValidSignature") {
        if (erc1271) return "0x1626ba7e";
        throw new Error("execution reverted");
      }
      if (
        args?.functionName === "transferWithAuthorization" &&
        simulationAlsoFails &&
        !cell.settled
      ) {
        throw revertError(cell.revertDecoded);
      }
      return true;
    }),
    verifyTypedData: vi.fn(),
    writeContract: vi.fn(async () => {
      if (cell.settled) return "0xtxhash";
      throw revertError(cell.revertDecoded);
    }),
    sendTransaction: vi.fn(),
    waitForTransactionReceipt: vi.fn(async () => ({ status: "success", logs: [] })),
    getCode: vi.fn(async ({ address }: { address: string }) => {
      if (address.toLowerCase() !== PAYER.toLowerCase()) return "0x6080604052";
      return settleCode;
    }),
  } as unknown as FacilitatorEvmSigner;
  const facilitator = new ExactEvmScheme(signer);
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    resource: { url: "test", description: "", mimeType: "" },
    payload: {
      signature: `0x${"11".repeat(32)}${"22".repeat(32)}1b`,
      authorization: {
        from: PAYER,
        to: requirements.payTo,
        value: "1000000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce: `0x${"11".repeat(32)}`,
      },
    },
  };
  const res = await facilitator.settle(payload, requirements);
  return res.success ? "settled" : res.errorReason;
}

describe("settle: EIP-7851 payer mapping against the #4741 fixture", () => {
  it("uses the pinned fixture block", () => {
    expect(fixture.devnet.block).toBe(9490);
    expect(fixture.devnet.blockHash).toBe(
      "0xcce77c793eca84f4c5eff04d1080f4025a5997b1520829ec5c837239d7cf8da9",
    );
  });

  const rows = Object.fromEntries(fixture.devnetResults.map(r => [r.state, r]));

  for (const state of [
    "eip7851_migrated_0xef0101_delegate_without_1271",
    "eip7851_migrated_0xef0101_delegate_ecdsa_1271",
    "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271",
  ]) {
    for (const family of ["eip3009_ecdsa_only", "eip3009_usdc_style"]) {
      const row = rows[state];
      const cell = row.families[family];
      it(`${state} / ${family}: payer migrated between verify and settle`, async () => {
        // verify saw a plain EOA, settle sees the 0xef0101 marker. Split by the account's own
        // ERC-1271 answer: rejected or reverted is ECDSA disabled, accepted is the scheme
        // limitation.
        const accepts = erc1271Accepts(state, family);
        const reason = await settleReason(row.accountCode, cell, true, accepts);
        if (cell.settled) {
          expect(reason).not.toBe(Errors.ErrPayerEcdsaDisabled);
          expect(reason).not.toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
        } else {
          expect(reason).toBe(
            accepts ? Errors.ErrPayerValidatedSchemeNoErc1271 : Errors.ErrPayerEcdsaDisabled,
          );
        }
      });
    }
  }

  for (const state of [
    "eip7702_0xef0100_delegate_without_1271",
    "eip7702_0xef0100_delegate_ecdsa_1271",
  ]) {
    for (const family of ["eip3009_ecdsa_only", "eip3009_usdc_style"]) {
      const row = rows[state];
      const cell = row.families[family];
      it(`${state} / ${family}: never reported as ECDSA disabled`, async () => {
        const reason = await settleReason(row.accountCode, cell);
        expect(reason).not.toBe(Errors.ErrPayerEcdsaDisabled);
        expect(reason).not.toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
      });
    }
  }
});

// In the fixture the healthy 0xef0101 row carries the old key's signature on the ECDSA only
// family, which its delegate (checking the new key) refuses. Here the same delegate gets the new
// key's signature, which it accepts over ERC-1271, while the broadcast to an ECDSA only token
// fails with ECDSAInvalidSignature().
describe("settle: healthy 0xef0101 delegate with the new key's signature", () => {
  const healthy = fixture.devnetResults.find(
    r => r.state === "eip7851_migrated_0xef0101_healthy_delegate_new_key_1271",
  )!;
  const rejected = { settled: false, revertDecoded: "ECDSAInvalidSignature()" };

  it("account accepts, ECDSA only token rejects: scheme limitation, never ECDSA disabled", async () => {
    const reason = await settleReason(healthy.accountCode, rejected, true, true);
    expect(reason).toBe(Errors.ErrPayerValidatedSchemeNoErc1271);
    expect(reason).not.toBe(Errors.ErrPayerEcdsaDisabled);
  });

  it("account refuses the presented signature: ECDSA disabled", async () => {
    const reason = await settleReason(healthy.accountCode, rejected, true, false);
    expect(reason).toBe(Errors.ErrPayerEcdsaDisabled);
  });
});

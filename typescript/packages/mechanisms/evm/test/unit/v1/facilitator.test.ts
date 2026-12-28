import { describe, it, expect, vi, beforeEach } from "vitest";
import { concat, encodeAbiParameters, HttpRequestError } from "viem";
import { ExactEvmSchemeV1 } from "../../../src/exact/v1/facilitator/scheme";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import type { PaymentRequirementsV1 } from "@x402/core/types/v1";
import type { PaymentPayloadV1 } from "@x402/core/types/v1";
import * as Errors from "../../../src/exact/facilitator/errors";

// Wraps a per-test readContract impl so isValidSignature returns the ERC-1271
// magic value. The strict signature primitive added in the 7702 fix calls
// readContract for ERC-1271 verification.
const sigValid = "0x1626ba7e";
function rcWithSig(
  impl: unknown | ((args: { address?: string; functionName?: string }) => unknown),
  sigResponse: string = sigValid,
) {
  return vi.fn().mockImplementation(async (args: { address?: string; functionName?: string }) => {
    if (args?.functionName === "isValidSignature") return sigResponse;
    if (typeof impl === "function") {
      return (impl as (a: typeof args) => unknown)(args);
    }
    return impl;
  });
}

describe("ExactEvmSchemeV1", () => {
  let mockSigner: FacilitatorEvmSigner;

  beforeEach(() => {
    mockSigner = {
      address: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
      // Default readContract returns BigInt("10000000") for nonce/balance/etc.
      // and the ERC-1271 magic value for isValidSignature (mock placeholder sigs).
      readContract: rcWithSig(BigInt("10000000")),
      verifyTypedData: vi.fn().mockResolvedValue(true),
      writeContract: vi.fn().mockResolvedValue("0xtxhash"),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
      // Default: deployed contract so ERC-1271 path is taken (matches the previous
      // verifyTypedData=true behavior; tests with real ECDSA sigs override this).
      getCode: vi.fn().mockResolvedValue("0x6080604052"),
    };
  });

  describe("constructor", () => {
    it("should create instance with correct scheme", () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      expect(facilitator.scheme).toBe("exact");
    });
  });

  describe("verify", () => {
    it("should verify valid V1 payment payload", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xvalidsignature",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: {
          name: "USDC",
          version: "2",
        },
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe("0x1234567890123456789012345678901234567890");
    });

    it("should reject if scheme does not match", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "wrong",
        network: "base-sepolia",
        payload: {
          signature: "0x00",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: "0",
            validBefore: "999999999999",
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: {},
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidScheme);
    });

    it("should reject if network does not match", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "ethereum",
        payload: {
          signature: "0xsig",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrNetworkMismatch);
    });

    it("should reject if amount is insufficient (maxAmountRequired)", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xsig",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "50000", // Less than required
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidAuthorizationValue);
    });

    it("should reject if balance is insufficient", async () => {
      // Simulation fails (transfer would revert due to insufficient balance)
      // Simulation reverts on every readContract — but isValidSignature must still
      // succeed (otherwise we never reach simulation). Wrap in rcWithSig so the
      // ERC-1271 sig check passes, then everything else throws.
      mockSigner.readContract = rcWithSig(() => Promise.reject(new Error("simulation reverted")));

      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xsig",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_transaction_simulation_failed");
    });

    it("should reject if recipient does not match", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xsig",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x0000000000000000000000000000000000000000", // Wrong recipient
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrRecipientMismatch);
    });

    it("should reject when EIP-712 name/version are missing", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xsig",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: "0",
            validBefore: "999999999999",
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };
      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: {},
      };
      const result = await facilitator.verify(payload as never, requirements as never);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrMissingEip712Domain);
    });

    it("should reject an expired validBefore and a future validAfter", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      const now = Math.floor(Date.now() / 1000);
      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };
      const expired: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xsig",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: "0",
            validBefore: String(now - 10),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };
      expect(
        (await facilitator.verify(expired as never, requirements as never)).invalidReason,
      ).toBe(Errors.ErrValidBeforeExpired);

      const future: PaymentPayloadV1 = {
        ...expired,
        payload: {
          ...expired.payload,
          authorization: {
            ...expired.payload.authorization,
            validAfter: String(now + 3600),
            validBefore: String(now + 7200),
          },
        },
      };
      expect((await facilitator.verify(future as never, requirements as never)).invalidReason).toBe(
        Errors.ErrValidAfterInFuture,
      );
    });

    it("should reject if network not supported", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "unknown-network",
        payload: {
          signature: "0x00",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: "0",
            validBefore: "999999999999",
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "unknown-network",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: {},
      };

      const result = await facilitator.verify(payload as never, requirements as never);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrNetworkMismatch);
    });
  });

  describe("settle", () => {
    it("should settle valid V1 payment", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xvalidsignature",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: {
          name: "USDC",
          version: "2",
        },
      };

      const result = await facilitator.settle(payload as never, requirements as never);

      expect(result.success).toBe(true);
      expect(result.network).toBe("base-sepolia");
      expect(result.transaction).toBe("0xtxhash");
      expect(result.payer).toBe("0x1234567890123456789012345678901234567890");
    });

    it("should fail settlement if verification fails", async () => {
      // Make the strict primitive's ERC-1271 path return the failure value so
      // signature verification is rejected.
      mockSigner.readContract = rcWithSig(BigInt("10000000"), "0xffffffff");

      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xinvalid",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };

      const result = await facilitator.settle(payload as never, requirements as never);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrInvalidSignature);
    });

    it("reports a failed isValidSignature read on a contract payer as failed_to_verify_signature", async () => {
      const rc = rcWithSig(BigInt("10000000"), "0x1626ba7e");
      mockSigner.readContract = vi.fn(async (args: { functionName?: string }) => {
        if (args?.functionName === "isValidSignature") {
          throw new HttpRequestError({ url: "https://rpc.example", status: 503 });
        }
        return rc(args as never);
      }) as never;

      const facilitator = new ExactEvmSchemeV1(mockSigner);

      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: `0x${"ab".repeat(65)}`,
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      };

      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };

      const result = await facilitator.settle(payload as never, requirements as never);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFailedToVerifySignature);
      // The RPC error stays in the message (a 503 is not a timeout), with the signer URL stripped.
      expect(result.errorMessage).toContain("503");
      expect(result.errorMessage).not.toContain("https://rpc.example");
    });

    it("should fail settlement when the receipt status is not success", async () => {
      mockSigner.waitForTransactionReceipt = vi.fn().mockResolvedValue({ status: "reverted" });
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xvalidsignature",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
          },
        },
      };
      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };
      const result = await facilitator.settle(payload as never, requirements as never);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
    });

    it("should fail settlement when receipt logs do not contain the expected Transfer", async () => {
      mockSigner.waitForTransactionReceipt = vi.fn().mockResolvedValue({
        status: "success",
        logs: [],
      });
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      const payload: PaymentPayloadV1 = {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: "0xvalidsignature",
          authorization: {
            from: "0x1234567890123456789012345678901234567890",
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
          },
        },
      };
      const requirements: PaymentRequirementsV1 = {
        scheme: "exact",
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxAmountRequired: "100000",
        payTo: "0x9876543210987654321098765432109876543210",
        maxTimeoutSeconds: 3600,
        extra: { name: "USDC", version: "2" },
      };
      const result = await facilitator.settle(payload as never, requirements as never);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransferEventMismatch);
    });

    it("should surface the verification message in errorMessage", async () => {
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      vi.spyOn(
        facilitator as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockResolvedValue({
        isValid: false,
        invalidReason: Errors.ErrInvalidSignature,
        invalidMessage: "signature does not match authorization.from",
        payer: "0x1234567890123456789012345678901234567890",
      });

      const result = await facilitator.settle(
        {
          x402Version: 1,
          scheme: "exact",
          network: "base-sepolia",
          payload: {
            signature: "0xinvalid",
            authorization: {
              from: "0x1234567890123456789012345678901234567890",
              to: "0x9876543210987654321098765432109876543210",
              value: "100000",
              validAfter: "0",
              validBefore: "99999999999",
              nonce: "0x0000000000000000000000000000000000000000000000000000000000000000",
            },
          },
        } as never,
        {
          scheme: "exact",
          network: "base-sepolia",
          asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          maxAmountRequired: "100000",
          payTo: "0x9876543210987654321098765432109876543210",
          maxTimeoutSeconds: 3600,
          extra: { name: "USDC", version: "2" },
        } as never,
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrInvalidSignature);
      expect(result.errorMessage).toBe("signature does not match authorization.from");
    });
  });

  describe("ERC-6492 factory allowlist", () => {
    const ERC6492_MAGIC = "0x6492649264926492649264926492649264926492649264926492649264926492";
    const FACTORY = "0x1111111111111111111111111111111111111111" as `0x${string}`;
    const PAYER = "0x1234567890123456789012345678901234567890";

    function makeErc6492Sig(): `0x${string}` {
      const innerSig = ("0x" + "cc".repeat(66)) as `0x${string}`;
      const encoded = encodeAbiParameters(
        [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
        [FACTORY, "0xdeadbeef" as `0x${string}`, innerSig],
      );
      return concat([encoded, ERC6492_MAGIC]) as `0x${string}`;
    }

    function makePayload(): PaymentPayloadV1 {
      return {
        x402Version: 1,
        scheme: "exact",
        network: "base-sepolia",
        payload: {
          signature: makeErc6492Sig(),
          authorization: {
            from: PAYER,
            to: "0x9876543210987654321098765432109876543210",
            value: "100000",
            validAfter: (Math.floor(Date.now() / 1000) - 300).toString(),
            validBefore: (Math.floor(Date.now() / 1000) + 3600).toString(),
            nonce: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
          },
        },
      };
    }

    const requirements: PaymentRequirementsV1 = {
      scheme: "exact",
      network: "base-sepolia",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      maxAmountRequired: "100000",
      payTo: "0x9876543210987654321098765432109876543210",
      maxTimeoutSeconds: 3600,
      extra: { name: "USDC", version: "2" },
    };

    it("rejects a counterfactual payment whose factory is not allowlisted", async () => {
      mockSigner.getCode = vi.fn().mockResolvedValue("0x");
      const facilitator = new ExactEvmSchemeV1(mockSigner, { eip6492AllowedFactories: [] });
      const result = await facilitator.verify(makePayload() as never, requirements as never);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrFactoryNotAllowed);
      expect(result.payer).toBe(PAYER);
    });

    it("rejects a counterfactual payment when getCode fails and the factory is unknown", async () => {
      // A failed payer lookup is an RPC failure, not an allowlist rejection. Verify
      // reports it before the factory gate so a dropped eth_getCode cannot look like
      // eip6492_factory_not_allowed.
      mockSigner.getCode = vi.fn().mockRejectedValue(new Error("rpc timeout"));
      const facilitator = new ExactEvmSchemeV1(mockSigner, {
        eip6492AllowedFactories: ["0x3333333333333333333333333333333333333333"],
      });
      const result = await facilitator.verify(makePayload() as never, requirements as never);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrFailedToVerifySignature);
    });

    it("rejects settle when the undeployed wallet's factory is not allowlisted", async () => {
      mockSigner.getCode = vi.fn().mockResolvedValue("0x");
      mockSigner.sendTransaction = vi.fn();
      const facilitator = new ExactEvmSchemeV1(mockSigner, { eip6492AllowedFactories: [] });
      const result = await facilitator.settle(makePayload() as never, requirements as never);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFactoryNotAllowed);
      expect(mockSigner.sendTransaction).not.toHaveBeenCalled();
    });

    it("fails settle when the allowlisted factory transaction reverts", async () => {
      mockSigner.getCode = vi.fn().mockResolvedValue("0x");
      mockSigner.sendTransaction = vi.fn().mockResolvedValue("0xdeploy");
      mockSigner.waitForTransactionReceipt = vi.fn().mockResolvedValue({ status: "reverted" });
      const facilitator = new ExactEvmSchemeV1(mockSigner, {
        eip6492AllowedFactories: [FACTORY],
      });
      const result = await facilitator.settle(makePayload() as never, requirements as never);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrSmartWalletDeploymentFailed);
      expect(mockSigner.writeContract).not.toHaveBeenCalled();
    });

    it("deploys then settles when the factory is allowlisted", async () => {
      mockSigner.getCode = vi.fn().mockResolvedValue("0x");
      mockSigner.sendTransaction = vi.fn().mockResolvedValue("0xdeploy");
      mockSigner.waitForTransactionReceipt = vi
        .fn()
        .mockResolvedValueOnce({ status: "success" })
        .mockResolvedValueOnce({ status: "success" });
      const facilitator = new ExactEvmSchemeV1(mockSigner, {
        eip6492AllowedFactories: [FACTORY],
      });
      const result = await facilitator.settle(makePayload() as never, requirements as never);
      expect(result.success).toBe(true);
      expect(mockSigner.sendTransaction).toHaveBeenCalled();
      expect(mockSigner.writeContract).toHaveBeenCalled();
    });

    it("maps a non-Error settle throw to transaction_failed", async () => {
      mockSigner.getCode = vi.fn().mockResolvedValue("0x6080604052");
      mockSigner.writeContract = vi.fn().mockRejectedValue("boom");
      const facilitator = new ExactEvmSchemeV1(mockSigner);
      const result = await facilitator.settle(makePayload() as never, requirements as never);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
    });

    it("rejects settle when verify saw a deployed wallet but settle's getCode reports undeployed", async () => {
      // Verify reuses the single payer lookup from classification, so only the first
      // call is bytecode. Settle's own getCode is the next call and must see undeployed.
      let payerLookups = 0;
      mockSigner.getCode = vi.fn().mockImplementation(() => {
        payerLookups += 1;
        return Promise.resolve(payerLookups === 1 ? "0x6080604052" : "0x");
      });
      mockSigner.sendTransaction = vi.fn();
      const facilitator = new ExactEvmSchemeV1(mockSigner, { eip6492AllowedFactories: [] });
      const result = await facilitator.settle(makePayload() as never, requirements as never);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFactoryNotAllowed);
      expect(mockSigner.sendTransaction).not.toHaveBeenCalled();
    });
  });

  describe("metadata", () => {
    it("exposes getExtra as undefined and getSigners from the facilitator signer", () => {
      const facilitator = new ExactEvmSchemeV1({
        ...mockSigner,
        getAddresses: () => ["0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0"],
      });
      expect(facilitator.getExtra("base-sepolia")).toBeUndefined();
      expect(facilitator.getSigners("base-sepolia")).toEqual([
        "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
      ]);
    });
  });
});

const N_HALF = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const V1_PAYER = "0xabcA8d06A3925a6C06D142788a1A90ae431ccB00" as const;
const V1_PAY_TO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C" as const;
const V1_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;

function sigWithS(s: bigint): `0x${string}` {
  return `0x${"11".repeat(32)}${s.toString(16).padStart(64, "0")}1b`;
}

describe("ExactEvmSchemeV1 canonical-s gate", () => {
  const requirements: PaymentRequirementsV1 = {
    scheme: "exact",
    network: "base-sepolia",
    asset: V1_ASSET,
    maxAmountRequired: "10000",
    resource: "https://example.com/resource",
    description: "test",
    mimeType: "application/json",
    payTo: V1_PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { name: "USDC", version: "2" },
  };

  function payload(signature: `0x${string}`): PaymentPayloadV1 {
    return {
      x402Version: 1,
      scheme: "exact",
      network: "base-sepolia",
      payload: {
        signature,
        authorization: {
          from: V1_PAYER,
          to: V1_PAY_TO,
          value: "10000",
          validAfter: "0",
          validBefore: "9999999999",
          nonce: `0x${"11".repeat(32)}`,
        },
      },
    };
  }

  function facilitator(payerCode: `0x${string}`) {
    const getCode = vi.fn(async ({ address }: { address: `0x${string}` }) =>
      address.toLowerCase() === V1_PAYER.toLowerCase() ? payerCode : ("0x6080604052" as const),
    );
    return {
      scheme: new ExactEvmSchemeV1({
        getAddresses: () => [],
        readContract: vi.fn(),
        verifyTypedData: vi.fn(),
        writeContract: vi.fn(),
        sendTransaction: vi.fn(),
        waitForTransactionReceipt: vi.fn(),
        getCode,
      }),
      payerCalls: () =>
        getCode.mock.calls.filter(
          call => (call[0] as { address: string }).address.toLowerCase() === V1_PAYER.toLowerCase(),
        ).length,
    };
  }

  it("rejects a high-s EOA signature after one payer code lookup", async () => {
    const { scheme, payerCalls } = facilitator("0x");
    const response = await scheme.verify(payload(sigWithS(N_HALF + 1n)), requirements);
    expect(response).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrInvalidSignatureS,
      payer: V1_PAYER,
    });
    expect(payerCalls()).toBe(1);
  });

  it("does not reject a low-s EOA signature, and looks up code once", async () => {
    const { scheme, payerCalls } = facilitator("0x");
    const response = await scheme.verify(payload(sigWithS(N_HALF)), requirements);
    expect(response.invalidReason).not.toBe(Errors.ErrInvalidSignatureS);
    expect(payerCalls()).toBe(1);
  });

  it("does not reject a deployed wallet high-s signature, and looks up code once", async () => {
    const { scheme, payerCalls } = facilitator("0x6080604052");
    const response = await scheme.verify(payload(sigWithS(N_HALF + 1n)), requirements);
    expect(response.invalidReason).not.toBe(Errors.ErrInvalidSignatureS);
    expect(payerCalls()).toBe(1);
  });

  it("does not reject a non-65-byte signature, and looks up code once", async () => {
    const { scheme, payerCalls } = facilitator("0x");
    const response = await scheme.verify(payload("0x010203"), requirements);
    expect(response.invalidReason).not.toBe(Errors.ErrInvalidSignatureS);
    expect(payerCalls()).toBe(1);
  });
});

const V1_MISSING = Symbol("missing");
const V1_UINT256_PLUS_ONE = (1n << 256n).toString();

describe("ExactEvmSchemeV1 malformed payload", () => {
  const payer = "0x1234567890123456789012345678901234567890";
  const recipient = "0x0987654321098765432109876543210987654321";
  const network = "base-sepolia";

  const cases: { name: string; parent?: string; key: string; value: unknown }[] = [
    { name: "authorization missing", key: "authorization", value: V1_MISSING },
    { name: "authorization not object", key: "authorization", value: "oops" },
    { name: "signature not string", key: "signature", value: 123 },
    { name: "from missing", parent: "authorization", key: "from", value: V1_MISSING },
    { name: "from not an address", parent: "authorization", key: "from", value: "not-an-address" },
    { name: "value missing", parent: "authorization", key: "value", value: V1_MISSING },
    { name: "value not numeric", parent: "authorization", key: "value", value: "abc" },
    { name: "value null", parent: "authorization", key: "value", value: null },
    { name: "value json number", parent: "authorization", key: "value", value: 100000 },
    { name: "value negative", parent: "authorization", key: "value", value: "-1" },
    {
      name: "value over digit limit",
      parent: "authorization",
      key: "value",
      value: "1".repeat(5000),
    },
    {
      name: "value above uint256",
      parent: "authorization",
      key: "value",
      value: V1_UINT256_PLUS_ONE,
    },
    { name: "validBefore missing", parent: "authorization", key: "validBefore", value: V1_MISSING },
    {
      name: "validBefore too long",
      parent: "authorization",
      key: "validBefore",
      value: "9".repeat(79),
    },
    { name: "validAfter not string", parent: "authorization", key: "validAfter", value: [] },
    { name: "to not string", parent: "authorization", key: "to", value: 123 },
    { name: "nonce not string", parent: "authorization", key: "nonce", value: 123 },
    { name: "nonce not hex", parent: "authorization", key: "nonce", value: "zz" },
    { name: "nonce not 32 bytes", parent: "authorization", key: "nonce", value: "0x0001" },
  ];

  function body(): Record<string, unknown> {
    return {
      signature: `0x${"00".repeat(65)}`,
      authorization: {
        from: payer,
        to: recipient,
        value: "100000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce: `0x${"11".repeat(32)}`,
      },
    };
  }

  function apply(
    payload: Record<string, unknown>,
    parent: string | undefined,
    key: string,
    value: unknown,
  ) {
    const target = parent === undefined ? payload : (payload[parent] as Record<string, unknown>);
    if (value === V1_MISSING) {
      delete target[key];
      return;
    }
    target[key] = value;
  }

  function payment(payloadBody: Record<string, unknown>): PaymentPayloadV1 {
    return {
      x402Version: 1,
      scheme: "exact",
      network,
      payload: payloadBody as PaymentPayloadV1["payload"],
    };
  }

  function requirements(): PaymentRequirementsV1 {
    return {
      scheme: "exact",
      network,
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      maxAmountRequired: "100000",
      payTo: recipient,
      maxTimeoutSeconds: 3600,
      extra: { name: "USDC", version: "2" },
    };
  }

  function fieldPath(parent: string | undefined, key: string): string {
    return parent === undefined ? key : `${parent}.${key}`;
  }

  function signer(): FacilitatorEvmSigner {
    return {
      readContract: vi.fn(),
      verifyTypedData: vi.fn(),
      writeContract: vi.fn(),
      sendTransaction: vi.fn(),
      waitForTransactionReceipt: vi.fn(),
      getCode: vi.fn(),
      getAddresses: () => [],
    };
  }

  it.each(cases)("verify rejects $name", async ({ parent, key, value }) => {
    const payloadBody = body();
    apply(payloadBody, parent, key, value);
    const evmSigner = signer();
    const scheme = new ExactEvmSchemeV1(evmSigner);
    const result = await scheme.verify(payment(payloadBody) as never, requirements() as never);
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe("invalid_exact_evm_payload");
    expect(result.invalidMessage?.startsWith(`${fieldPath(parent, key)} must be `)).toBe(true);
    expect(evmSigner.getCode).not.toHaveBeenCalled();
  });

  it("verify reports payer when from is readable", async () => {
    const payloadBody = body();
    apply(payloadBody, "authorization", "value", "abc");
    const scheme = new ExactEvmSchemeV1(signer());
    const result = await scheme.verify(payment(payloadBody) as never, requirements() as never);
    expect(result.invalidReason).toBe("invalid_exact_evm_payload");
    expect(result.payer).toBe(payer);
  });

  it.each(cases)("settle rejects $name", async ({ parent, key, value }) => {
    const payloadBody = body();
    apply(payloadBody, parent, key, value);
    const evmSigner = signer();
    const scheme = new ExactEvmSchemeV1(evmSigner);
    const result = await scheme.settle(payment(payloadBody) as never, requirements() as never);
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("invalid_exact_evm_payload");
    expect(result.errorMessage?.startsWith(`${fieldPath(parent, key)} must be `)).toBe(true);
    expect(evmSigner.writeContract).not.toHaveBeenCalled();
  });
});

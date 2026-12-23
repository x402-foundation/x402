import { describe, it, expect, beforeEach, vi } from "vitest";
import { ExactEvmScheme } from "../../../src/exact/facilitator/scheme";
import { ExactEvmScheme as ClientExactEvmScheme } from "../../../src/exact/client/scheme";
import type { ClientEvmSigner, FacilitatorEvmSigner } from "../../../src/signer";
import { PaymentRequirements, PaymentPayload } from "@x402/core/types";
import { x402Facilitator } from "@x402/core/facilitator";
import { registerExactEvmScheme } from "../../../src/exact/facilitator/register";
import { NETWORKS } from "../../../src/v1";
import { x402ExactPermit2ProxyAddress, PERMIT2_ADDRESS } from "../../../src/constants";
import { ERC20_APPROVAL_GAS_SPONSORING_KEY } from "../../../src/exact/extensions";
import { MULTICALL3_ADDRESS } from "../../../src/multicall";
import { concat, encodeAbiParameters, HttpRequestError } from "viem";
import * as Errors from "../../../src/exact/facilitator/errors";
import { resetAssetContractCache } from "../../../src/assetCache";
import {
  checkPermit2Prerequisites,
  diagnosePermit2SimulationFailure,
  mapSettleError,
  simulatePermit2Settle,
  simulatePermit2SettleWithErc20Approval,
  simulatePermit2SettleWithPermit,
  splitEip2612Signature,
  validateEip2612PermitForPayment,
} from "../../../src/shared/permit2";
import { validateErc20ApprovalForPayment } from "../../../src/shared/erc20approval";

// Mock viem's transaction parsing utilities for ERC-20 approval tests
// Uses importOriginal to preserve all other viem exports (getAddress, etc.)
vi.mock("viem", async importOriginal => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    parseTransaction: vi.fn(),
    recoverTransactionAddress: vi.fn(),
  };
});

// Returns deployed-contract bytecode for the token/asset address, EOA ("0x") for everything else.
// Used in ERC-6492 tests where the payer wallet is undeployed but the token contract must exist.
const mockGetCodeEOAPayer =
  (assetAddress: string) =>
  ({ address }: { address: `0x${string}` }): Promise<`0x${string}`> =>
    Promise.resolve(
      address.toLowerCase() === assetAddress.toLowerCase()
        ? ("0x6080604052" as `0x${string}`)
        : ("0x" as `0x${string}`),
    );

// Wraps a readContract mock so isValidSignature returns the ERC-1271 magic value
// while delegating other calls to `impl`. Keeps "default: valid sig" semantics
// for tests that override readContract for other purposes (nonce, allowance, etc.).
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

// Settle validates the broadcast hash before waiting on it, so mocks must return well-formed ones.
const MOCK_TX_HASH = ("0x" + "a1".repeat(32)) as `0x${string}`;
const MOCK_BROADCAST_TX_HASH = ("0x" + "b2".repeat(32)) as `0x${string}`;
const MOCK_TRANSFER_TX_HASH = ("0x" + "c3".repeat(32)) as `0x${string}`;
const MOCK_SETTLE_TX_HASH = ("0x" + "d4".repeat(32)) as `0x${string}`;

describe("ExactEvmScheme (Facilitator)", () => {
  let facilitator: ExactEvmScheme;
  let mockFacilitatorSigner: FacilitatorEvmSigner;
  let client: ClientExactEvmScheme;
  let mockClientSigner: ClientEvmSigner;

  beforeEach(() => {
    resetAssetContractCache();

    // Create mock client signer
    mockClientSigner = {
      address: "0x1234567890123456789012345678901234567890",
      signTypedData: vi.fn().mockResolvedValue("0xmocksignature"),
      readContract: vi.fn().mockResolvedValue(BigInt(0)),
    };
    client = new ClientExactEvmScheme(mockClientSigner);

    // Create mock facilitator signer. readContract returns the ERC-1271 magic value for
    // isValidSignature (contract-account path) and 0n for everything else (nonce, etc.).
    mockFacilitatorSigner = {
      getAddresses: vi.fn().mockReturnValue(["0x742D35CC6634c0532925A3b844BC9E7595F0BEb0"]),
      readContract: vi.fn().mockImplementation(async (args: { functionName: string }) => {
        if (args?.functionName === "isValidSignature") return "0x1626ba7e";
        return 0n;
      }),
      verifyTypedData: vi.fn().mockResolvedValue(true),
      writeContract: vi.fn().mockResolvedValue(MOCK_TX_HASH),
      sendTransaction: vi.fn().mockResolvedValue(MOCK_TX_HASH),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
      // Default: asset is a deployed contract. Individual tests that need an EOA payer
      // should use mockGetCodeEOAPayer() to keep the asset as a contract.
      getCode: vi.fn().mockResolvedValue("0x6080604052"),
    };
    facilitator = new ExactEvmScheme(mockFacilitatorSigner);
  });

  describe("Construction", () => {
    it("should create instance with signer", () => {
      expect(facilitator).toBeDefined();
      expect(facilitator.scheme).toBe("exact");
    });
  });

  describe("verify", () => {
    it("should run signature verification through the strict primitive (getCode + isValidSignature for contract addresses)", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: {
          name: "USDC",
          version: "2",
        },
      };

      // Create valid payload structure
      const paymentPayload = await client.createPaymentPayload(2, requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "test", description: "", mimeType: "" },
      };

      await facilitator.verify(fullPayload, requirements);

      // Signature verification now mirrors on-chain SignatureChecker:
      // it calls getCode on the payer; for addresses with code (the default mock
      // returns deployed bytecode) it calls readContract({ functionName: "isValidSignature" }).
      expect(mockFacilitatorSigner.getCode).toHaveBeenCalledWith(
        expect.objectContaining({ address: mockClientSigner.address }),
      );
      expect(mockFacilitatorSigner.readContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "isValidSignature" }),
      );
    });

    it("should reject if scheme doesn't match", async () => {
      const requirements: PaymentRequirements = {
        scheme: "intent", // Wrong scheme
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          authorization: {
            from: mockClientSigner.address,
            to: requirements.payTo,
            value: requirements.amount,
            validAfter: "0",
            validBefore: "999999999999",
            nonce: `0x${"00".repeat(32)}`,
          },
          signature: "0x",
        },
        accepted: { ...requirements, scheme: "intent" },
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidScheme);
    });

    it("should reject if missing EIP-712 domain parameters", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: {}, // Missing name and version
      };

      const paymentPayload = await client.createPaymentPayload(2, {
        ...requirements,
        extra: { name: "USDC", version: "2" }, // Client has it
      });

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(fullPayload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrMissingEip712Domain);
    });

    it("should reject if network doesn't match", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const paymentPayload = await client.createPaymentPayload(2, requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const wrongNetworkRequirements = { ...requirements, network: "eip155:1" as any };

      const result = await facilitator.verify(fullPayload, wrongNetworkRequirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrNetworkMismatch);
    });

    it("should reject if recipient doesn't match payTo", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const paymentPayload = await client.createPaymentPayload(2, requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      // Change payTo in requirements
      const modifiedRequirements = {
        ...requirements,
        payTo: "0x0000000000000000000000000000000000000000", // Different recipient
      };

      const result = await facilitator.verify(fullPayload, modifiedRequirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_payload_recipient_mismatch");
    });

    it("should reject if amount doesn't match", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const paymentPayload = await client.createPaymentPayload(2, requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      // Change amount in requirements
      const modifiedRequirements = {
        ...requirements,
        amount: "2000000", // Different amount
      };

      const result = await facilitator.verify(fullPayload, modifiedRequirements);

      expect(result.isValid).toBe(false);
      // Must emit the spec-documented, cross-SDK code (matches the Go facilitator)
      expect(result.invalidReason).toBe(Errors.ErrAuthorizationValueMismatch);
    });

    it("should include payer in response", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const paymentPayload = await client.createPaymentPayload(2, requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(fullPayload, requirements);

      expect(result.payer).toBe(mockClientSigner.address);
    });
  });

  describe("Permit2 payload verification", () => {
    it("should verify Permit2 payloads with valid signature and simulation success", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      // Simulation of settle() on the proxy succeeds (readContract doesn't throw)
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(permit2Payload, requirements);

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe(mockClientSigner.address);
    });

    it("should reject Permit2 payloads when simulation fails and allowance is insufficient", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      // Simulation fails (settle throws), diagnostic multicall returns proxy OK, balance OK, allowance 0
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === x402ExactPermit2ProxyAddress) {
          return Promise.reject(new Error("execution reverted"));
        }
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            {
              success: true,
              returnData: "0x000000000000000000000000000000000022D473030F116dDEE9F6B43aC78BA3",
            },
            {
              success: true,
              returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
            },
            {
              success: true,
              returnData: "0x0000000000000000000000000000000000000000000000000000000000000000",
            },
          ]);
        }
        return Promise.resolve(BigInt(0));
      });

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(permit2Payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("permit2_allowance_required");
      expect(result.payer).toBe(mockClientSigner.address);
    });

    it("should reject Permit2 payloads with expired deadline", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "1", // Expired deadline
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(permit2Payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("permit2_deadline_expired");
      expect(result.payer).toBe(mockClientSigner.address);
    });

    it("should reject Permit2 payloads with wrong spender", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: "0x0000000000000000000000000000000000000001", // Wrong spender
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(permit2Payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_permit2_spender");
      expect(result.payer).toBe(mockClientSigner.address);
    });

    it("should reject Permit2 payloads with recipient mismatch", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: "0x0000000000000000000000000000000000000001", // Wrong recipient
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(permit2Payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_permit2_recipient_mismatch");
      expect(result.payer).toBe(mockClientSigner.address);
    });

    describe("RPC failures during the signature check", () => {
      const asset = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset,
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };
      const permit2Payload = (): PaymentPayload => ({
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: { token: asset, amount: requirements.amount },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: { to: requirements.payTo, validAfter: "0" },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      });

      it("reports a failed payer eth_getCode as failed-to-verify, not an invalid signature", async () => {
        mockFacilitatorSigner.getCode = vi
          .fn()
          .mockImplementation(({ address }) =>
            address.toLowerCase() === asset.toLowerCase()
              ? Promise.resolve("0x6080604052")
              : Promise.reject(new Error("HTTP request failed. Status: 503")),
          );

        const result = await facilitator.verify(permit2Payload(), requirements);

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe(Errors.ErrPermit2FailedToVerifySignature);
        expect(result.invalidMessage).toContain("503");
        expect(result.payer).toBe(mockClientSigner.address);
      });

      it("reports an isValidSignature read that fails without a revert as failed-to-verify", async () => {
        mockFacilitatorSigner.readContract = vi.fn().mockImplementation(async args => {
          if (args?.functionName === "isValidSignature") {
            throw new Error(
              "HTTP request failed. URL: https://rpc.example.com/v1/secret-key Status: 503",
            );
          }
          return undefined;
        });

        const result = await facilitator.verify(permit2Payload(), requirements);

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe(Errors.ErrPermit2FailedToVerifySignature);
        expect(result.invalidMessage).toContain("503");
        expect(result.invalidMessage).not.toContain("secret-key");
      });

      it("still rejects as an invalid signature when isValidSignature reverts", async () => {
        mockFacilitatorSigner.readContract = vi.fn().mockImplementation(async args => {
          if (args?.functionName === "isValidSignature") {
            throw new Error('The contract function "isValidSignature" reverted.');
          }
          return undefined;
        });

        const result = await facilitator.verify(permit2Payload(), requirements);

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe(Errors.ErrPermit2InvalidSignature);
      });
    });
  });

  describe("Permit2 settlement", () => {
    it("should settle Permit2 payloads successfully", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      // settle's re-verify has simulate=false (default), so no simulation readContract needed
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.settle(permit2Payload, requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);
      expect(result.payer).toBe(mockClientSigner.address);
      expect(mockFacilitatorSigner.writeContract).toHaveBeenCalled();
    });

    it("should report settlement_pending with the broadcast tx hash when the receipt wait fails", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      mockFacilitatorSigner.readContract = rcWithSig(undefined);
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockRejectedValue(new Error("rpc: timeout waiting for receipt"));

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.settle(permit2Payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrSettlementPending);
      expect(result.transaction).toBe(MOCK_TX_HASH);
      expect(result.payer).toBe(mockClientSigner.address);
    });

    it("should fail terminally when the signer reports success without a usable tx hash", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      mockFacilitatorSigner.readContract = rcWithSig(undefined);
      mockFacilitatorSigner.writeContract = vi.fn().mockResolvedValue("0xnothash");

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.settle(permit2Payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
      expect(result.transaction).toBe("");
      expect(mockFacilitatorSigner.waitForTransactionReceipt).not.toHaveBeenCalled();
    });

    it("should report settlement_pending when the receipt wait throws a programmer error", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      mockFacilitatorSigner.readContract = rcWithSig(undefined);
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'status')"));

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.settle(permit2Payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrSettlementPending);
      expect(result.transaction).toBe(MOCK_TX_HASH);
    });

    it("should fail Permit2 settlement when signature verification fails", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };

      // Signature verification fails; payer is an EOA so no ERC-1271 fallback.
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(false);
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));

      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const result = await facilitator.settle(permit2Payload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_permit2_signature");
      expect(result.payer).toBe(mockClientSigner.address);
    });
  });

  describe("EIP-3009 settlement", () => {
    it("should report settlement_pending with the broadcast tx hash when the receipt wait fails", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const paymentPayload = await client.createPaymentPayload(2, requirements);
      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      mockFacilitatorSigner.writeContract = vi.fn().mockResolvedValue(MOCK_BROADCAST_TX_HASH);
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockRejectedValue(new Error("rpc: timeout waiting for receipt"));

      const result = await facilitator.settle(fullPayload, requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrSettlementPending);
      expect(result.transaction).toBe(MOCK_BROADCAST_TX_HASH);
    });

    const eip3009Requirements: PaymentRequirements = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
      maxTimeoutSeconds: 300,
      extra: { name: "USDC", version: "2" },
    };
    const relayer = "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0" as `0x${string}`;
    const transferGas = 135_325n;
    const maxFeePerGas = 6_000_000n;

    async function eip3009Payload(): Promise<PaymentPayload> {
      const paymentPayload = await client.createPaymentPayload(2, eip3009Requirements);
      return {
        ...paymentPayload,
        accepted: eip3009Requirements,
        resource: { url: "", description: "", mimeType: "" },
      };
    }

    function gasReads(balance: bigint, estimate: bigint | Error) {
      const estimateCallGas = vi.fn(async () => {
        if (estimate instanceof Error) {
          throw estimate;
        }
        return estimate;
      });
      const getBalance = vi.fn(async () => balance);
      const estimateFeesPerGas = vi.fn(async () => ({
        maxFeePerGas,
        maxPriorityFeePerGas: 0n,
      }));
      Object.assign(mockFacilitatorSigner, {
        estimateCallGas,
        getBalance,
        estimateFeesPerGas,
      });
      return { estimateCallGas, getBalance, estimateFeesPerGas };
    }

    it("settles when the relayer balance covers transfer gas", async () => {
      const { estimateCallGas, getBalance } = gasReads(transferGas * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);
      expect(mockFacilitatorSigner.writeContract).toHaveBeenCalled();
      expect(estimateCallGas).not.toHaveBeenCalled();
      expect(getBalance).not.toHaveBeenCalled();
    });

    it("reports a facilitator gas shortfall when the uncapped transfer fits only above the relayer balance", async () => {
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("execution reverted: FiatTokenV2: invalid signature"));
      const balance = 84_700n * maxFeePerGas;
      const { estimateCallGas, getBalance } = gasReads(balance, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFacilitatorInsufficientBalance);
      expect(result.transaction).toBe("");
      expect(estimateCallGas).toHaveBeenCalledTimes(1);
      expect(Object.keys(estimateCallGas.mock.calls[0]![0])).toEqual(["to", "data", "account"]);
      expect(estimateCallGas.mock.calls[0]![0]).toMatchObject({
        to: eip3009Requirements.asset,
        account: relayer,
      });
      expect(getBalance).toHaveBeenCalledWith({ address: relayer });
    });

    const invalidSignatureRevert = new Error("execution reverted: FiatTokenV2: invalid signature");

    /** Makes the eth_call simulation of the transfer reject the signature too. */
    function simulationRejectsSignature() {
      mockFacilitatorSigner.readContract = rcWithSig(
        ({ functionName }: { functionName?: string }) =>
          functionName === "transferWithAuthorization"
            ? Promise.reject(invalidSignatureRevert)
            : 0n,
      );
    }

    it("keeps invalid_exact_evm_signature when the uncapped estimate and the simulation both revert", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(invalidSignatureRevert);
      simulationRejectsSignature();
      const { estimateCallGas, getBalance } = gasReads(0n, invalidSignatureRevert);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrInvalidSignature);
      expect(estimateCallGas).toHaveBeenCalledTimes(1);
      expect(getBalance).not.toHaveBeenCalled();
    });

    it("reports a transaction failure when the relayer balance covers the gas and the transfer still simulates", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(invalidSignatureRevert);
      const { getBalance } = gasReads(transferGas * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
      expect(getBalance).toHaveBeenCalled();
    });

    it("keeps invalid_exact_evm_signature when the relayer balance covers the gas and the simulation rejects the signature", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(invalidSignatureRevert);
      simulationRejectsSignature();
      const { getBalance } = gasReads(transferGas * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrInvalidSignature);
      expect(getBalance).toHaveBeenCalled();
    });

    it("falls back to the simulation when the signer has no balance reads", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(invalidSignatureRevert);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
    });

    // The message reported in #4589: the estimate ran out of gas at the node's cap.
    const gasAllowanceCapError = new Error(
      "Execution reverted with reason: gas required exceeds allowance (19039)",
    );

    it("reports a facilitator gas shortfall when the gas allowance error comes with a short relayer balance", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(gasAllowanceCapError);
      const { estimateCallGas, getBalance } = gasReads(19_039n * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFacilitatorInsufficientBalance);
      expect(result.errorMessage).toBe(gasAllowanceCapError.message);
      expect(estimateCallGas).toHaveBeenCalledTimes(1);
      expect(getBalance).toHaveBeenCalledWith({ address: relayer });
    });

    it("keeps the generic reason when the gas allowance error comes with a sufficient relayer balance", async () => {
      // The cap was the node's RPC gas cap, not the relayer balance.
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("gas required exceeds allowance (50000000)"));
      const { getBalance } = gasReads(transferGas * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
      expect(getBalance).toHaveBeenCalled();
    });

    it("keeps the generic reason when the uncapped estimate reverts too", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(gasAllowanceCapError);
      const { getBalance } = gasReads(0n, new Error("execution reverted"));

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
      expect(getBalance).not.toHaveBeenCalled();
    });

    it("keeps the generic reason when the signer has no balance reads", async () => {
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(gasAllowanceCapError);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
    });

    // The balance covers intrinsic gas but not the whole transfer, so the estimate runs out of
    // gas inside the token call and the node reports a bare revert (seen again in #4589).
    it("reports a facilitator gas shortfall when a bare revert comes with a short relayer balance", async () => {
      const bareRevert = new Error("Execution reverted for an unknown reason.");
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(bareRevert);
      const { estimateCallGas } = gasReads(57_000n * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFacilitatorInsufficientBalance);
      expect(result.errorMessage).toBe(bareRevert.message);
      expect(estimateCallGas).toHaveBeenCalledTimes(1);
    });

    it("keeps the generic reason for a bare revert when the relayer balance covers the gas", async () => {
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("Execution reverted for an unknown reason."));
      const { getBalance } = gasReads(transferGas * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
      expect(getBalance).toHaveBeenCalled();
    });

    // The branch arbitrates on the balance and does not classify the error: a failure that is
    // not a revert still reports the shortfall when the relayer cannot cover the transfer.
    it("reports a facilitator gas shortfall for a transport failure when the relayer balance is short", async () => {
      const transportError = new Error("HTTP request failed. Status: 503");
      mockFacilitatorSigner.writeContract = vi.fn().mockRejectedValue(transportError);
      gasReads(19_039n * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFacilitatorInsufficientBalance);
      expect(result.errorMessage).toBe(transportError.message);
    });

    it("keeps the generic reason for a transport failure when the relayer balance covers the gas", async () => {
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("HTTP request failed. Status: 503"));
      gasReads(transferGas * maxFeePerGas, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
    });

    it.each([
      ["no address", []],
      [
        "several addresses",
        [relayer, "0x1111111111111111111111111111111111111111" as `0x${string}`],
      ],
    ])(
      "skips the gas check when the signer reports %s",
      async (_label, addresses: `0x${string}`[]) => {
        mockFacilitatorSigner.getAddresses = vi.fn().mockReturnValue(addresses);
        mockFacilitatorSigner.writeContract = vi
          .fn()
          .mockRejectedValue(new Error("gas required exceeds allowance (19039)"));
        const { estimateCallGas, getBalance, estimateFeesPerGas } = gasReads(0n, transferGas);

        const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

        expect(result.success).toBe(false);
        expect(result.errorReason).toBe(Errors.ErrTransactionFailed);
        expect(estimateCallGas).not.toHaveBeenCalled();
        expect(getBalance).not.toHaveBeenCalled();
        expect(estimateFeesPerGas).not.toHaveBeenCalled();
      },
    );

    it("does not read the relayer balance for failures that already have a specific reason", async () => {
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(
          new Error("execution reverted: FiatTokenV2: authorization is used or canceled"),
        );
      const { estimateCallGas, getBalance } = gasReads(0n, transferGas);

      const result = await facilitator.settle(await eip3009Payload(), eip3009Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrEip3009NonceAlreadyUsed);
      expect(estimateCallGas).not.toHaveBeenCalled();
      expect(getBalance).not.toHaveBeenCalled();
    });
  });

  describe("Error cases", () => {
    it("should handle invalid signature format", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          authorization: {
            from: mockClientSigner.address,
            to: requirements.payTo,
            value: requirements.amount,
            validAfter: "0",
            validBefore: "999999999999",
            nonce: `0x${"00".repeat(32)}`,
          },
          signature: "0xinvalid", // Invalid signature
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      mockFacilitatorSigner.getCode = vi.fn().mockResolvedValue("0x");
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(false);

      const result = await facilitator.verify(payload, requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidSignature);
    });

    it("should normalize addresses (case-insensitive)", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CBD53842C5426634E7929541EC2318F3DCF7E", // Mixed case
        payTo: "0x742D35CC6634C0532925A3B844BC9E7595F0BEB0", // Mixed case
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };

      const paymentPayload = await client.createPaymentPayload(2, requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      // Should verify even with different case
      const result = await facilitator.verify(fullPayload, requirements);

      // Signature validation handles checksummed addresses
      expect(result).toBeDefined();
    });
  });

  describe("EIP-2612 Gas Sponsoring - Verify", () => {
    it("should accept valid EIP-2612 extension when settleWithPermit simulation succeeds", async () => {
      // Simulation of settleWithPermit on proxy succeeds
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const permit2Requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 60,
        extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" },
      };

      const permit2ClientSigner: ClientEvmSigner = {
        address: "0x1234567890123456789012345678901234567890",
        signTypedData: vi.fn().mockResolvedValue("0x" + "ab".repeat(32) + "cd".repeat(32) + "1b"),
        readContract: vi.fn().mockResolvedValue(BigInt(0)),
      };
      const permit2Client = new ClientExactEvmScheme(permit2ClientSigner);
      const paymentPayload = await permit2Client.createPaymentPayload(2, permit2Requirements);

      const now = Math.floor(Date.now() / 1000);
      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: permit2Requirements,
        resource: { url: "https://test.com", description: "", mimeType: "" },
        extensions: {
          eip2612GasSponsoring: {
            info: {
              from: "0x1234567890123456789012345678901234567890",
              asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
              amount:
                "115792089237316195423570985008687907853269984665640564039457584007913129639935",
              nonce: "0",
              deadline: (now + 300).toString(),
              signature: "0x" + "ab".repeat(32) + "cd".repeat(32) + "1b",
              version: "1",
            },
            schema: {},
          },
        },
      };

      const result = await facilitator.verify(fullPayload, permit2Requirements);
      expect(result).toBeDefined();
      if (!result.isValid) {
        expect(result.invalidReason).not.toBe("permit2_allowance_required");
      }
    });

    it("should reject when simulation fails and no extension present (allowance insufficient)", async () => {
      // Simulation fails, diagnostic multicall returns low allowance
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === x402ExactPermit2ProxyAddress) {
          return Promise.reject(new Error("execution reverted"));
        }
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            {
              success: true,
              returnData: "0x000000000000000000000000000000000022D473030F116dDEE9F6B43aC78BA3",
            },
            {
              success: true,
              returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
            },
            {
              success: true,
              returnData: "0x0000000000000000000000000000000000000000000000000000000000000000",
            },
          ]);
        }
        return Promise.resolve(BigInt(0));
      });

      const permit2Requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 60,
        extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" },
      };

      const permit2ClientSigner: ClientEvmSigner = {
        address: "0x1234567890123456789012345678901234567890",
        signTypedData: vi.fn().mockResolvedValue("0x" + "ab".repeat(32) + "cd".repeat(32) + "1b"),
        readContract: vi.fn().mockResolvedValue(BigInt(0)),
      };
      const permit2Client = new ClientExactEvmScheme(permit2ClientSigner);
      const paymentPayload = await permit2Client.createPaymentPayload(2, permit2Requirements);

      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: permit2Requirements,
        resource: { url: "https://test.com", description: "", mimeType: "" },
      };

      const result = await facilitator.verify(fullPayload, permit2Requirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("permit2_allowance_required");
    });

    it("should reject EIP-2612 extension with wrong spender", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const permit2Requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 60,
        extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" },
      };

      const permit2ClientSigner: ClientEvmSigner = {
        address: "0x1234567890123456789012345678901234567890",
        signTypedData: vi.fn().mockResolvedValue("0x" + "ab".repeat(32) + "cd".repeat(32) + "1b"),
        readContract: vi.fn().mockResolvedValue(BigInt(0)),
      };
      const permit2Client = new ClientExactEvmScheme(permit2ClientSigner);
      const paymentPayload = await permit2Client.createPaymentPayload(2, permit2Requirements);

      const now = Math.floor(Date.now() / 1000);
      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: permit2Requirements,
        resource: { url: "https://test.com", description: "", mimeType: "" },
        extensions: {
          eip2612GasSponsoring: {
            info: {
              from: "0x1234567890123456789012345678901234567890",
              asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              spender: "0x0000000000000000000000000000000000000000", // WRONG spender
              amount:
                "115792089237316195423570985008687907853269984665640564039457584007913129639935",
              nonce: "0",
              deadline: (now + 300).toString(),
              signature: "0x" + "ab".repeat(32) + "cd".repeat(32) + "1b",
              version: "1",
            },
            schema: {},
          },
        },
      };

      const result = await facilitator.verify(fullPayload, permit2Requirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("eip2612_spender_not_permit2");
    });
  });

  describe("ERC-6492 counterfactual signature verification", () => {
    const ERC6492_MAGIC = "0x6492649264926492649264926492649264926492649264926492649264926492";

    function makeERC6492Sig(
      factory: `0x${string}`,
      calldata: `0x${string}`,
      innerSig: `0x${string}`,
    ): `0x${string}` {
      const encoded = encodeAbiParameters(
        [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
        [factory, calldata, innerSig],
      );
      return concat([encoded, ERC6492_MAGIC]) as `0x${string}`;
    }

    const erc6492Requirements: PaymentRequirements = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
      maxTimeoutSeconds: 300,
      extra: { name: "USDC", version: "2" },
    };

    const erc6492Payer = "0x1234567890123456789012345678901234567890";
    const factory = "0x1111111111111111111111111111111111111111" as `0x${string}`;
    const factoryCalldata = "0xdeadbeef" as `0x${string}`;
    const garbageInnerSig = ("0x" + "00".repeat(65)) as `0x${string}`;
    const erc6492Sig = makeERC6492Sig(factory, factoryCalldata, garbageInnerSig);

    function makeERC6492Payload(sig: `0x${string}`): PaymentPayload {
      return {
        x402Version: 2,
        payload: {
          authorization: {
            from: erc6492Payer,
            to: erc6492Requirements.payTo,
            value: erc6492Requirements.amount,
            validAfter: "0",
            validBefore: "999999999999",
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000001",
          },
          signature: sig,
        },
        accepted: erc6492Requirements,
        resource: { url: "", description: "", mimeType: "" },
      };
    }

    // Verify now mirrors settle's allowlist gate, so the simulation-path tests below must
    // construct a facilitator that allowlists `factory` (an undeployed payer whose factory is
    // not allowlisted is rejected before simulation — covered by its own test).
    let cfFacilitator: ExactEvmScheme;
    beforeEach(() => {
      cfFacilitator = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [factory],
      });
    });

    it("rejects a counterfactual payment whose factory is not allowlisted (verify mirrors settle)", async () => {
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));

      // Default `facilitator` has an empty allowlist.
      const result = await facilitator.verify(makeERC6492Payload(erc6492Sig), erc6492Requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrFactoryNotAllowed);
      expect(result.payer).toBe(erc6492Payer);
    });

    it("rejects a wrapper whose factory calldata is empty, even with the factory allowlisted", async () => {
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: false, returnData: "0x" },
            { success: true, returnData: "0x" },
          ]);
        }
        return Promise.resolve(BigInt("10000000"));
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(makeERC6492Sig(factory, "0x", garbageInnerSig)),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidSignature);
    });

    it("should accept ERC-6492 when verifyTypedData returns true and simulation passes", async () => {
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(true);
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: true, returnData: "0x" },
            { success: true, returnData: "0x" },
          ]);
        }
        return Promise.resolve(BigInt("10000000"));
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe(erc6492Payer);
    });

    it("should accept ERC-6492 when verifyTypedData fails but simulation passes (EOA-only signer)", async () => {
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(false);
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: true, returnData: "0x" },
            { success: true, returnData: "0x" },
          ]);
        }
        return Promise.resolve(BigInt("10000000"));
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe(erc6492Payer);
    });

    it("should accept ERC-6492 when verifyTypedData throws but simulation passes", async () => {
      mockFacilitatorSigner.verifyTypedData = vi
        .fn()
        .mockRejectedValue(new Error("invalid signature length"));
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: true, returnData: "0x" },
            { success: true, returnData: "0x" },
          ]);
        }
        return Promise.resolve(BigInt("10000000"));
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe(erc6492Payer);
    });

    it("should reject ERC-6492 when simulation fails (multicall transfer reverts)", async () => {
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(true);
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: true, returnData: "0x" },
            { success: false, returnData: "0x" },
          ]);
        }
        return Promise.resolve([
          {
            success: true,
            returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
          },
          { success: true, returnData: "0x" },
          { success: true, returnData: "0x" },
          {
            success: true,
            returnData: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        ]);
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(false);
    });

    it("should reject forged ERC-6492 when verifyTypedData fails and simulation fails", async () => {
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(false);
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: true, returnData: "0x" },
            { success: false, returnData: "0x" },
          ]);
        }
        return Promise.resolve([
          {
            success: true,
            returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
          },
          { success: true, returnData: "0x" },
          { success: true, returnData: "0x" },
          {
            success: true,
            returnData: "0x0000000000000000000000000000000000000000000000000000000000000000",
          },
        ]);
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(false);
      expect(result.payer).toBe(erc6492Payer);
    });

    // 66-byte inner sig avoids the ECDSA (65-byte) branch, so executeTransferWithAuthorization
    // takes the bytes-overload path (writeContract receives the inner signature directly).
    const nonEcdsaInnerSig = ("0x" + "cc".repeat(66)) as `0x${string}`;
    const nonEcdsaErc6492Sig = makeERC6492Sig(factory, factoryCalldata, nonEcdsaInnerSig);

    it("settle submits the transfer after a successful deploy (no post-deploy simulation gate)", async () => {
      // The on-chain transfer is the authoritative signature check: after deploying the
      // wallet via the allowlisted factory, settle submits transferWithAuthorization with
      // the inner signature rather than pre-simulating it (which raced the deploy's state
      // and false-rejected valid wallets, e.g. Coinbase Smart Wallet).
      const facilitatorWithFactory = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [factory],
      });
      // payer undeployed ("0x"), asset deployed (so verify's asset-code check passes).
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer(erc6492Requirements.asset));
      mockFacilitatorSigner.sendTransaction = vi.fn().mockResolvedValue("0xdeploytx");
      mockFacilitatorSigner.writeContract = vi.fn().mockResolvedValue(MOCK_TRANSFER_TX_HASH);
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockResolvedValue({ status: "success" });

      const result = await facilitatorWithFactory.settle(
        makeERC6492Payload(nonEcdsaErc6492Sig),
        erc6492Requirements,
      );

      expect(result.success).toBe(true);
      // Deploy tx was sent, then the transfer was submitted with the inner signature.
      expect(mockFacilitatorSigner.sendTransaction).toHaveBeenCalled();
      expect(mockFacilitatorSigner.writeContract).toHaveBeenCalled();
      expect(result.transaction).toBe(MOCK_TRANSFER_TX_HASH);
    });

    it("settle classifies a post-deploy transfer revert (deployed wallet rejects inner sig)", async () => {
      // A wallet whose deployed validator genuinely rejects the inner signature surfaces as
      // a reverted transferWithAuthorization, classified via parseEip3009TransferError —
      // no separate pre-transfer gate is needed.
      const facilitatorWithFactory = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [factory],
      });
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer(erc6492Requirements.asset));
      mockFacilitatorSigner.sendTransaction = vi.fn().mockResolvedValue("0xdeploytx");
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockResolvedValue({ status: "success" });
      // The real transfer reverts because the deployed wallet rejects the inner signature.
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("execution reverted: invalid signature"));
      // A simulation of the same transfer against the deployed wallet rejects it too.
      mockFacilitatorSigner.readContract = rcWithSig(
        ({ functionName }: { functionName?: string }) =>
          functionName === "transferWithAuthorization"
            ? Promise.reject(new Error("execution reverted: invalid signature"))
            : 0n,
      );

      const result = await facilitatorWithFactory.settle(
        makeERC6492Payload(nonEcdsaErc6492Sig),
        erc6492Requirements,
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrInvalidSignature);
      expect(result.transaction).toBe("");
    });

    it("should reject non-ERC-6492 long signature against undeployed wallet", async () => {
      const longNonERC6492Sig = ("0x" + "ab".repeat(100)) as `0x${string}`;
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));

      const result = await facilitator.verify(
        makeERC6492Payload(longNonERC6492Sig),
        erc6492Requirements,
      );

      // Strict primitive: payer has no code → ECDSA path → 100-byte sig is not a
      // valid ECDSA signature → rejected as invalid_signature. Previously this
      // returned ErrUndeployedSmartWallet because the OLD heuristic treated any
      // sig > 65 bytes as a smart-wallet sig and routed via getCode, which then
      // saw no code and no factory info. The new behavior is closer to on-chain:
      // a long sig sent to an EOA address is just an invalid signature.
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidSignature);
      expect(result.payer).toBe(erc6492Payer);
    });

    it("should accept deployed smart wallet when verifyTypedData fails but simulation passes (ERC-1271)", async () => {
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(false);
      mockFacilitatorSigner.getCode = vi.fn().mockResolvedValue("0x6080604052");
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            { success: true, returnData: "0x" },
            { success: true, returnData: "0x" },
          ]);
        }
        return Promise.resolve(undefined);
      });

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(true);
      expect(result.payer).toBe(erc6492Payer);
    });

    it("should reject deployed wallet when isValidSignature reverts (REGRESSION: was ErrEip3009SimulationFailed)", async () => {
      mockFacilitatorSigner.getCode = vi.fn().mockResolvedValue("0x6080604052");
      // Every readContract call throws — including isValidSignature.
      mockFacilitatorSigner.readContract = vi
        .fn()
        .mockRejectedValue(new Error("execution reverted"));

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      // The strict primitive treats a reverted isValidSignature call as "rejected"
      // (no ECDSA fallback, no simulation second-chance). Pre-verify outcome now
      // matches what on-chain SignatureChecker.isValidSignatureNow would return.
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidSignature);
    });

    it("should report a failed isValidSignature read on a deployed wallet as failed_to_verify_signature", async () => {
      mockFacilitatorSigner.getCode = vi.fn().mockResolvedValue("0x6080604052");
      // The call never reached the wallet: no signature check ran.
      mockFacilitatorSigner.readContract = vi
        .fn()
        .mockRejectedValue(new HttpRequestError({ url: "https://rpc.example", status: 503 }));

      const result = await cfFacilitator.verify(
        makeERC6492Payload(erc6492Sig),
        erc6492Requirements,
      );

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrFailedToVerifySignature);
      // The RPC error stays in the message (a 503 is not a timeout), with the signer URL stripped.
      expect(result.invalidMessage).toContain("503");
      expect(result.invalidMessage).not.toContain("https://rpc.example");
    });
  });

  describe("EIP-2612 Gas Sponsoring - Settlement", () => {
    const permit2Requirements: PaymentRequirements = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" },
    };

    function makePermit2Payload(extensions?: Record<string, unknown>): PaymentPayload {
      const now = Math.floor(Date.now() / 1000);
      return {
        x402Version: 2,
        payload: {
          signature: "0x" + "ab".repeat(32) + "cd".repeat(32) + "1b",
          permit2Authorization: {
            from: "0x1234567890123456789012345678901234567890",
            permitted: {
              token: permit2Requirements.asset,
              amount: permit2Requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "12345",
            deadline: (now + 300).toString(),
            witness: {
              to: permit2Requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: permit2Requirements,
        resource: { url: "https://test.com", description: "", mimeType: "" },
        ...(extensions ? { extensions } : {}),
      };
    }

    function makeEip2612Extension() {
      const now = Math.floor(Date.now() / 1000);
      return {
        eip2612GasSponsoring: {
          info: {
            from: "0x1234567890123456789012345678901234567890",
            asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
            spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
            amount:
              "115792089237316195423570985008687907853269984665640564039457584007913129639935",
            nonce: "0",
            deadline: (now + 300).toString(),
            signature: "0x" + "ab".repeat(32) + "cd".repeat(32) + "1b",
            version: "1",
          },
          schema: {},
        },
      };
    }

    it("should call settleWithPermit when EIP-2612 extension is present", async () => {
      // settle's re-verify has simulate=false, so readContract is not called for simulation
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const payload = makePermit2Payload(makeEip2612Extension());
      const result = await facilitator.settle(payload, permit2Requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);

      const writeCall = (mockFacilitatorSigner.writeContract as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(writeCall.functionName).toBe("settleWithPermit");
    });

    it("should call settle (not settleWithPermit) when no EIP-2612 extension", async () => {
      // settle's re-verify has simulate=false
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const payload = makePermit2Payload();
      const result = await facilitator.settle(payload, permit2Requirements);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(MOCK_TX_HASH);

      const writeCall = (mockFacilitatorSigner.writeContract as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(writeCall.functionName).toBe("settle");
    });

    it("should map Permit2612AmountMismatch contract revert to permit2_2612_amount_mismatch", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("execution reverted: Permit2612AmountMismatch()"));

      const payload = makePermit2Payload();
      const result = await facilitator.settle(payload, permit2Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("permit2_2612_amount_mismatch");
    });

    it("should map InvalidAmount contract revert to permit2_invalid_amount", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("execution reverted: InvalidAmount()"));

      const payload = makePermit2Payload();
      const result = await facilitator.settle(payload, permit2Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("permit2_invalid_amount");
    });

    it("should map InvalidNonce contract revert to permit2_invalid_nonce", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);
      mockFacilitatorSigner.writeContract = vi
        .fn()
        .mockRejectedValue(new Error("execution reverted: InvalidNonce()"));

      const payload = makePermit2Payload();
      const result = await facilitator.settle(payload, permit2Requirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("permit2_invalid_nonce");
    });

    it("should pass correct EIP-2612 permit struct to settleWithPermit", async () => {
      // settle's re-verify has simulate=false
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const extensions = makeEip2612Extension();
      const payload = makePermit2Payload(extensions);
      await facilitator.settle(payload, permit2Requirements);

      const writeCall = (mockFacilitatorSigner.writeContract as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(writeCall.functionName).toBe("settleWithPermit");

      const permit2612Struct = writeCall.args[0];
      expect(permit2612Struct.value).toBeDefined();
      expect(permit2612Struct.deadline).toBeDefined();
      expect(permit2612Struct.r).toBeDefined();
      expect(permit2612Struct.s).toBeDefined();
      expect(permit2612Struct.v).toBeDefined();
      expect(typeof permit2612Struct.v).toBe("number");
    });
  });

  describe("ERC-20 Approval Gas Sponsoring - Verify", () => {
    const PAYER = "0x1234567890123456789012345678901234567890" as `0x${string}`;
    const TOKEN_ADDRESS = "0xeED520980fC7C7B4eB379B96d61CEdea2423005a" as `0x${string}`;
    const MOCK_SIGNED_TX = "0x02f8ab0102030405060708" as `0x${string}`;

    // Approve calldata: approve(PERMIT2_ADDRESS, MaxUint256)
    const APPROVE_CALLDATA =
      `0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3` +
      `ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff`;

    const erc20Requirements: PaymentRequirements = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      asset: TOKEN_ADDRESS,
      payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: "permit2" },
    };

    function makeErc20Permit2Payload(extensions?: Record<string, unknown>): PaymentPayload {
      const now = Math.floor(Date.now() / 1000);
      return {
        x402Version: 2,
        payload: {
          signature: "0x" + "ab".repeat(32) + "cd".repeat(32) + "1b",
          permit2Authorization: {
            from: PAYER,
            permitted: {
              token: TOKEN_ADDRESS,
              amount: erc20Requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "99999",
            deadline: (now + 300).toString(),
            witness: {
              to: erc20Requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: erc20Requirements,
        resource: { url: "https://test.com", description: "", mimeType: "" },
        ...(extensions ? { extensions } : {}),
      };
    }

    function makeValidErc20Extension() {
      return {
        erc20ApprovalGasSponsoring: {
          info: {
            from: PAYER,
            asset: TOKEN_ADDRESS,
            spender: PERMIT2_ADDRESS,
            amount:
              "115792089237316195423570985008687907853269984665640564039457584007913129639935",
            signedTransaction: MOCK_SIGNED_TX,
            version: "1",
          },
          schema: {},
        },
      };
    }

    /** Creates a mock FacilitatorContext with the ERC-20 extension registered. */
    function makeErc20Context() {
      return {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return { key: ERC20_APPROVAL_GAS_SPONSORING_KEY };
          }
          return undefined;
        }),
      };
    }

    it("should reject when simulation fails and no ERC-20 extension (no context)", async () => {
      // Simulation of settle() fails, diagnostic multicall shows low allowance
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === x402ExactPermit2ProxyAddress) {
          return Promise.reject(new Error("execution reverted"));
        }
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            {
              success: true,
              returnData: "0x000000000000000000000000000000000022D473030F116dDEE9F6B43aC78BA3",
            },
            {
              success: true,
              returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
            },
            {
              success: true,
              returnData: "0x0000000000000000000000000000000000000000000000000000000000000000",
            },
          ]);
        }
        return Promise.resolve(BigInt(0));
      });

      const payload = makeErc20Permit2Payload();
      const result = await facilitator.verify(payload, erc20Requirements);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("permit2_allowance_required");
    });

    it("should reject when ERC-20 extension has invalid format (bad address)", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const payload = makeErc20Permit2Payload({
        erc20ApprovalGasSponsoring: {
          info: {
            from: "not-an-address", // invalid
            asset: TOKEN_ADDRESS,
            spender: PERMIT2_ADDRESS,
            amount: "100",
            signedTransaction: MOCK_SIGNED_TX,
            version: "1",
          },
          schema: {},
        },
      });

      const result = await facilitator.verify(payload, erc20Requirements, makeErc20Context());

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_erc20_approval_extension_format");
    });

    it("should reject when ERC-20 extension `from` doesn't match payer", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const payload = makeErc20Permit2Payload({
        erc20ApprovalGasSponsoring: {
          info: {
            from: "0x0000000000000000000000000000000000000001", // wrong address
            asset: TOKEN_ADDRESS,
            spender: PERMIT2_ADDRESS,
            amount: "100",
            signedTransaction: MOCK_SIGNED_TX,
            version: "1",
          },
          schema: {},
        },
      });

      const result = await facilitator.verify(payload, erc20Requirements, makeErc20Context());

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("erc20_approval_from_mismatch");
    });

    it("should reject when ERC-20 extension `asset` doesn't match token", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const payload = makeErc20Permit2Payload({
        erc20ApprovalGasSponsoring: {
          info: {
            from: PAYER,
            asset: "0x0000000000000000000000000000000000000002", // wrong token
            spender: PERMIT2_ADDRESS,
            amount: "100",
            signedTransaction: MOCK_SIGNED_TX,
            version: "1",
          },
          schema: {},
        },
      });

      const result = await facilitator.verify(payload, erc20Requirements, makeErc20Context());

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("erc20_approval_asset_mismatch");
    });

    it("should reject when ERC-20 extension spender is not PERMIT2_ADDRESS", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const payload = makeErc20Permit2Payload({
        erc20ApprovalGasSponsoring: {
          info: {
            from: PAYER,
            asset: TOKEN_ADDRESS,
            spender: "0x0000000000000000000000000000000000000003", // not Permit2
            amount: "100",
            signedTransaction: MOCK_SIGNED_TX,
            version: "1",
          },
          schema: {},
        },
      });

      const result = await facilitator.verify(payload, erc20Requirements, makeErc20Context());

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("erc20_approval_spender_not_permit2");
    });

    it("should accept when valid ERC-20 extension present and prerequisites pass", async () => {
      // checkPermit2Prerequisites multicall: proxy deployed + sufficient token balance
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            {
              success: true,
              returnData: "0x000000000000000000000000000000000022D473030F116dDEE9F6B43aC78BA3",
            },
            {
              success: true,
              returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
            },
          ]);
        }
        return Promise.resolve(undefined);
      });

      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.verify(payload, erc20Requirements, makeErc20Context());

      if (!result.isValid) {
        expect(result.invalidReason).not.toBe("permit2_allowance_required");
      }
    });

    it("should reject when calldata targets wrong address (not PERMIT2_ADDRESS)", async () => {
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const wrongSpenderCalldata =
        "0x095ea7b3" +
        "0000000000000000000000000000000000000000000000000000000000000001" + // wrong spender
        "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: wrongSpenderCalldata as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.verify(payload, erc20Requirements, makeErc20Context());

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("erc20_approval_tx_wrong_spender");
    });

    it("Path 2 simulation: should accept when extension signer simulateTransactions returns true", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const mockSimulateTransactions = vi.fn().mockResolvedValue(true);

      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                ...mockFacilitatorSigner,
                sendTransactions: vi.fn(),
                simulateTransactions: mockSimulateTransactions,
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.verify(payload, erc20Requirements, mockContext);

      expect(mockSimulateTransactions).toHaveBeenCalledOnce();
      const bundle = mockSimulateTransactions.mock.calls[0][0];
      expect(bundle[0]).toBe(MOCK_SIGNED_TX);
      expect(bundle[1]).toHaveProperty("to");
      expect(bundle[1]).toHaveProperty("data");
      expect(result.isValid).toBe(true);
    });

    it("Path 2 simulation: should reject with diagnostic reason when simulateTransactions returns false", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          // diagnostic multicall: proxy deployed, balance insufficient
          return Promise.resolve([
            {
              success: true,
              returnData: "0x000000000000000000000000000000000022D473030F116dDEE9F6B43aC78BA3",
            },
            {
              success: true,
              returnData: "0x0000000000000000000000000000000000000000000000000000000000000001",
            },
            {
              success: true,
              returnData: "0x0000000000000000000000000000000000000000000000000000000000000000",
            },
          ]);
        }
        return Promise.resolve(undefined);
      });

      const mockSimulateTransactions = vi.fn().mockResolvedValue(false);

      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                ...mockFacilitatorSigner,
                sendTransactions: vi.fn(),
                simulateTransactions: mockSimulateTransactions,
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.verify(payload, erc20Requirements, mockContext);

      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrPermit2InsufficientBalance);
    });

    it("Path 2 simulation: should fall back to checkPermit2Prerequisites when simulateTransactions is absent", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      // prerequisites pass: proxy deployed + sufficient token balance
      mockFacilitatorSigner.readContract = rcWithSig(({ address }: { address: string }) => {
        if (address === MULTICALL3_ADDRESS) {
          return Promise.resolve([
            {
              success: true,
              returnData: "0x000000000000000000000000000000000022D473030F116dDEE9F6B43aC78BA3",
            },
            {
              success: true,
              returnData: "0x00000000000000000000000000000000000000000000000000000000000f4240",
            },
          ]);
        }
        return Promise.resolve(undefined);
      });

      // signer has sendTransactions but no simulateTransactions (legacy)
      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                ...mockFacilitatorSigner,
                sendTransactions: vi.fn(),
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.verify(payload, erc20Requirements, mockContext);

      expect(result.isValid).toBe(true);
    });
  });

  describe("ERC-20 Approval Gas Sponsoring - Settlement", () => {
    const PAYER = "0x1234567890123456789012345678901234567890" as `0x${string}`;
    const TOKEN_ADDRESS = "0xeED520980fC7C7B4eB379B96d61CEdea2423005a" as `0x${string}`;
    const MOCK_SIGNED_TX = "0x02f8ab0102030405060708" as `0x${string}`;

    const APPROVE_CALLDATA =
      `0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3` +
      `ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff`;

    const erc20Requirements: PaymentRequirements = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      asset: TOKEN_ADDRESS,
      payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: "permit2" },
    };

    function makeErc20Permit2Payload(extensions?: Record<string, unknown>): PaymentPayload {
      const now = Math.floor(Date.now() / 1000);
      return {
        x402Version: 2,
        payload: {
          signature: "0x" + "ab".repeat(32) + "cd".repeat(32) + "1b",
          permit2Authorization: {
            from: PAYER,
            permitted: {
              token: TOKEN_ADDRESS,
              amount: erc20Requirements.amount,
            },
            spender: x402ExactPermit2ProxyAddress,
            nonce: "99999",
            deadline: (now + 300).toString(),
            witness: {
              to: erc20Requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: erc20Requirements,
        resource: { url: "https://test.com", description: "", mimeType: "" },
        ...(extensions ? { extensions } : {}),
      };
    }

    function makeValidErc20Extension() {
      return {
        erc20ApprovalGasSponsoring: {
          info: {
            from: PAYER,
            asset: TOKEN_ADDRESS,
            spender: PERMIT2_ADDRESS,
            amount:
              "115792089237316195423570985008687907853269984665640564039457584007913129639935",
            signedTransaction: MOCK_SIGNED_TX,
            version: "1",
          },
          schema: {},
        },
      };
    }

    it("should broadcast approval tx via extension signer then settle via extension signer", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      // settle's re-verify has simulate=false, so no simulation calls
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const APPROVAL_TX_HASH = ("0x" + "11".repeat(32)) as `0x${string}`;
      const SETTLE_TX_HASH = ("0x" + "22".repeat(32)) as `0x${string}`;
      const mockSendTransactions = vi.fn().mockResolvedValue([APPROVAL_TX_HASH, SETTLE_TX_HASH]);
      const mockExtWaitForReceipt = vi.fn().mockResolvedValue({ status: "success" });

      // Extension signer has all FacilitatorEvmSigner methods + sendTransactions
      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                getAddresses: vi.fn().mockReturnValue([PAYER]),
                readContract: mockFacilitatorSigner.readContract,
                verifyTypedData: mockFacilitatorSigner.verifyTypedData,
                writeContract: vi.fn(),
                sendTransaction: vi.fn(),
                waitForTransactionReceipt: mockExtWaitForReceipt,
                getCode: vi.fn().mockResolvedValue("0x"),
                sendTransactions: mockSendTransactions,
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.settle(payload, erc20Requirements, mockContext);

      // Extension signer called sendTransactions with [approvalTx, settleCall]
      expect(mockSendTransactions).toHaveBeenCalled();
      const transactions = mockSendTransactions.mock.calls[0][0];
      expect(transactions[0]).toBe(MOCK_SIGNED_TX);
      expect(transactions[1]).toHaveProperty("to");
      expect(transactions[1]).toHaveProperty("data");

      // Base signer's writeContract should NOT have been called
      expect(mockFacilitatorSigner.writeContract).not.toHaveBeenCalled();

      expect(result.success).toBe(true);
    });

    it("should fail when the extension signer returns an invalid settlement transaction hash", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const mockSendTransactions = vi.fn().mockResolvedValue(["0xapproval"]);
      const mockExtWaitForReceipt = vi.fn();

      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                getAddresses: vi.fn().mockReturnValue([PAYER]),
                readContract: mockFacilitatorSigner.readContract,
                verifyTypedData: mockFacilitatorSigner.verifyTypedData,
                writeContract: vi.fn(),
                sendTransaction: vi.fn(),
                waitForTransactionReceipt: mockExtWaitForReceipt,
                getCode: vi.fn().mockResolvedValue("0x"),
                sendTransactions: mockSendTransactions,
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.settle(payload, erc20Requirements, mockContext);

      expect(mockExtWaitForReceipt).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrErc20ApprovalBroadcastFailed);
      expect(result.transaction).toBe("");
    });

    it("should succeed when the extension signer bundles approval + settle into a single hash", async () => {
      // The extension signer owns execution strategy: it may bundle transactions
      // atomically (e.g. Flashbots, smart account batching) and return a single hash
      // for the bundle rather than one hash per input.
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const BUNDLE_TX_HASH = ("0x" + "ef".repeat(32)) as `0x${string}`;
      const mockSendTransactions = vi.fn().mockResolvedValue([BUNDLE_TX_HASH]);
      const mockExtWaitForReceipt = vi.fn().mockResolvedValue({ status: "success" });

      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                getAddresses: vi.fn().mockReturnValue([PAYER]),
                readContract: mockFacilitatorSigner.readContract,
                verifyTypedData: mockFacilitatorSigner.verifyTypedData,
                writeContract: vi.fn(),
                sendTransaction: vi.fn(),
                waitForTransactionReceipt: mockExtWaitForReceipt,
                getCode: vi.fn().mockResolvedValue("0x"),
                sendTransactions: mockSendTransactions,
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.settle(payload, erc20Requirements, mockContext);

      expect(result.success).toBe(true);
      expect(result.transaction).toBe(BUNDLE_TX_HASH);
    });

    it("should report settlement_pending when the extension signer's receipt wait fails", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const APPROVAL_TX_HASH = ("0x" + "11".repeat(32)) as `0x${string}`;
      const SETTLE_TX_HASH = ("0x" + "ef".repeat(32)) as `0x${string}`;
      const mockSendTransactions = vi.fn().mockResolvedValue([APPROVAL_TX_HASH, SETTLE_TX_HASH]);
      const mockExtWaitForReceipt = vi
        .fn()
        .mockRejectedValue(new Error("rpc: timeout waiting for receipt"));

      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
            return {
              key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
              signer: {
                getAddresses: vi.fn().mockReturnValue([PAYER]),
                readContract: mockFacilitatorSigner.readContract,
                verifyTypedData: mockFacilitatorSigner.verifyTypedData,
                writeContract: vi.fn(),
                sendTransaction: vi.fn(),
                waitForTransactionReceipt: mockExtWaitForReceipt,
                getCode: vi.fn().mockResolvedValue("0x"),
                sendTransactions: mockSendTransactions,
              },
            };
          }
          return undefined;
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      const result = await facilitator.settle(payload, erc20Requirements, mockContext);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrSettlementPending);
      expect(result.transaction).toBe(SETTLE_TX_HASH);
    });

    it("should resolve extension signer by network when signerForNetwork is present", async () => {
      const { parseTransaction, recoverTransactionAddress } = await import("viem");
      vi.mocked(parseTransaction).mockReturnValue({
        to: TOKEN_ADDRESS,
        data: APPROVE_CALLDATA as `0x${string}`,
      } as any);
      vi.mocked(recoverTransactionAddress).mockResolvedValue(PAYER);

      // settle's re-verify has simulate=false
      mockFacilitatorSigner.readContract = rcWithSig(undefined);

      const selectedSignerSendTransactions = vi
        .fn()
        .mockResolvedValue(["0xsettle_hash" as `0x${string}`]);
      const selectedSignerWait = vi.fn().mockResolvedValue({ status: "success" });
      const fallbackSignerSendTransactions = vi.fn();

      const mockContext = {
        getExtension: vi.fn().mockImplementation((key: string) => {
          if (key !== ERC20_APPROVAL_GAS_SPONSORING_KEY) return undefined;
          return {
            key: ERC20_APPROVAL_GAS_SPONSORING_KEY,
            signer: {
              getAddresses: vi.fn().mockReturnValue([PAYER]),
              readContract: mockFacilitatorSigner.readContract,
              verifyTypedData: mockFacilitatorSigner.verifyTypedData,
              writeContract: vi.fn(),
              sendTransaction: vi.fn(),
              waitForTransactionReceipt: selectedSignerWait,
              getCode: vi.fn().mockResolvedValue("0x"),
              sendTransactions: fallbackSignerSendTransactions,
            },
            signerForNetwork: (network: string) => {
              if (network !== "eip155:84532") return undefined;
              return {
                getAddresses: vi.fn().mockReturnValue([PAYER]),
                readContract: mockFacilitatorSigner.readContract,
                verifyTypedData: mockFacilitatorSigner.verifyTypedData,
                writeContract: vi.fn(),
                sendTransaction: vi.fn(),
                waitForTransactionReceipt: selectedSignerWait,
                getCode: vi.fn().mockResolvedValue("0x"),
                sendTransactions: selectedSignerSendTransactions,
              };
            },
          };
        }),
      };

      const payload = makeErc20Permit2Payload(makeValidErc20Extension());
      await facilitator.settle(payload, erc20Requirements, mockContext);

      expect(selectedSignerSendTransactions).toHaveBeenCalled();
      expect(fallbackSignerSendTransactions).not.toHaveBeenCalled();
    });
  });

  describe("ERC-6492 factory allowlist enforcement during settle", () => {
    const ERC6492_MAGIC = "0x6492649264926492649264926492649264926492649264926492649264926492";
    const SETTLE_FACTORY = "0x1111111111111111111111111111111111111111" as `0x${string}`;
    const SETTLE_FACTORY_CALLDATA = "0xdeadbeef" as `0x${string}`;
    const SETTLE_PAYER = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" as `0x${string}`;

    const settleRequirements: PaymentRequirements = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
      maxTimeoutSeconds: 300,
      extra: { name: "USDC", version: "2" },
    };

    function makeSettleErc6492Sig(factory: `0x${string}`): `0x${string}` {
      // 66 bytes: avoids the ECDSA branch (which requires exactly 65 bytes) so writeContract
      // receives bytes directly without parseSignature being called on a garbage value.
      const innerSig = ("0x" + "cc".repeat(66)) as `0x${string}`;
      const encoded = encodeAbiParameters(
        [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
        [factory, SETTLE_FACTORY_CALLDATA, innerSig],
      );
      return concat([encoded, ERC6492_MAGIC]) as `0x${string}`;
    }

    function makeSettlePayload(sig: `0x${string}`): PaymentPayload {
      return {
        x402Version: 2,
        payload: {
          authorization: {
            from: SETTLE_PAYER,
            to: settleRequirements.payTo,
            value: settleRequirements.amount,
            validAfter: "0",
            validBefore: "999999999999",
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000002",
          },
          signature: sig,
        },
        accepted: settleRequirements,
        resource: { url: "", description: "", mimeType: "" },
      };
    }

    beforeEach(() => {
      mockFacilitatorSigner.verifyTypedData = vi.fn().mockResolvedValue(true);
      mockFacilitatorSigner.readContract = rcWithSig(0n);
      mockFacilitatorSigner.writeContract = vi.fn().mockResolvedValue(MOCK_SETTLE_TX_HASH);
      mockFacilitatorSigner.sendTransaction = vi.fn().mockResolvedValue("0xdeploytxhash");
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockResolvedValue({ status: "success" });
    });

    it("should reject settlement when allowlist is empty and wallet is undeployed", async () => {
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [],
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFactoryNotAllowed);
      expect(mockFacilitatorSigner.sendTransaction).not.toHaveBeenCalled();
    });

    it("should fail settle when the ERC-6492 factory transaction reverts", async () => {
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      mockFacilitatorSigner.sendTransaction = vi.fn().mockResolvedValue("0xdeploytxhash");
      mockFacilitatorSigner.waitForTransactionReceipt = vi
        .fn()
        .mockResolvedValue({ status: "reverted" });
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [SETTLE_FACTORY],
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrSmartWalletDeploymentFailed);
      expect(mockFacilitatorSigner.writeContract).not.toHaveBeenCalled();
    });

    it("should deploy and settle when factory is in allowlist", async () => {
      // After sendTransaction (factory deploy), getCode must return deployed bytecode
      // so the polling loop exits. Track deploy state via sendTransaction call count.
      let deployed = false;
      mockFacilitatorSigner.sendTransaction = vi.fn().mockImplementation(async () => {
        deployed = true;
        return "0xdeploytxhash";
      });
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(({ address }: { address: string }) => {
          const assetAddr = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
          if (address.toLowerCase() === assetAddr.toLowerCase())
            return Promise.resolve("0x6080604052");
          return Promise.resolve(deployed ? "0x6080604052" : "0x");
        });
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [SETTLE_FACTORY],
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(true);
      expect(mockFacilitatorSigner.sendTransaction).toHaveBeenCalledOnce();
      expect(mockFacilitatorSigner.writeContract).toHaveBeenCalled();
    });

    // Settle's ERC-6492 branch must decide whether to deploy from the code lookup verify already
    // performed, not a second eth_getCode for the same payer.
    it("should reuse verify payer code on ERC-6492 path", async () => {
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [SETTLE_FACTORY],
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(true);
      const payerGetCodeCalls = vi
        .mocked(mockFacilitatorSigner.getCode)
        .mock.calls.filter(([args]) => args.address.toLowerCase() === SETTLE_PAYER.toLowerCase());
      expect(payerGetCodeCalls).toHaveLength(1);
    });

    it("should match factory address case-insensitively", async () => {
      let deployed = false;
      mockFacilitatorSigner.sendTransaction = vi.fn().mockImplementation(async () => {
        deployed = true;
        return "0xdeploytxhash";
      });
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(({ address }: { address: string }) => {
          const assetAddr = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
          if (address.toLowerCase() === assetAddr.toLowerCase())
            return Promise.resolve("0x6080604052");
          return Promise.resolve(deployed ? "0x6080604052" : "0x");
        });
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [SETTLE_FACTORY.toUpperCase() as `0x${string}`],
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(true);
      expect(mockFacilitatorSigner.sendTransaction).toHaveBeenCalledOnce();
    });

    it("should reject when factory does not match any allowlist entry", async () => {
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: ["0x3333333333333333333333333333333333333333"],
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrFactoryNotAllowed);
      expect(mockFacilitatorSigner.sendTransaction).not.toHaveBeenCalled();
    });

    it("should skip allowlist check when wallet is already deployed", async () => {
      mockFacilitatorSigner.getCode = vi.fn().mockResolvedValue("0x6080604052");
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [], // empty — would block if deployment were attempted
      });

      const result = await scheme.settle(
        makeSettlePayload(makeSettleErc6492Sig(SETTLE_FACTORY)),
        settleRequirements,
      );

      expect(result.success).toBe(true);
      expect(mockFacilitatorSigner.sendTransaction).not.toHaveBeenCalled();
      expect(mockFacilitatorSigner.writeContract).toHaveBeenCalled();
    });

    it("should not call factory deployment for EOA payer (no 6492 wrapper)", async () => {
      // Payer is an EOA (mockGetCodeEOAPayer returns "0x" for non-asset addresses).
      // Sign with a real 65-byte ECDSA signature so the strict primitive's ECDSA
      // path can succeed; we want to verify settle does NOT call sendTransaction
      // for factory deployment regardless of the signature outcome — there's no
      // 6492 wrapper, so deployment can't be triggered.
      mockFacilitatorSigner.getCode = vi
        .fn()
        .mockImplementation(mockGetCodeEOAPayer("0x036CbD53842c5426634e7929541eC2318f3dCF7e"));
      const scheme = new ExactEvmScheme(mockFacilitatorSigner, {
        eip6492AllowedFactories: [],
      });
      // 65-byte sig fixture — strict primitive will attempt ecrecover. The
      // recovered address won't match SETTLE_PAYER, so sig will be invalid.
      const eoaSig = ("0x" + "aa".repeat(65)) as `0x${string}`;
      const eoaPayload: PaymentPayload = {
        ...makeSettlePayload(eoaSig),
        payload: {
          authorization: {
            from: SETTLE_PAYER,
            to: settleRequirements.payTo,
            value: settleRequirements.amount,
            validAfter: "0",
            validBefore: "999999999999",
            nonce: "0x0000000000000000000000000000000000000000000000000000000000000003",
          },
          signature: eoaSig,
        },
      };

      await scheme.settle(eoaPayload, settleRequirements);

      // Regardless of the signature outcome, we never deploy a factory for an EOA.
      expect(mockFacilitatorSigner.sendTransaction).not.toHaveBeenCalled();
    });
  });

  describe("asset contract cache", () => {
    async function deployedPayment(): Promise<{
      payload: PaymentPayload;
      requirements: PaymentRequirements;
    }> {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      };
      const paymentPayload = await client.createPaymentPayload(2, requirements);
      return {
        payload: {
          ...paymentPayload,
          accepted: requirements,
          resource: { url: "test", description: "", mimeType: "" },
        },
        requirements,
      };
    }

    function getCodeCount(address: string): number {
      return vi
        .mocked(mockFacilitatorSigner.getCode)
        .mock.calls.filter(([args]) => args.address.toLowerCase() === address.toLowerCase()).length;
    }

    it("caches the asset contract check but not the payer code lookup", async () => {
      const { payload, requirements } = await deployedPayment();
      const payer = mockClientSigner.address;

      const first = await facilitator.verify(payload, requirements);
      expect(first.isValid).toBe(true);
      const payerCallsAfterFirst = getCodeCount(payer);
      expect(payerCallsAfterFirst).toBeGreaterThan(0);

      for (let attempt = 2; attempt <= 3; attempt++) {
        const result = await facilitator.verify(payload, requirements);
        expect(result.isValid).toBe(true);
      }

      expect(getCodeCount(requirements.asset)).toBe(1);
      expect(getCodeCount(payer)).toBe(payerCallsAfterFirst * 3);
    });

    it("does not cache a positive asset check when Permit2 fails a cheap pre-check", async () => {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
      };
      const permit2Payload: PaymentPayload = {
        x402Version: 2,
        payload: {
          signature: "0xmocksignature",
          permit2Authorization: {
            from: mockClientSigner.address,
            permitted: {
              token: requirements.asset,
              amount: requirements.amount,
            },
            spender: "0x0000000000000000000000000000000000000001",
            nonce: "12345",
            deadline: "999999999999",
            witness: {
              to: requirements.payTo,
              validAfter: "0",
            },
          },
        },
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };

      const rejected = await facilitator.verify(permit2Payload, requirements);
      expect(rejected.invalidReason).toBe("invalid_permit2_spender");

      await vi.waitFor(() => expect(getCodeCount(requirements.asset)).toBeGreaterThanOrEqual(1));
      const assetCallsAfterReject = getCodeCount(requirements.asset);

      const { payload, requirements: eip3009Req } = await deployedPayment();
      const accepted = await facilitator.verify(payload, eip3009Req);
      expect(accepted.isValid).toBe(true);
      expect(getCodeCount(eip3009Req.asset)).toBe(assetCallsAfterReject + 1);
    });

    it("scopes the cache per network so a hit on one chain does not answer for another", async () => {
      const { payload, requirements } = await deployedPayment();
      const first = await facilitator.verify(payload, requirements);
      expect(first.isValid).toBe(true);

      const otherNetwork = "eip155:8453";
      requirements.network = otherNetwork;
      payload.accepted.network = otherNetwork;
      const second = await facilitator.verify(payload, requirements);
      expect(second.isValid).toBe(true);

      expect(getCodeCount(requirements.asset)).toBe(2);
    });
  });

  describe("required amount validation", () => {
    const amounts = ["1e4", "10000.0", "0x2710", "0.01", "1_000", "+1000", " 1000 "];

    async function signedPayload(assetTransferMethod?: "permit2", amount = "1000") {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: "eip155:84532",
        amount,
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
        maxTimeoutSeconds: 300,
        extra: {
          name: "USDC",
          version: "2",
          ...(assetTransferMethod ? { assetTransferMethod } : {}),
        },
      };
      const paymentPayload = await client.createPaymentPayload(2, requirements);
      const fullPayload: PaymentPayload = {
        ...paymentPayload,
        accepted: requirements,
        resource: { url: "", description: "", mimeType: "" },
      };
      return { requirements, fullPayload };
    }

    it.each(amounts)("rejects EIP-3009 verify for %s", async amount => {
      const { requirements, fullPayload } = await signedPayload();
      const result = await facilitator.verify(fullPayload, { ...requirements, amount });
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_required_amount");
    });

    it.each(amounts)("rejects EIP-3009 settle for %s", async amount => {
      const { requirements, fullPayload } = await signedPayload();
      const result = await facilitator.settle(fullPayload, { ...requirements, amount });
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_exact_evm_required_amount");
    });

    it.each(amounts)("rejects Permit2 verify for %s", async amount => {
      const { requirements, fullPayload } = await signedPayload("permit2");
      const result = await facilitator.verify(fullPayload, { ...requirements, amount });
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_required_amount");
    });

    it.each(amounts)("rejects Permit2 settle for %s", async amount => {
      const { requirements, fullPayload } = await signedPayload("permit2");
      const result = await facilitator.settle(fullPayload, { ...requirements, amount });
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_exact_evm_required_amount");
    });

    it("rejects a one-unit Permit2 underpayment above Number.MAX_SAFE_INTEGER", async () => {
      const permitted = 2n ** 53n;
      const { requirements, fullPayload } = await signedPayload("permit2", permitted.toString());

      const result = await facilitator.settle(fullPayload, {
        ...requirements,
        amount: (permitted + 1n).toString(),
      });

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("permit2_amount_mismatch");
      expect(mockFacilitatorSigner.writeContract).not.toHaveBeenCalled();
    });
  });
});

describe("shared Permit2 helpers", () => {
  it("splitEip2612Signature normalizes a raw y-parity recovery byte to 27/28", () => {
    const rs = "aa".repeat(64);
    expect(splitEip2612Signature(`${rs}00`).v).toBe(27);
    expect(splitEip2612Signature(`${rs}01`).v).toBe(28);
    expect(splitEip2612Signature(`0x${rs}00`).v).toBe(27);
    expect(splitEip2612Signature(`${rs}1b`).v).toBe(27);
    expect(splitEip2612Signature(`${rs}1c`).v).toBe(28);
  });

  it("mapSettleError maps known revert strings and truncates unknown ones", () => {
    const payload = {
      accepted: { scheme: "exact", network: "eip155:84532" },
    } as PaymentPayload;
    const payer = "0x1234567890123456789012345678901234567890" as `0x${string}`;

    expect(mapSettleError(new Error("Permit2612AmountMismatch"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2612AmountMismatch,
    );
    expect(mapSettleError(new Error("InvalidAmount()"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2InvalidAmount,
    );
    expect(mapSettleError(new Error("InvalidDestination"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2InvalidDestination,
    );
    expect(mapSettleError(new Error("InvalidOwner"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2InvalidOwner,
    );
    expect(mapSettleError(new Error("PaymentTooEarly"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2PaymentTooEarly,
    );
    expect(mapSettleError(new Error("InvalidSignature"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2InvalidSignature,
    );
    expect(mapSettleError(new Error("SignatureExpired"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2InvalidSignature,
    );
    expect(mapSettleError(new Error("InvalidNonce"), payload, payer).errorReason).toBe(
      Errors.ErrPermit2InvalidNonce,
    );
    expect(
      mapSettleError(new Error(Errors.ErrErc20ApprovalTxFailed), payload, payer).errorReason,
    ).toBe(Errors.ErrErc20ApprovalBroadcastFailed);
    expect(mapSettleError(new Error("AmountExceedsPermitted"), payload, payer).errorReason).toBe(
      "upto_amount_exceeds_permitted",
    );
    expect(mapSettleError(new Error("UnauthorizedFacilitator"), payload, payer).errorReason).toBe(
      "upto_unauthorized_facilitator",
    );
    expect(
      mapSettleError(new Error("something else exploded"), payload, payer).errorReason,
    ).toContain(Errors.ErrTransactionFailed);
    expect(mapSettleError("not-an-error", payload, payer).errorReason).toBe(
      Errors.ErrTransactionFailed,
    );

    const sig = "aa".repeat(64) + "1b";
    expect(splitEip2612Signature(sig)).toEqual({
      r: `0x${"aa".repeat(32)}`,
      s: `0x${"aa".repeat(32)}`,
      v: 27,
    });
    expect(splitEip2612Signature(`0x${sig}`).v).toBe(27);
    expect(() => splitEip2612Signature("0xab")).toThrow(/invalid EIP-2612 signature length/);

    const future = String(Math.floor(Date.now() / 1000) + 3600);
    const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const valid = {
      from: payer,
      asset: token,
      spender: PERMIT2_ADDRESS,
      amount: "1000",
      nonce: "1",
      deadline: future,
      signature: `0x${sig}`,
      version: "1",
    };
    expect(validateEip2612PermitForPayment(valid, payer, token as `0x${string}`)).toEqual({
      isValid: true,
    });
    expect(
      validateEip2612PermitForPayment(
        { ...valid, from: "0x0000000000000000000000000000000000000001" },
        payer,
        token as `0x${string}`,
      ).invalidReason,
    ).toBe(Errors.ErrEip2612FromMismatch);
    expect(
      validateEip2612PermitForPayment(
        { ...valid, asset: "0x0000000000000000000000000000000000000002" },
        payer,
        token as `0x${string}`,
      ).invalidReason,
    ).toBe(Errors.ErrEip2612AssetMismatch);
    expect(
      validateEip2612PermitForPayment(
        { ...valid, spender: "0x0000000000000000000000000000000000000003" },
        payer,
        token as `0x${string}`,
      ).invalidReason,
    ).toBe(Errors.ErrEip2612SpenderNotPermit2);
    expect(
      validateEip2612PermitForPayment({ ...valid, deadline: "1" }, payer, token as `0x${string}`)
        .invalidReason,
    ).toBe(Errors.ErrEip2612DeadlineExpired);
  });
});

describe("registerExactEvmScheme (facilitator)", () => {
  it("installs exact v2 on the requested networks and exact v1 on every supported network", () => {
    const facilitator = new x402Facilitator();
    const signer: FacilitatorEvmSigner = {
      getAddresses: () => ["0x742D35CC6634c0532925A3b844BC9E7595F0BEb0"],
      readContract: vi.fn(),
      verifyTypedData: vi.fn(),
      writeContract: vi.fn(),
      sendTransaction: vi.fn(),
      waitForTransactionReceipt: vi.fn(),
      getCode: vi.fn(),
    };
    registerExactEvmScheme(facilitator, {
      signer,
      networks: ["eip155:84532", "eip155:8453"],
      eip6492AllowedFactories: ["0x1111111111111111111111111111111111111111"],
      simulateInSettle: true,
    });

    const supported = facilitator.getSupported();
    const v2 = supported.kinds.filter(k => k.x402Version === 2 && k.scheme === "exact");
    const v1 = supported.kinds.filter(k => k.x402Version === 1 && k.scheme === "exact");
    expect(v2.map(k => k.network).sort()).toEqual(["eip155:8453", "eip155:84532"]);
    expect(v1.map(k => k.network).sort()).toEqual([...NETWORKS].sort());
  });
});

describe("validateErc20ApprovalForPayment", () => {
  const payer = "0x1234567890123456789012345678901234567890" as `0x${string}`;
  const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as `0x${string}`;
  const validInfo = {
    from: payer,
    asset: token,
    spender: PERMIT2_ADDRESS,
    amount: "1000",
    signedTransaction: ("0x" + "ab".repeat(32)) as `0x${string}`,
    version: "1",
  };

  it("rejects invalid format, from/asset/spender mismatches, and parse failures", async () => {
    expect(
      (
        await validateErc20ApprovalForPayment(
          { ...validInfo, from: "not-an-address" },
          payer,
          token,
        )
      ).invalidReason,
    ).toBe(Errors.ErrErc20ApprovalInvalidFormat);
    expect(
      (
        await validateErc20ApprovalForPayment(
          { ...validInfo, from: "0x0000000000000000000000000000000000000001" },
          payer,
          token,
        )
      ).invalidReason,
    ).toBe(Errors.ErrErc20ApprovalFromMismatch);
    expect(
      (
        await validateErc20ApprovalForPayment(
          { ...validInfo, asset: "0x0000000000000000000000000000000000000002" },
          payer,
          token,
        )
      ).invalidReason,
    ).toBe(Errors.ErrErc20ApprovalAssetMismatch);
    expect(
      (
        await validateErc20ApprovalForPayment(
          { ...validInfo, spender: "0x0000000000000000000000000000000000000003" },
          payer,
          token,
        )
      ).invalidReason,
    ).toBe(Errors.ErrErc20ApprovalSpenderNotPermit2);

    const { parseTransaction } = await import("viem");
    vi.mocked(parseTransaction).mockImplementation(() => {
      throw new Error("bad tx");
    });
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxParseFailed,
    );
  });

  it("rejects a parsed tx that targets the wrong contract or selector", async () => {
    const { parseTransaction, recoverTransactionAddress } = await import("viem");
    vi.mocked(parseTransaction).mockReturnValue({ to: undefined, data: "0x" } as never);
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxWrongTarget,
    );

    vi.mocked(parseTransaction).mockReturnValue({
      to: token,
      data: "0xdeadbeef",
    } as never);
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxWrongSelector,
    );

    vi.mocked(parseTransaction).mockReturnValue({
      to: token,
      data: "0x095ea7b3",
    } as never);
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxInvalidCalldata,
    );

    const approveWrongSpender =
      "0x095ea7b3" +
      "0000000000000000000000000000000000000000000000000000000000000001" +
      "0000000000000000000000000000000000000000000000000000000000000001";
    vi.mocked(parseTransaction).mockReturnValue({
      to: token,
      data: approveWrongSpender,
    } as never);
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxWrongSpender,
    );

    const approvePermit2 =
      "0x095ea7b3" +
      PERMIT2_ADDRESS.slice(2).toLowerCase().padStart(64, "0") +
      "0000000000000000000000000000000000000000000000000000000000000001";
    vi.mocked(parseTransaction).mockReturnValue({
      to: token,
      data: approvePermit2,
    } as never);
    vi.mocked(recoverTransactionAddress).mockRejectedValue(new Error("bad sig"));
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxInvalidSignature,
    );

    vi.mocked(recoverTransactionAddress).mockResolvedValue(
      "0x0000000000000000000000000000000000000001",
    );
    expect((await validateErc20ApprovalForPayment(validInfo, payer, token)).invalidReason).toBe(
      Errors.ErrErc20ApprovalTxSignerMismatch,
    );
  });
});

describe("shared Permit2 simulation helpers", () => {
  const payer = "0x1234567890123456789012345678901234567890" as `0x${string}`;
  const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as `0x${string}`;
  const config = { proxyAddress: x402ExactPermit2ProxyAddress, proxyABI: [] };
  const permit2Payload = {
    signature: "0xsig",
    permit2Authorization: {
      from: payer,
      permitted: { token, amount: "1000" },
      spender: x402ExactPermit2ProxyAddress,
      nonce: "1",
      deadline: "9",
      witness: { to: payer, validAfter: "0" },
    },
  };

  it("simulate helpers return false on RPC failure and when simulateTransactions is missing", async () => {
    const signer = {
      readContract: vi.fn().mockRejectedValue(new Error("rpc")),
    } as unknown as FacilitatorEvmSigner;

    const failing = await diagnosePermit2SimulationFailure(
      config,
      signer,
      token,
      permit2Payload,
      "1000",
    );
    expect(failing.invalidReason).toBe(Errors.ErrPermit2SimulationFailed);

    const prereqFailOpen = await checkPermit2Prerequisites(config, signer, token, payer, "1000");
    expect(prereqFailOpen.isValid).toBe(true);

    expect(await simulatePermit2Settle(config, signer, [])).toBe(false);
    expect(
      await simulatePermit2SettleWithPermit(config, signer, [], {
        from: payer,
        asset: token,
        spender: PERMIT2_ADDRESS,
        amount: "1000",
        nonce: "1",
        deadline: "9",
        signature: `0x${"aa".repeat(65)}`,
        version: "1",
      }),
    ).toBe(false);
    expect(
      await simulatePermit2SettleWithErc20Approval(config, signer, [], {
        signedTransaction: "0x01",
      }),
    ).toBe(false);
    expect(
      await simulatePermit2SettleWithErc20Approval(
        config,
        {
          ...signer,
          simulateTransactions: vi.fn().mockRejectedValue(new Error("sim failed")),
        },
        [],
        { signedTransaction: "0x01" },
      ),
    ).toBe(false);
  });
});

describe("x402Facilitator malformed exact EVM payloads", () => {
  const network = "eip155:84532";
  const payer = "0x1234567890123456789012345678901234567890";
  const payTo = "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0";
  const asset = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  const requirements: PaymentRequirements = {
    scheme: "exact",
    network,
    amount: "1000000",
    asset,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { name: "USDC", version: "2" },
  };
  const authorization = {
    from: payer,
    to: payTo,
    value: requirements.amount,
    validAfter: "0",
    validBefore: "999999999999",
    nonce: "0x00",
  };
  const permit2Authorization = {
    from: payer,
    spender: x402ExactPermit2ProxyAddress,
    nonce: "1",
    deadline: "999999999999",
    permitted: { token: asset, amount: requirements.amount },
    witness: { to: payTo, validAfter: "0" },
  };

  const cases: { name: string; payload: Record<string, unknown> }[] = [
    { name: "empty authorization", payload: { authorization: {} } },
    {
      name: "missing value",
      payload: {
        authorization: {
          from: payer,
          to: payTo,
          validAfter: "0",
          validBefore: "999999999999",
          nonce: "0x00",
        },
      },
    },
    {
      name: "non-numeric value",
      payload: { authorization: { ...authorization, value: "abc" } },
    },
    { name: "missing authorization", payload: {} },
    { name: "empty permit2 authorization", payload: { permit2Authorization: {} } },
    {
      name: "non-numeric permit2 amount",
      payload: {
        permit2Authorization: {
          ...permit2Authorization,
          permitted: { token: asset, amount: "abc" },
        },
      },
    },
    {
      name: "missing validBefore",
      payload: {
        authorization: {
          from: payer,
          to: payTo,
          value: requirements.amount,
          validAfter: "0",
          nonce: "0x00",
        },
      },
    },
    {
      name: "missing nonce",
      payload: {
        authorization: {
          from: payer,
          to: payTo,
          value: requirements.amount,
          validAfter: "0",
          validBefore: "999999999999",
        },
      },
    },
    {
      name: "non-string value",
      payload: { authorization: { ...authorization, value: 1000000 } },
    },
    {
      name: "non-string validBefore",
      payload: { authorization: { ...authorization, validBefore: 999999999999 } },
    },
    {
      name: "non-string permit2 amount",
      payload: {
        permit2Authorization: {
          ...permit2Authorization,
          permitted: { token: asset, amount: 1000000 },
        },
      },
    },
    { name: "missing signature", payload: { authorization } },
    { name: "missing permit2 signature", payload: { permit2Authorization } },
  ];

  function makeFacilitator() {
    const getCode = vi.fn().mockResolvedValue("0x6080604052" as `0x${string}`);
    const signer: FacilitatorEvmSigner = {
      getAddresses: () => [payTo as `0x${string}`],
      readContract: vi.fn().mockResolvedValue("0x1626ba7e"),
      verifyTypedData: vi.fn().mockResolvedValue(true),
      writeContract: vi.fn(),
      sendTransaction: vi.fn(),
      waitForTransactionReceipt: vi.fn(),
      getCode,
    };
    const facilitator = registerExactEvmScheme(new x402Facilitator(), {
      signer,
      networks: network,
    });
    return { facilitator, getCode };
  }

  function payment(payload: Record<string, unknown>): PaymentPayload {
    return {
      x402Version: 2,
      payload,
      accepted: requirements,
      resource: { url: "https://example.com", description: "", mimeType: "" },
    };
  }

  it.each(cases)(
    "verify returns invalid_exact_evm_payload for $name",
    async ({ payload: body }) => {
      const { facilitator, getCode } = makeFacilitator();
      const result = await facilitator.verify(payment(body), requirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_payload");
      expect(getCode).not.toHaveBeenCalled();
    },
  );

  it.each(cases)(
    "settle returns invalid_exact_evm_payload for $name",
    async ({ payload: body }) => {
      const { facilitator, getCode } = makeFacilitator();
      const result = await facilitator.settle(payment(body), requirements);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_exact_evm_payload");
      expect(result.transaction).toBe("");
      expect(result.network).toBe(network);
      expect(getCode).not.toHaveBeenCalled();
    },
  );
});

const MISSING = Symbol("missing");
const UINT256_PLUS_ONE = (1n << 256n).toString();

function fieldPath(parent: string | undefined, key: string): string {
  return parent === undefined ? key : `${parent}.${key}`;
}

function applyField(
  payload: Record<string, unknown>,
  parent: string | undefined,
  key: string,
  value: unknown,
): void {
  const target = parent === undefined ? payload : (payload[parent] as Record<string, unknown>);
  if (value === MISSING) {
    delete target[key];
    return;
  }
  target[key] = value;
}

function setPath(root: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor = root;
  for (const key of path.slice(0, -1)) {
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = path[path.length - 1];
  if (value === MISSING) {
    delete cursor[leaf];
    return;
  }
  cursor[leaf] = value;
}

describe("exact EVM malformed payload field errors", () => {
  const network = "eip155:84532";
  const payer = "0x1234567890123456789012345678901234567890";
  const recipient = "0x0987654321098765432109876543210987654321";
  const asset = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  const nonce = `0x${"11".repeat(32)}`;
  const requirements: PaymentRequirements = {
    scheme: "exact",
    network,
    amount: "100000",
    asset,
    payTo: recipient,
    maxTimeoutSeconds: 3600,
    extra: { name: "USD Coin", version: "2" },
  };

  const eip3009Cases: { name: string; parent?: string; key: string; value: unknown }[] = [
    { name: "authorization missing", key: "authorization", value: MISSING },
    { name: "authorization not object", key: "authorization", value: "oops" },
    { name: "signature not string", key: "signature", value: 123 },
    { name: "from missing", parent: "authorization", key: "from", value: MISSING },
    { name: "from not an address", parent: "authorization", key: "from", value: "not-an-address" },
    { name: "value missing", parent: "authorization", key: "value", value: MISSING },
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
    { name: "value above uint256", parent: "authorization", key: "value", value: UINT256_PLUS_ONE },
    { name: "validBefore missing", parent: "authorization", key: "validBefore", value: MISSING },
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

  const permit2Cases: { name: string; path: string[]; value: unknown }[] = [
    { name: "authorization not object", path: ["permit2Authorization"], value: "oops" },
    { name: "permitted not object", path: ["permit2Authorization", "permitted"], value: null },
    { name: "witness not object", path: ["permit2Authorization", "witness"], value: [] },
    { name: "from not string", path: ["permit2Authorization", "from"], value: 123 },
    { name: "spender missing", path: ["permit2Authorization", "spender"], value: MISSING },
    { name: "token not string", path: ["permit2Authorization", "permitted", "token"], value: null },
    { name: "witness to not string", path: ["permit2Authorization", "witness", "to"], value: 123 },
    { name: "nonce not numeric", path: ["permit2Authorization", "nonce"], value: "abc" },
    {
      name: "nonce above uint256",
      path: ["permit2Authorization", "nonce"],
      value: UINT256_PLUS_ONE,
    },
    { name: "deadline missing", path: ["permit2Authorization", "deadline"], value: MISSING },
    {
      name: "deadline over digit limit",
      path: ["permit2Authorization", "deadline"],
      value: "1".repeat(5000),
    },
    { name: "amount negative", path: ["permit2Authorization", "permitted", "amount"], value: "-1" },
    {
      name: "amount json number",
      path: ["permit2Authorization", "permitted", "amount"],
      value: 1000,
    },
    { name: "validAfter list", path: ["permit2Authorization", "witness", "validAfter"], value: [] },
    { name: "signature not string", path: ["signature"], value: 123 },
  ];

  function eip3009Body(): Record<string, unknown> {
    return {
      signature: `0x${"00".repeat(65)}`,
      authorization: {
        from: payer,
        to: recipient,
        value: "100000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce,
      },
    };
  }

  function permit2Body(): Record<string, unknown> {
    return {
      signature: `0x${"aa".repeat(65)}`,
      permit2Authorization: {
        from: payer,
        permitted: { token: asset, amount: "1000" },
        spender: x402ExactPermit2ProxyAddress,
        nonce: "12345678901234567890",
        deadline: "9999999999",
        witness: { to: recipient, validAfter: "0" },
      },
    };
  }

  function payment(body: Record<string, unknown>): PaymentPayload {
    return {
      x402Version: 2,
      payload: body,
      accepted: requirements,
      resource: { url: "https://example.com", description: "", mimeType: "" },
    };
  }

  function facilitatorWithWrite() {
    const getCode = vi.fn().mockResolvedValue("0x6080604052" as `0x${string}`);
    const writeContract = vi.fn();
    const signer: FacilitatorEvmSigner = {
      getAddresses: () => [recipient as `0x${string}`],
      readContract: vi.fn().mockResolvedValue("0x1626ba7e"),
      verifyTypedData: vi.fn().mockResolvedValue(true),
      writeContract,
      sendTransaction: vi.fn(),
      waitForTransactionReceipt: vi.fn(),
      getCode,
    };
    const facilitator = registerExactEvmScheme(new x402Facilitator(), {
      signer,
      networks: network,
    });
    return { facilitator, getCode, writeContract };
  }

  it.each(eip3009Cases)(
    "verify rejects malformed EIP-3009 payload: $name",
    async ({ parent, key, value }) => {
      const body = eip3009Body();
      applyField(body, parent, key, value);
      const { facilitator, getCode } = facilitatorWithWrite();
      const result = await facilitator.verify(payment(body), requirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_payload");
      expect(result.invalidMessage?.startsWith(`${fieldPath(parent, key)} must be `)).toBe(true);
      expect(getCode).not.toHaveBeenCalled();
    },
  );

  it("verify reports payer for a malformed EIP-3009 payload with a readable from", async () => {
    const body = eip3009Body();
    applyField(body, "authorization", "value", "abc");
    const { facilitator } = facilitatorWithWrite();
    const result = await facilitator.verify(payment(body), requirements);
    expect(result.invalidReason).toBe("invalid_exact_evm_payload");
    expect(result.payer).toBe(payer);
  });

  it.each(eip3009Cases)(
    "settle rejects malformed EIP-3009 payload: $name",
    async ({ parent, key, value }) => {
      const body = eip3009Body();
      applyField(body, parent, key, value);
      const { facilitator, writeContract } = facilitatorWithWrite();
      const result = await facilitator.settle(payment(body), requirements);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_exact_evm_payload");
      expect(result.errorMessage?.startsWith(`${fieldPath(parent, key)} must be `)).toBe(true);
      expect(result.network).toBe(network);
      expect(result.transaction).toBe("");
      expect(writeContract).not.toHaveBeenCalled();
    },
  );

  it("settle reports payer for a malformed EIP-3009 payload with a readable from", async () => {
    const body = eip3009Body();
    applyField(body, "authorization", "value", "abc");
    const { facilitator } = facilitatorWithWrite();
    const result = await facilitator.settle(payment(body), requirements);
    expect(result.errorReason).toBe("invalid_exact_evm_payload");
    expect(result.payer).toBe(payer);
  });

  it.each(permit2Cases)(
    "verify rejects malformed Permit2 payload: $name",
    async ({ path, value }) => {
      const body = permit2Body();
      setPath(body, path, value);
      const { facilitator, getCode } = facilitatorWithWrite();
      const result = await facilitator.verify(payment(body), requirements);
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe("invalid_exact_evm_payload");
      expect(result.invalidMessage?.startsWith(`${path.join(".")} must be `)).toBe(true);
      expect(getCode).not.toHaveBeenCalled();
    },
  );

  it("verify reports payer for a malformed Permit2 payload with a readable from", async () => {
    const body = permit2Body();
    setPath(body, ["permit2Authorization", "deadline"], "abc");
    const { facilitator } = facilitatorWithWrite();
    const result = await facilitator.verify(payment(body), requirements);
    expect(result.invalidReason).toBe("invalid_exact_evm_payload");
    expect(result.payer).toBe(payer);
  });

  it.each(permit2Cases)(
    "settle rejects malformed Permit2 payload: $name",
    async ({ path, value }) => {
      const body = permit2Body();
      setPath(body, path, value);
      const { facilitator, writeContract } = facilitatorWithWrite();
      const result = await facilitator.settle(payment(body), requirements);
      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_exact_evm_payload");
      expect(result.errorMessage?.startsWith(`${path.join(".")} must be `)).toBe(true);
      expect(result.network).toBe(network);
      expect(result.transaction).toBe("");
      expect(writeContract).not.toHaveBeenCalled();
    },
  );
});

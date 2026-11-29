import { describe, it, expect, beforeEach, vi } from "vitest";
import { UptoEvmScheme } from "../../../src/upto/client/scheme";
import {
  createPermit2ApprovalTx,
  getPermit2AllowanceReadParams,
} from "../../../src/upto/client/permit2";
import { createUptoPermit2Payload } from "../../../src/upto/client/permit2";
import type { ClientEvmSigner } from "../../../src/signer";
import { _resetSponsoringWarnings } from "../../../src/shared/extensions/gasSponsoring";
import { PaymentRequirementsV2 } from "@x402/core/types";
import { PERMIT2_ADDRESS, x402UptoPermit2ProxyAddress } from "../../../src/constants";
import { isUptoPermit2Payload } from "../../../src/types";

const FACILITATOR_ADDRESS = "0xFAC11174700123456789012345678901234aBCDe" as `0x${string}`;

describe("UptoEvmScheme (Client)", () => {
  let client: UptoEvmScheme;
  let mockSigner: ClientEvmSigner;

  beforeEach(() => {
    mockSigner = {
      address: "0x1234567890123456789012345678901234567890",
      signTypedData: vi.fn().mockResolvedValue("0xmocksignature123456789"),
      readContract: vi.fn().mockResolvedValue(BigInt(0)),
    };
    client = new UptoEvmScheme(mockSigner);
  });

  function makeRequirements(overrides?: Partial<PaymentRequirementsV2>): PaymentRequirementsV2 {
    return {
      scheme: "upto",
      network: "eip155:8453",
      amount: "1000000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: "permit2", facilitatorAddress: FACILITATOR_ADDRESS },
      ...overrides,
    };
  }

  describe("Construction", () => {
    it("should create instance with signer", () => {
      expect(client).toBeDefined();
      expect(client.scheme).toBe("upto");
    });
  });

  describe("createPaymentPayload", () => {
    it("should create Permit2 payload with correct structure", async () => {
      const result = await client.createPaymentPayload(2, makeRequirements());
      const payload = result.payload;

      expect(result.x402Version).toBe(2);
      expect(payload.signature).toBeDefined();
      expect(payload.permit2Authorization).toBeDefined();
      expect(isUptoPermit2Payload(payload)).toBe(true);
    });

    it("should set spender to x402UptoPermit2ProxyAddress", async () => {
      const result = await client.createPaymentPayload(2, makeRequirements());

      expect(result.payload.permit2Authorization.spender).toBe(x402UptoPermit2ProxyAddress);
    });

    it("should set witness.to to payTo address", async () => {
      const payToAddress = "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0";
      const result = await client.createPaymentPayload(2, makeRequirements());

      expect(result.payload.permit2Authorization.witness.to.toLowerCase()).toBe(
        payToAddress.toLowerCase(),
      );
    });

    it("should set witness.facilitator to facilitatorAddress from extra", async () => {
      const result = await client.createPaymentPayload(2, makeRequirements());

      expect(result.payload.permit2Authorization.witness.facilitator.toLowerCase()).toBe(
        FACILITATOR_ADDRESS.toLowerCase(),
      );
    });

    it("warns once, and skips the sponsored permit, when the signer cannot read the chain (#3458)", async () => {
      // The shared helper is what this surface calls; the warning must reach it too.
      _resetSponsoringWarnings();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const bareSigner: ClientEvmSigner = {
          address: "0x1234567890123456789012345678901234567890",
          signTypedData: vi.fn().mockResolvedValue("0xmocksignature123456789"),
        };
        const scheme = new UptoEvmScheme(bareSigner);
        const result = await scheme.createPaymentPayload(2, makeRequirements(), {
          extensions: {
            eip2612GasSponsoring: { info: { description: "test", version: "1" }, schema: {} },
          },
        });
        expect(result.extensions).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatch(/cannot read the chain/);
      } finally {
        warn.mockRestore();
      }
    });

    it("attaches an ERC-20 approval extension when Permit2 allowance is missing", async () => {
      const mockSignedTx = "0x02f8ab" as `0x${string}`;
      const signer: ClientEvmSigner = {
        address: "0x1234567890123456789012345678901234567890",
        signTypedData: vi.fn().mockResolvedValue("0xmocksignature123456789"),
        readContract: vi.fn().mockResolvedValue(BigInt(0)),
        signTransaction: vi.fn().mockResolvedValue(mockSignedTx),
        getTransactionCount: vi.fn().mockResolvedValue(0),
        estimateFeesPerGas: vi
          .fn()
          .mockResolvedValue({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
      };
      const scheme = new UptoEvmScheme(signer);
      const result = await scheme.createPaymentPayload(2, makeRequirements(), {
        extensions: {
          erc20ApprovalGasSponsoring: { info: { description: "test", version: "1" }, schema: {} },
        },
      });

      expect(result.extensions?.erc20ApprovalGasSponsoring).toBeDefined();
      const info = (
        result.extensions!.erc20ApprovalGasSponsoring as { info: { signedTransaction: string } }
      ).info;
      expect(info.signedTransaction).toBe(mockSignedTx);
    });

    it("should throw if facilitatorAddress is missing from extra", async () => {
      const requirements = makeRequirements({
        extra: { assetTransferMethod: "permit2" },
      });

      await expect(client.createPaymentPayload(2, requirements)).rejects.toThrow(
        "upto scheme requires facilitatorAddress",
      );
    });

    it("should use requirements.amount as permitted amount", async () => {
      const requirements = makeRequirements({ amount: "2500000" });

      const result = await client.createPaymentPayload(2, requirements);

      expect(result.payload.permit2Authorization.permitted.amount).toBe("2500000");
    });

    it("should use signer's address as from", async () => {
      const result = await client.createPaymentPayload(2, makeRequirements());

      expect(result.payload.permit2Authorization.from).toBe(mockSigner.address);
    });

    it("should use Permit2 EIP-712 domain for signing", async () => {
      await client.createPaymentPayload(2, makeRequirements());

      const callArgs = (mockSigner.signTypedData as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.domain.name).toBe("Permit2");
      expect(callArgs.domain.verifyingContract).toBe(PERMIT2_ADDRESS);
      expect(callArgs.primaryType).toBe("PermitWitnessTransferFrom");
    });

    it("should use uptoPermit2WitnessTypes with facilitator in Witness", async () => {
      await client.createPaymentPayload(2, makeRequirements());

      const callArgs = (mockSigner.signTypedData as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const witnessType = callArgs.types.Witness;
      expect(witnessType).toEqual([
        { name: "to", type: "address" },
        { name: "facilitator", type: "address" },
        { name: "validAfter", type: "uint256" },
      ]);
    });

    it("should set deadline in the future based on maxTimeoutSeconds", async () => {
      const fakeNow = 1700000000000;
      vi.useFakeTimers();
      vi.setSystemTime(fakeNow);

      try {
        const requirements = makeRequirements({ maxTimeoutSeconds: 600 });
        const result = await client.createPaymentPayload(2, requirements);
        const deadline = parseInt(result.payload.permit2Authorization.deadline);
        const expectedDeadline = Math.floor(fakeNow / 1000) + 600;

        expect(deadline).toBe(expectedDeadline);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should set validAfter to 0", async () => {
      const fakeNow = 1700000000000;
      vi.useFakeTimers();
      vi.setSystemTime(fakeNow);

      try {
        const result = await client.createPaymentPayload(2, makeRequirements());
        expect(result.payload.permit2Authorization.witness.validAfter).toBe("0");
      } finally {
        vi.useRealTimers();
      }
    });

    it("should generate unique nonces across calls", async () => {
      const requirements = makeRequirements();

      const result1 = await client.createPaymentPayload(2, requirements);
      const result2 = await client.createPaymentPayload(2, requirements);

      expect(result1.payload.permit2Authorization.nonce).not.toBe(
        result2.payload.permit2Authorization.nonce,
      );
    });

    it("should handle different networks", async () => {
      const ethereumRequirements = makeRequirements({
        network: "eip155:1",
        asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      });

      const result = await client.createPaymentPayload(2, ethereumRequirements);

      expect(result.x402Version).toBe(2);
      expect(result.payload.permit2Authorization).toBeDefined();
    });

    it("should call signTypedData on signer", async () => {
      const result = await client.createPaymentPayload(2, makeRequirements());

      expect(mockSigner.signTypedData).toHaveBeenCalled();
      expect(result.payload.signature).toBeDefined();
    });
  });
});

describe("Permit2 Approval Helpers", () => {
  describe("createPermit2ApprovalTx", () => {
    it("should create approval transaction data", () => {
      const tokenAddress = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as `0x${string}`;
      const tx = createPermit2ApprovalTx(tokenAddress);

      expect(tx.to.toLowerCase()).toBe(tokenAddress.toLowerCase());
      expect(tx.data).toBeDefined();
      expect(tx.data).toMatch(/^0x/);
    });

    it("should encode approve function call", () => {
      const tokenAddress = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as `0x${string}`;
      const tx = createPermit2ApprovalTx(tokenAddress);

      // approve(address,uint256) selector is 0x095ea7b3
      expect(tx.data.startsWith("0x095ea7b3")).toBe(true);
    });
  });

  describe("getPermit2AllowanceReadParams", () => {
    it("should return correct read parameters", () => {
      const params = getPermit2AllowanceReadParams({
        tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        ownerAddress: "0x1234567890123456789012345678901234567890",
      });

      expect(params.address.toLowerCase()).toBe(
        "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913".toLowerCase(),
      );
      expect(params.functionName).toBe("allowance");
      expect(params.args[0].toLowerCase()).toBe(
        "0x1234567890123456789012345678901234567890".toLowerCase(),
      );
      expect(params.args[1]).toBe(PERMIT2_ADDRESS);
    });

    it("should include allowance ABI", () => {
      const params = getPermit2AllowanceReadParams({
        tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        ownerAddress: "0x1234567890123456789012345678901234567890",
      });

      expect(params.abi).toBeDefined();
      expect(params.abi[0].name).toBe("allowance");
    });
  });
});

describe("createUptoPermit2Payload (direct)", () => {
  let mockSigner: ClientEvmSigner;

  beforeEach(() => {
    mockSigner = {
      address: "0x1234567890123456789012345678901234567890",
      signTypedData: vi.fn().mockResolvedValue("0xmocksignature123456789"),
      readContract: vi.fn().mockResolvedValue(BigInt(0)),
    };
  });

  it("should throw when facilitatorAddress is missing from extra", async () => {
    const requirements: PaymentRequirementsV2 = {
      scheme: "upto",
      network: "eip155:8453",
      amount: "1000000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: "permit2" },
    };

    await expect(createUptoPermit2Payload(mockSigner, 2, requirements)).rejects.toThrow(
      "upto scheme requires facilitatorAddress",
    );
  });

  it("should throw when extra is undefined", async () => {
    const requirements: PaymentRequirementsV2 = {
      scheme: "upto",
      network: "eip155:8453",
      amount: "1000000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
      maxTimeoutSeconds: 300,
    };

    await expect(createUptoPermit2Payload(mockSigner, 2, requirements)).rejects.toThrow(
      "upto scheme requires facilitatorAddress",
    );
  });

  it("should succeed when facilitatorAddress is provided", async () => {
    const requirements: PaymentRequirementsV2 = {
      scheme: "upto",
      network: "eip155:8453",
      amount: "1000000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
      maxTimeoutSeconds: 300,
      extra: {
        assetTransferMethod: "permit2",
        facilitatorAddress: "0xFAC11174700123456789012345678901234aBCDe",
      },
    };

    const result = await createUptoPermit2Payload(mockSigner, 2, requirements);

    expect(result.x402Version).toBe(2);
    expect(result.payload.signature).toBeDefined();
    expect(result.payload.permit2Authorization.witness.facilitator.toLowerCase()).toBe(
      "0xFAC11174700123456789012345678901234aBCDe".toLowerCase(),
    );
  });
});

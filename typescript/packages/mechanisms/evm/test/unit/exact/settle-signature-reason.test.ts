import { describe, it, expect, beforeEach, vi } from "vitest";
import { ExactEvmScheme } from "../../../src/exact/facilitator/scheme";
import { ExactEvmScheme as ClientExactEvmScheme } from "../../../src/exact/client/scheme";
import type { ClientEvmSigner, FacilitatorEvmSigner } from "../../../src/signer";
import { FacilitatorContext, PaymentRequirements, PaymentPayload } from "@x402/core/types";
import * as Errors from "../../../src/exact/facilitator/errors";

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "1000000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0",
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" },
};

const invalidSignatureRevert = new Error(
  'The contract function "transferWithAuthorization" reverted with the following reason:\nFiatTokenV2: invalid signature',
);

interface SettleOutcome {
  reason: string | undefined;
  message: string | undefined;
  /** How many times transferWithAuthorization was simulated with eth_call. */
  simulations: number;
}

describe("settle: EIP-3009 broadcast failure reason", () => {
  let client: ClientExactEvmScheme;

  beforeEach(() => {
    const clientSigner: ClientEvmSigner = {
      address: "0x1234567890123456789012345678901234567890",
      signTypedData: vi.fn().mockResolvedValue("0xmocksignature"),
      readContract: vi.fn().mockResolvedValue(BigInt(0)),
    };
    client = new ClientExactEvmScheme(clientSigner);
  });

  /**
   * Runs settle for a deployed ERC-1271 payer whose signature check passes, so settle reaches
   * the broadcast.
   *
   * @param broadcastError - what writeContract throws
   * @param simulationError - what the simulated transferWithAuthorization throws, if anything
   * @param context - facilitator context passed to settle
   * @returns the reason and message settle reports and how many simulations ran
   */
  async function settleOutcomeFor(
    broadcastError: Error,
    simulationError?: Error,
    context?: FacilitatorContext,
  ): Promise<SettleOutcome> {
    let simulations = 0;
    const signer: FacilitatorEvmSigner = {
      getAddresses: vi.fn().mockReturnValue(["0x742D35CC6634c0532925A3b844BC9E7595F0BEb0"]),
      readContract: vi.fn().mockImplementation(async (args: { functionName?: string }) => {
        if (args.functionName === "isValidSignature") return "0x1626ba7e";
        if (args.functionName === "transferWithAuthorization") {
          simulations++;
          if (simulationError) throw simulationError;
        }
        return undefined;
      }),
      verifyTypedData: vi.fn().mockResolvedValue(true),
      writeContract: vi.fn().mockRejectedValue(broadcastError),
      sendTransaction: vi.fn().mockResolvedValue("0xtxhash"),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
      getCode: vi.fn().mockResolvedValue("0x6080604052"),
    };
    const facilitator = new ExactEvmScheme(signer);

    const paymentPayload = await client.createPaymentPayload(2, requirements);
    const fullPayload: PaymentPayload = {
      ...paymentPayload,
      accepted: requirements,
      resource: { url: "test", description: "", mimeType: "" },
    };

    const response = await facilitator.settle(fullPayload, requirements, context);
    expect(response.success).toBe(false);
    return { reason: response.errorReason, message: response.errorMessage, simulations };
  }

  // A smart-wallet check that runs out of gas during the broadcast's gas estimate surfaces as the
  // token's invalid-signature revert. The payer's signature is not at fault when the same
  // transfer still simulates, so settle must not tell the client to re-sign.
  it("reports a transaction failure when the transfer still simulates", async () => {
    const { reason, message, simulations } = await settleOutcomeFor(invalidSignatureRevert);

    expect(simulations).toBe(1);
    expect(reason).toBe(Errors.ErrTransactionFailed);
    expect(message).toBe(invalidSignatureRevert.message);
  });

  it("keeps the invalid signature reason when the simulation also rejects it", async () => {
    const { reason, simulations } = await settleOutcomeFor(
      invalidSignatureRevert,
      invalidSignatureRevert,
    );

    expect(simulations).toBe(1);
    expect(reason).toBe(Errors.ErrInvalidSignature);
  });

  // A transport failure during the check says nothing about the signature either.
  it("keeps the invalid signature reason when the simulation cannot reach the node", async () => {
    const { reason } = await settleOutcomeFor(
      invalidSignatureRevert,
      new Error("dial tcp 10.0.0.1:8545: connect: connection refused"),
    );

    expect(reason).toBe(Errors.ErrInvalidSignature);
  });

  it("does not simulate after a failure that is not about the signature", async () => {
    const { reason, simulations } = await settleOutcomeFor(
      new Error("execution reverted: FiatTokenV2: authorization is used or canceled"),
    );

    expect(simulations).toBe(0);
    expect(reason).toBe(Errors.ErrEip3009NonceAlreadyUsed);
  });

  it("does not simulate after a failure before the transfer is sent", async () => {
    const { reason, message, simulations } = await settleOutcomeFor(
      new Error("writeContract should not run"),
      undefined,
      {
        getExtension: () => ({
          key: "builder-code",
          buildDataSuffix: () => {
            throw invalidSignatureRevert;
          },
        }),
      },
    );

    expect(simulations).toBe(0);
    expect(reason).toBe(Errors.ErrInvalidSignature);
    expect(message).toBe(invalidSignatureRevert.message);
  });
});

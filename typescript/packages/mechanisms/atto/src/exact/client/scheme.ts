import type {
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
import { decodeAttoAddress, decodeSendBlock, isAttoNetwork, readHex, toHex } from "../../block";
import { ATTO_NETWORKS, MAX_FUTURE_MS } from "../../constants";
import { validateRequirements } from "../../requirements";
import type { ClientAttoSigner } from "../../types";
import { verifyWork } from "../../work";

/** Builds and signs an exact native Atto SEND. */
export class ExactAttoScheme implements SchemeNetworkClient {
  readonly scheme = "exact";

  /**
   * Creates the client scheme.
   *
   * @param signer - Payer's signing and node access.
   */
  constructor(private readonly signer: ClientAttoSigner) {}

  /**
   * Creates payment from the latest confirmed sender frontier.
   *
   * @param x402Version - Requested x402 version.
   * @param requirements - Selected Atto terms.
   * @param context - Optional client context (spend controls are enforced by x402Client).
   * @returns Address-based transaction payload.
   */
  async createPaymentPayload(
    x402Version: number,
    requirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    void context;
    if (x402Version !== 2) throw new Error("Atto exact requires x402 v2");
    const { network, payTo, maxTimeoutSeconds } = requirements;
    if (requirements.scheme !== this.scheme || !isAttoNetwork(network)) {
      throw new Error("Expected exact payment requirements for a supported Atto network");
    }

    const amount = validateRequirements(requirements);

    const address = this.signer.address;
    if (address === payTo) throw new Error("Atto sender and recipient must differ");
    const publicKey = toHex(decodeAttoAddress(address));
    const account = await this.signer.nodeClient.getAccount(network, publicKey);
    if (!account) throw new Error("Atto payer account is unopened");
    if (account.balance < amount) throw new Error("Insufficient Atto balance");
    if (account.version > 0) throw new Error("Unsupported Atto account version");

    const now = BigInt(Date.now());
    const timestamp =
      now > account.lastTransactionTimestamp ? now : account.lastTransactionTimestamp + 1n;
    if (timestamp > now + MAX_FUTURE_MS) throw new Error("Atto sender timestamp is too far ahead");
    const { block, blockHash } = decodeSendBlock(
      {
        type: "SEND",
        network: ATTO_NETWORKS[network].native,
        version: 0,
        algorithm: "V1",
        address,
        height: (account.height + 1n).toString(),
        balance: (account.balance - amount).toString(),
        timestamp: timestamp.toString(),
        previous: account.lastTransactionHash,
        receiverAddress: payTo,
        amount: amount.toString(),
      },
      network,
    );

    const workRequest = { network, timestamp, previous: block.previous };
    const generated = await this.signer.generateWork(workRequest);
    const work = readHex(generated, 8);
    if (!verifyWork(workRequest, work)) throw new Error("Invalid Atto work from signer");
    const signature = toHex(readHex(await this.signer.signBlockHash(blockHash), 64));
    if (BigInt(Date.now()) > timestamp + 1000n * BigInt(maxTimeoutSeconds)) {
      throw new Error("Atto payment expired during creation");
    }
    return { x402Version, payload: { transaction: { block, signature, work: toHex(work) } } };
  }
}

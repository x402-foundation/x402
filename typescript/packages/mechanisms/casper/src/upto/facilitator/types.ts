import type { PublicKey } from "casper-js-sdk";
import type { NetworkConfig } from "../../constants";
import type { UptoCasperPayload, UptoContracts } from "../../types";

/** Fully verified upto payment, ready to settle. */
export type Verified = {
  payload: UptoCasperPayload;
  payer: string;
  network: string;
  networkConfig: NetworkConfig;
  contracts: UptoContracts;
  transferAmount: bigint;
  permittedAmount: bigint;
  nonce: bigint;
  deadline: bigint;
  validAfter: bigint;
  /** 33-byte tagged addresses. */
  from: Uint8Array;
  token: Uint8Array;
  to: Uint8Array;
  facilitator: Uint8Array;
  /** 65-byte tagged signature. */
  signature: Uint8Array;
  publicKey: PublicKey;
};

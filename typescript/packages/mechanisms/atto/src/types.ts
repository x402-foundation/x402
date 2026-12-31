import type { ATTO_NETWORKS } from "./constants";

export type AttoNetwork = keyof typeof ATTO_NETWORKS;
export type AttoNativeNetwork = (typeof ATTO_NETWORKS)[AttoNetwork]["native"];

export interface AttoSendBlock {
  type: "SEND";
  network: AttoNativeNetwork;
  version: 0;
  algorithm: "V1";
  address: string;
  height: string;
  balance: string;
  timestamp: string;
  previous: string;
  receiverAddress: string;
  amount: string;
  publicKey?: string;
  receiverAlgorithm?: "V1";
  receiverPublicKey?: string;
}

export interface AttoTransaction {
  block: AttoSendBlock;
  signature: string;
  work: string;
}

export interface AttoAccount {
  height: bigint;
  balance: bigint;
  version: number;
  lastTransactionHash: string;
  lastTransactionTimestamp: bigint;
}

/** Access to a trusted node for the selected network. Reads return null only for canonical absence. */
export interface AttoNodeClient {
  getAccount(network: AttoNetwork, publicKey: string): Promise<AttoAccount | null>;
  getTransaction(network: AttoNetwork, hash: string): Promise<AttoTransaction | null>;
  /** Relays the transaction and returns a confirmed transaction, or null if unconfirmed. */
  submitTransaction(
    network: AttoNetwork,
    transaction: AttoTransaction,
  ): Promise<AttoTransaction | null>;
}

export interface AttoWorkRequest {
  network: AttoNetwork;
  timestamp: bigint;
  previous: string;
}

export type AttoWorkGenerator = (request: AttoWorkRequest) => Promise<string>;

export interface ClientAttoSigner {
  address: string;
  nodeClient: Pick<AttoNodeClient, "getAccount">;
  generateWork: AttoWorkGenerator;
  signBlockHash(hash: Uint8Array): Promise<string>;
}

import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { encodeAttoAddress, isRecord, readHex, toHex } from "./block";
import { ATTO_NETWORKS } from "./constants";
import { createAttoNodeClient, rawInteger, type AttoNodeOptions } from "./node";
import type { AttoNodeClient, AttoWorkGenerator, ClientAttoSigner } from "./types";
import { generateAttoWork } from "./work";

const ED25519_PKCS8_PREFIX = Buffer.from("302E020100300506032B657004220420", "hex");

export type ClientAttoSignerOptions = {
  /** Raw 32-byte Ed25519 private seed as bytes or unprefixed hexadecimal. */
  privateKey: string | Uint8Array;
  generateWork?: AttoWorkGenerator;
  /** Base URL of an Atto worker with a POST /works endpoint. */
  workerUrl?: string;
} & (
  | (AttoNodeOptions & { nodeClient?: never })
  | {
      nodeClient: Pick<AttoNodeClient, "getAccount">;
      nodeUrl?: never;
      nodeUrls?: never;
      timeoutMs?: never;
    }
);

/**
 * Instantiates a local Ed25519 signer with configurable node and worker access.
 *
 * @param options - Signing seed, node, and optional work source.
 * @returns Signer for the Atto client scheme.
 */
export function toClientAttoSigner(options: ClientAttoSignerOptions): ClientAttoSigner {
  const seed =
    typeof options.privateKey === "string" ? readHex(options.privateKey, 32) : options.privateKey;
  if (seed.length !== 32) throw new Error("An Atto Ed25519 seed must have 32 bytes");
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const workerUrl = options.workerUrl?.trim().replace(/\/+$/, "");
  if (options.workerUrl !== undefined && !workerUrl) {
    throw new Error("Atto workerUrl must not be empty");
  }
  const remoteWork: AttoWorkGenerator = async ({ network, timestamp, previous }) => {
    const response = await fetch(`${workerUrl}/works`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        network: ATTO_NETWORKS[network].native,
        timestamp: rawInteger(timestamp.toString()),
        target: previous,
      }),
      signal: AbortSignal.timeout(300_000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Atto worker returned HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload) || typeof payload.work !== "string") {
      throw new Error("Atto worker response is missing work");
    }
    return payload.work;
  };

  const localOnlyWork: AttoWorkGenerator = async request => {
    if (request.network !== "atto:local") {
      throw new Error(`Atto ${request.network} requires workerUrl or a custom generateWork`);
    }
    return generateAttoWork(request);
  };

  return {
    address: encodeAttoAddress(publicKey),
    nodeClient:
      options.nodeClient !== undefined ? options.nodeClient : createAttoNodeClient(options),
    signBlockHash: async hash => toHex(sign(null, hash, privateKey)),
    generateWork: options.generateWork ?? (workerUrl !== undefined ? remoteWork : localOnlyWork),
  };
}

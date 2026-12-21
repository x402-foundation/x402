import { beforeEach, describe, expect, it, vi } from "vitest";

const { RpcClient, rpcClient, contractHash, tokenPackage, tokenContract } = vi.hoisted(() => {
  const rpcClient = {
    queryLatestGlobalState: vi.fn(),
    getDictionaryItemByIdentifier: vi.fn(),
  };
  const contractHash = "b".repeat(64);
  return {
    RpcClient: vi.fn(function () {
      return rpcClient;
    }),
    rpcClient,
    contractHash,
    tokenPackage: {
      storedValue: {
        contractPackage: {
          disabledVersions: [],
          versions: [
            {
              contractVersion: 1,
              protocolVersionMajor: 1,
              contractHash: { hash: { toHex: () => contractHash } },
            },
          ],
        },
      },
    },
    tokenContract: {
      storedValue: {
        contract: {
          entryPoints: [{ name: "transfer_with_authorization" }],
          namedKeys: [{ name: "balances" }, { name: "used_nonces" }],
        },
      },
    },
  };
});

vi.mock("casper-js-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("casper-js-sdk")>();
  return { ...actual, RpcClient };
});

import { byteHash, KeyAlgorithm, PrivateKey, type Transaction } from "casper-js-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { ExactCasperScheme as ClientExactCasperScheme } from "../../src/exact/client/scheme";
import { ErrAuthorizationUsed, ExactCasperScheme } from "../../src/exact/facilitator/scheme";
import { toClientCasperSigner } from "../../src/signer";
import type { ExactCasperPayload, FacilitatorCasperSigner } from "../../src/types";

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "casper:casper-test",
  asset: "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788",
  amount: "1000000",
  payTo: "00aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788",
  maxTimeoutSeconds: 300,
  extra: { name: "TestToken", version: "1" },
};

const hexToBytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));

/**
 * CEP-3009 used-nonce dictionary key: hex(blake2b256(Key::to_bytes() || Bytes::to_bytes())),
 * where `Bytes` is a little-endian u32 length followed by the nonce.
 *
 * @param from - Serialized payer Key, hex.
 * @param nonce - 32-byte nonce, hex.
 * @returns The dictionary item key.
 */
function cep3009UsedNonceKey(from: string, nonce: string): string {
  const nonceBytes = hexToBytes(nonce);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(nonceBytes.length);
  return Buffer.from(byteHash(Buffer.concat([hexToBytes(from), length, nonceBytes]))).toString(
    "hex",
  );
}

/**
 * Answers dictionary reads the way a Casper node does for a CEP-3009 token (responses
 * captured from casper-test): an unknown named key is -32018 `dictionary URef not found`,
 * an unknown item key in a known dictionary is -32003 `value was not found in the global state`.
 *
 * @param dictionaries - The token contract's dictionaries by named key.
 * @returns A getDictionaryItemByIdentifier implementation.
 */
function casperNode(dictionaries: Record<string, Record<string, unknown>>) {
  return async (_state: unknown, identifier: { contractNamedKey: Record<string, string> }) => {
    const { dictionaryName, dictionaryItemKey } = identifier.contractNamedKey;
    const dictionary = dictionaries[dictionaryName];
    if (!dictionary) {
      throw {
        sourceErr: {
          code: -32018,
          data: "request for dictionary item has failed: dictionary URef not found",
        },
      };
    }
    if (!(dictionaryItemKey in dictionary)) {
      throw { sourceErr: { code: -32003, data: "value was not found in the global state" } };
    }
    return dictionary[dictionaryItemKey];
  };
}

const value = (clValue: unknown) => ({ storedValue: { clValue } });

describe("ExactCasperScheme facilitator: CEP-3009 used_nonces", () => {
  let payload: ExactCasperPayload;

  beforeEach(async () => {
    rpcClient.queryLatestGlobalState.mockReset();
    rpcClient.getDictionaryItemByIdentifier.mockReset();
    rpcClient.queryLatestGlobalState.mockImplementation(async (key: string) =>
      key === `hash-${contractHash}` ? tokenContract : tokenPackage,
    );
    const client = new ClientExactCasperScheme(
      toClientCasperSigner(PrivateKey.generate(KeyAlgorithm.ED25519)),
    );
    payload = (await client.createPaymentPayload(2, requirements)).payload as ExactCasperPayload;
  });

  it("rejects an authorization whose nonce the token contract has already consumed", async () => {
    const { from, nonce } = payload.authorization;
    rpcClient.getDictionaryItemByIdentifier.mockImplementation(
      casperNode({
        balances: {
          [Buffer.from(hexToBytes(from)).toString("base64")]: value({
            ui256: { toString: () => "5000000" },
          }),
        },
        used_nonces: {
          [cep3009UsedNonceKey(from, nonce)]: value({ bool: { getValue: () => true } }),
        },
      }),
    );
    const signer: FacilitatorCasperSigner = {
      getNetworkConfig: async () => ({ chainName: "casper-test", rpcUrl: "http://localhost/rpc" }),
      getSpeculativeRpcUrl: () => undefined,
      getAddresses: () => [],
      getPublicKeyHex: () => "",
      signTransaction: vi.fn(async (_transaction: Transaction) => {}),
      putTransaction: vi.fn(async () => "a".repeat(64)),
      waitForTransaction: vi.fn(async () => {}),
    };
    const paymentPayload: PaymentPayload = {
      x402Version: 2,
      accepted: requirements,
      payload: payload as unknown as Record<string, unknown>,
    };

    const result = await new ExactCasperScheme(signer).verify(paymentPayload, requirements);

    expect(result).toMatchObject({ isValid: false, invalidReason: ErrAuthorizationUsed });
  });
});

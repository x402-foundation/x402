import { beforeEach, describe, expect, it, vi } from "vitest";

const { RpcClient, rpcClient, tokenPackage, tokenContract, dictionaryU256, dictionaryBool } =
  vi.hoisted(() => {
    const asset = "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788";
    const contractHash = "b".repeat(64);
    const rpcClient = {
      queryLatestGlobalState: vi.fn(async (key: string) =>
        key === `hash-${asset}`
          ? {
              storedValue: {
                contractPackage: {
                  disabledVersions: [],
                  versions: [
                    {
                      contractVersion: 1,
                      protocolVersionMajor: 1,
                      contractHash: {
                        hash: {
                          toHex: () => contractHash,
                        },
                      },
                    },
                  ],
                },
              },
            }
          : {
              storedValue: {
                contract: {
                  entryPoints: [{ name: "transfer_with_authorization" }],
                  namedKeys: [{ name: "balances" }, { name: "used_nonces" }],
                },
              },
            },
      ),
      getDictionaryItemByIdentifier: vi.fn(
        async (
          _stateRootHash: string | null,
          identifier: { contractNamedKey?: { dictionaryName?: string } },
        ) => {
          const dictionaryName = identifier.contractNamedKey?.dictionaryName;
          return dictionaryName === "balances"
            ? {
                storedValue: {
                  clValue: {
                    ui256: { toString: () => "1000000" },
                  },
                },
              }
            : {
                storedValue: {
                  clValue: {
                    bool: { getValue: () => false },
                  },
                },
              };
        },
      ),
    };
    return {
      RpcClient: vi.fn(function () {
        return rpcClient;
      }),
      rpcClient,
      tokenPackage: {
        storedValue: {
          contractPackage: {
            disabledVersions: [],
            versions: [
              {
                contractVersion: 1,
                protocolVersionMajor: 1,
                contractHash: {
                  hash: {
                    toHex: () => contractHash,
                  },
                },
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
      dictionaryU256: (value: string) => ({
        storedValue: {
          clValue: {
            ui256: { toString: () => value },
          },
        },
      }),
      dictionaryBool: (value: boolean) => ({
        storedValue: {
          clValue: {
            bool: { getValue: () => value },
          },
        },
      }),
    };
  });

vi.mock("casper-js-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("casper-js-sdk")>();
  return {
    ...actual,
    RpcClient,
  };
});

import { KeyAlgorithm, PrivateKey, type Transaction } from "casper-js-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { ExactCasperScheme as ClientExactCasperScheme } from "../../src/exact/client/scheme";
import { ExactCasperScheme } from "../../src/exact/facilitator/scheme";
import {
  ErrAmountMismatch,
  ErrAuthorizationUsed,
  ErrExpired,
  ErrInvalidAsset,
  ErrInvalidPayer,
  ErrInvalidPayTo,
  ErrInvalidScheme,
  ErrInvalidSignature,
  ErrMalformedPayload,
  ErrMissingTokenName,
  ErrMissingTokenVersion,
  ErrNetworkMismatch,
  ErrNonCanonicalSignature,
  ErrNotYetValid,
  ErrPayToMismatch,
  ErrPublicKeyMismatch,
  ErrSettleFailed,
  ErrSettlementPending,
} from "../../src/exact/facilitator/scheme";
import { CasperTransactionExecutionError, toClientCasperSigner } from "../../src/signer";
import { buildTransferWithAuthorizationDigest, bytesToHex } from "../../src/utils";
import { InMemoryPendingSettlementStore } from "@x402/core/facilitator";
import type { ExactCasperPayload, FacilitatorCasperSigner } from "../../src/types";

const testAsset = "aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788";
const testPayTo = "00aabbccddeeff0011223344556677889900aabbccddeeff001122334455667788";
const testPackagePayTo = `01${"b".repeat(64)}`;
const testNetwork = "casper:casper-test";

function createMockSigner(
  overrides: Partial<FacilitatorCasperSigner> = {},
): FacilitatorCasperSigner {
  const privateKey = PrivateKey.generate(KeyAlgorithm.ED25519);
  return {
    getNetworkConfig: async () => ({
      chainName: "casper-test",
      rpcUrl: "http://localhost:11101/rpc",
    }),
    getAddresses: () => [privateKey.publicKey.accountHash().toHex()],
    getPublicKeyHex: () => privateKey.publicKey.toHex(),
    getSpeculativeRpcUrl: () => undefined,
    signTransaction: vi.fn(async () => {}),
    putTransaction: vi.fn(async () => "a".repeat(64)),
    waitForTransaction: vi.fn(async () => {}),
    ...overrides,
  };
}

function buildRequirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: "exact",
    network: testNetwork,
    asset: testAsset,
    amount: "1000000",
    payTo: testPayTo,
    maxTimeoutSeconds: 300,
    extra: {
      name: "TestToken",
      version: "1",
    },
    ...overrides,
  };
}

function buildPaymentPayload(payload: ExactCasperPayload): PaymentPayload {
  const requirements = buildRequirements();
  return {
    x402Version: 2,
    accepted: requirements,
    payload: payload as unknown as Record<string, unknown>,
  };
}

async function createValidPayload(
  requirements: PaymentRequirements = buildRequirements(),
  keyAlgorithm = KeyAlgorithm.ED25519,
): Promise<ExactCasperPayload> {
  const privateKey = PrivateKey.generate(keyAlgorithm);
  const clientSigner = toClientCasperSigner(privateKey);
  const clientScheme = new ClientExactCasperScheme(clientSigner);
  const result = await clientScheme.createPaymentPayload(2, requirements);
  return result.payload as ExactCasperPayload;
}

async function createPayloadWithNonce(
  privateKey: PrivateKey,
  requirements: PaymentRequirements,
  nonce: string,
): Promise<ExactCasperPayload> {
  const clientSigner = toClientCasperSigner(privateKey);
  const authorization = {
    from: clientSigner.accountAddress(),
    to: requirements.payTo,
    value: requirements.amount,
    validAfter: "0",
    validBefore: String(Math.floor(Date.now() / 1000) + requirements.maxTimeoutSeconds),
    nonce,
  };
  const digest = buildTransferWithAuthorizationDigest({
    name: requirements.extra?.name as string,
    version: requirements.extra?.version as string,
    network: requirements.network,
    asset: requirements.asset,
    authorization,
  });
  return {
    signature: bytesToHex(await clientSigner.signEIP712(digest)),
    publicKey: clientSigner.publicKey(),
    authorization,
  };
}

function wrapPayload(
  payload: ExactCasperPayload,
  requirements: PaymentRequirements,
): PaymentPayload {
  return {
    x402Version: 2,
    accepted: requirements,
    payload: payload as unknown as Record<string, unknown>,
  };
}

describe("ExactCasperScheme facilitator", () => {
  beforeEach(() => {
    RpcClient.mockClear();
    rpcClient.queryLatestGlobalState.mockReset();
    rpcClient.queryLatestGlobalState.mockImplementation(async (key: string) =>
      key === `hash-${testAsset}` ? tokenPackage : tokenContract,
    );
    rpcClient.getDictionaryItemByIdentifier.mockReset();
    rpcClient.getDictionaryItemByIdentifier.mockImplementation(
      async (
        _stateRootHash: string | null,
        identifier: { contractNamedKey?: { dictionaryName?: string } },
      ) =>
        identifier.contractNamedKey?.dictionaryName === "balances"
          ? dictionaryU256("1000000")
          : dictionaryBool(false),
    );
  });

  it("returns extra and signer addresses", () => {
    const signer = createMockSigner();
    const scheme = new ExactCasperScheme(signer);

    expect(scheme.getExtra(testNetwork)).toEqual({});
    expect(scheme.getSigners(testNetwork)).toEqual(signer.getAddresses(testNetwork));
  });

  it("validates a correct payload", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    const result = await scheme.verify(buildPaymentPayload(payload), buildRequirements());

    expect(result.isValid).toBe(true);
    expect(result.payer).toBe(payload.authorization.from);
  });

  it("rejects structural mismatches", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    const wrongScheme = await scheme.verify(
      buildPaymentPayload(payload),
      buildRequirements({ scheme: "upto" }),
    );
    expect(wrongScheme).toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidScheme,
    });
    expect(wrongScheme.payer).toBeUndefined();

    const wrongNetwork = await scheme.verify(
      buildPaymentPayload(payload),
      buildRequirements({ network: "casper:other" }),
    );
    expect(wrongNetwork).toMatchObject({
      isValid: false,
      invalidReason: ErrNetworkMismatch,
    });
    expect(wrongNetwork.payer).toBeUndefined();

    await expect(
      scheme.verify(
        buildPaymentPayload(payload),
        buildRequirements({ payTo: "00".padEnd(66, "0") }),
      ),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrPayToMismatch,
      payer: payload.authorization.from,
    });
    await expect(
      scheme.verify(buildPaymentPayload(payload), buildRequirements({ amount: "2000000" })),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrAmountMismatch,
      payer: payload.authorization.from,
    });
    await expect(
      scheme.verify(buildPaymentPayload(payload), buildRequirements({ asset: "bad" })),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidAsset,
      payer: payload.authorization.from,
    });
  });

  it("rejects malformed payload shapes", async () => {
    const signer = createMockSigner();
    const scheme = new ExactCasperScheme(signer);
    const payment = buildPaymentPayload(await createValidPayload());
    payment.payload = { signature: "01" };

    const verified = await scheme.verify(payment, buildRequirements());
    expect(verified).toMatchObject({
      isValid: false,
      invalidReason: ErrMalformedPayload,
      invalidMessage: "malformed payload",
    });
    expect(verified.payer).toBeUndefined();

    await expect(scheme.settle(payment, buildRequirements())).resolves.toMatchObject({
      success: false,
      errorReason: ErrMalformedPayload,
      errorMessage: "malformed payload",
      transaction: "",
      network: testNetwork,
    });
    expect(signer.signTransaction).not.toHaveBeenCalled();
    expect(signer.putTransaction).not.toHaveBeenCalled();
  });

  it("rejects invalid authorization fields", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    const invalidPayTo = structuredClone(payload);
    invalidPayTo.authorization.to = "bad";
    await expect(
      scheme.verify(buildPaymentPayload(invalidPayTo), buildRequirements({ payTo: "bad" })),
    ).resolves.toMatchObject({ isValid: false, invalidReason: ErrInvalidPayTo });

    const expired = structuredClone(payload);
    expired.authorization.validAfter = String(Math.floor(Date.now() / 1000) - 100);
    expired.authorization.validBefore = String(Math.floor(Date.now() / 1000) - 10);
    await expect(
      scheme.verify(buildPaymentPayload(expired), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrExpired,
    });

    const future = structuredClone(payload);
    future.authorization.validAfter = String(Math.floor(Date.now() / 1000) + 100);
    future.authorization.validBefore = String(Math.floor(Date.now() / 1000) + 200);
    await expect(
      scheme.verify(buildPaymentPayload(future), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrNotYetValid,
    });
  });

  it("rejects invalid payer, amount, nonce, validity, and token metadata", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    const invalidPayer = structuredClone(payload);
    invalidPayer.authorization.from = `01${"a".repeat(64)}`;
    await expect(
      scheme.verify(buildPaymentPayload(invalidPayer), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidPayer,
      payer: invalidPayer.authorization.from,
    });

    const zeroAmount = structuredClone(payload);
    zeroAmount.authorization.value = "0";
    await expect(
      scheme.verify(buildPaymentPayload(zeroAmount), buildRequirements({ amount: "0" })),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrAmountMismatch,
      invalidMessage: "amount must be non-zero decimal string",
    });

    const invalidNonce = structuredClone(payload);
    invalidNonce.authorization.nonce = "not-a-nonce";
    await expect(
      scheme.verify(buildPaymentPayload(invalidNonce), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
      invalidMessage: "nonce must be 32 bytes",
    });

    const invalidDates = structuredClone(payload);
    invalidDates.authorization.validAfter = "1.5";
    await expect(
      scheme.verify(buildPaymentPayload(invalidDates), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidScheme,
      invalidMessage: "invalid validAfter/validBefore",
    });

    await expect(
      scheme.verify(buildPaymentPayload(payload), buildRequirements({ extra: { version: "1" } })),
    ).resolves.toMatchObject({ isValid: false, invalidReason: ErrMissingTokenName });

    await expect(
      scheme.verify(
        buildPaymentPayload(payload),
        buildRequirements({ extra: { name: "TestToken" } }),
      ),
    ).resolves.toMatchObject({ isValid: false, invalidReason: ErrMissingTokenVersion });
  });

  it("rejects payloads whose signature and public key use different algorithms", async () => {
    const scheme = new ExactCasperScheme(createMockSigner());

    for (const { signingAlgorithm, publicKeyAlgorithm } of [
      {
        signingAlgorithm: KeyAlgorithm.ED25519,
        publicKeyAlgorithm: KeyAlgorithm.SECP256K1,
      },
      {
        signingAlgorithm: KeyAlgorithm.SECP256K1,
        publicKeyAlgorithm: KeyAlgorithm.ED25519,
      },
    ]) {
      const payload = await createValidPayload(buildRequirements(), signingAlgorithm);
      const mismatchedPublicKey = structuredClone(payload);
      mismatchedPublicKey.publicKey = payload.publicKey.replace(
        new RegExp(`^0${signingAlgorithm.toString()}`),
        `0${publicKeyAlgorithm.toString()}`,
      );

      await expect(
        scheme.verify(buildPaymentPayload(mismatchedPublicKey), buildRequirements()),
      ).resolves.toMatchObject({ isValid: false, invalidReason: ErrInvalidSignature });
    }
  });

  it("rejects signature and public key failures", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    const wrongPublicKey = structuredClone(payload);
    wrongPublicKey.publicKey = PrivateKey.generate(KeyAlgorithm.ED25519).publicKey.toHex();
    await expect(
      scheme.verify(buildPaymentPayload(wrongPublicKey), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrPublicKeyMismatch,
      payer: payload.authorization.from,
    });

    const invalidSignature = structuredClone(payload);
    invalidSignature.signature = "01" + "0".repeat(128);
    await expect(
      scheme.verify(buildPaymentPayload(invalidSignature), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
      invalidMessage: "invalid signature",
    });

    const algoMismatch = structuredClone(payload);
    algoMismatch.signature = "02" + payload.signature.slice(2);
    await expect(
      scheme.verify(buildPaymentPayload(algoMismatch), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
      invalidMessage: "public key and signature algorithm tags do not match",
    });

    const secp256k1Payload = await createValidPayload(buildRequirements(), KeyAlgorithm.SECP256K1);
    const highS = structuredClone(secp256k1Payload);
    highS.signature = "02" + "0".repeat(64) + "f".repeat(64);
    await expect(
      scheme.verify(buildPaymentPayload(highS), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrNonCanonicalSignature,
    });
  });

  it("rejects malformed signatures and public keys", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    const shortSignature = structuredClone(payload);
    shortSignature.signature = "01" + "0".repeat(126);
    await expect(
      scheme.verify(buildPaymentPayload(shortSignature), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
      invalidMessage: "signature must be 65 bytes",
    });

    const nonHexSignature = structuredClone(payload);
    nonHexSignature.signature = "01zz";
    await expect(
      scheme.verify(buildPaymentPayload(nonHexSignature), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
      invalidMessage: "hex string contains non-hex characters",
    });

    const invalidPublicKey = structuredClone(payload);
    invalidPublicKey.publicKey = "01ff";
    await expect(
      scheme.verify(buildPaymentPayload(invalidPublicKey), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
    });

    const badNetwork = structuredClone(payload);
    await expect(
      scheme.verify(buildPaymentPayload(badNetwork), buildRequirements({ network: "bad-network" })),
    ).resolves.toMatchObject({ isValid: false, invalidReason: ErrNetworkMismatch });
  });

  it("rejects tampered signatures that do not verify", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());
    const tampered = structuredClone(payload);
    tampered.signature = `${payload.signature.slice(0, -2)}${
      payload.signature.endsWith("00") ? "01" : "00"
    }`;

    await expect(
      scheme.verify(buildPaymentPayload(tampered), buildRequirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ErrInvalidSignature,
    });
  });

  it("settles valid payloads and maps failures", async () => {
    const payload = await createValidPayload();
    const signer = createMockSigner();
    const scheme = new ExactCasperScheme(signer);

    const success = await scheme.settle(buildPaymentPayload(payload), buildRequirements());

    expect(success).toMatchObject({
      success: true,
      transaction: "a".repeat(64),
      network: testNetwork,
      payer: payload.authorization.from,
    });
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);

    const failed = await new ExactCasperScheme(
      createMockSigner({
        putTransaction: vi.fn(async () => {
          throw new Error("rpc error");
        }),
      }),
    ).settle(buildPaymentPayload(payload), buildRequirements());

    expect(failed).toMatchObject({
      success: false,
      errorReason: ErrSettleFailed,
      transaction: "",
    });
  });

  it("returns verify failures directly during settlement", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(createMockSigner());

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements({ amount: "2000000" })),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrAmountMismatch,
      transaction: "",
      network: testNetwork,
      payer: payload.authorization.from,
    });
  });

  it("returns the transaction hash when a submitted transaction fails", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(
      createMockSigner({
        waitForTransaction: vi.fn(async () => {
          throw new Error("transaction execution failed: User error: 37005");
        }),
      }),
    );

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettleFailed,
      errorMessage: "transaction execution failed: User error: 37005",
      transaction: "a".repeat(64),
      network: testNetwork,
    });
  });

  it("maps non-error settlement failures", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(
      createMockSigner({
        putTransaction: vi.fn(async () => {
          throw "offline";
        }),
      }),
    );

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettleFailed,
      errorMessage: "offline",
      transaction: "",
    });
  });

  it("returns settlement_pending on an unknown confirmation outcome and reconciles the retry", async () => {
    const payload = await createValidPayload();
    const store = new InMemoryPendingSettlementStore();
    let waitCalls = 0;
    const signer = createMockSigner({
      waitForTransaction: vi.fn(async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw new Error(`Timed out waiting for transaction ${"a".repeat(64)}`);
        }
      }),
    });
    const scheme = new ExactCasperScheme(signer, { pendingSettlementStore: store });

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettlementPending,
      transaction: "a".repeat(64),
    });
    expect(Object.values(store.entriesSnapshot())).toEqual(["a".repeat(64)]);

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: true,
      transaction: "a".repeat(64),
      payer: payload.authorization.from,
    });
    // The retry reconciled against the broadcast hash: no second submission.
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("keeps settlement_pending while the broadcast outcome stays unknown", async () => {
    const payload = await createValidPayload();
    const signer = createMockSigner({
      waitForTransaction: vi.fn(async () => {
        throw new Error("rpc unavailable");
      }),
    });
    const scheme = new ExactCasperScheme(signer);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        scheme.settle(buildPaymentPayload(payload), buildRequirements()),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ErrSettlementPending,
        transaction: "a".repeat(64),
      });
    }
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("does not remember a terminal execution failure as pending", async () => {
    const payload = await createValidPayload();
    const store = new InMemoryPendingSettlementStore();
    const scheme = new ExactCasperScheme(
      createMockSigner({
        waitForTransaction: vi.fn(async () => {
          throw new Error("transaction execution failed: User error: 37005");
        }),
      }),
      { pendingSettlementStore: store },
    );

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({ success: false, errorReason: ErrSettleFailed });
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("downgrades settlement_pending when the pending record cannot be persisted", async () => {
    const payload = await createValidPayload();
    const scheme = new ExactCasperScheme(
      createMockSigner({
        waitForTransaction: vi.fn(async () => {
          throw new Error("Timed out waiting for transaction");
        }),
      }),
      {
        pendingSettlementStore: {
          get: async () => undefined,
          set: async () => {
            throw new Error("store down");
          },
          delete: async () => {},
        },
      },
    );

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettleFailed,
      transaction: "a".repeat(64),
    });
  });

  it("does not reconcile a different authorization reusing the same nonce", async () => {
    const privateKey = PrivateKey.generate(KeyAlgorithm.ED25519);
    const nonce = "c".repeat(64);
    const requirementsA = buildRequirements();
    const payloadA = await createPayloadWithNonce(privateKey, requirementsA, nonce);
    const requirementsB = buildRequirements({ amount: "2000000" });
    const payloadB = await createPayloadWithNonce(privateKey, requirementsB, nonce);
    rpcClient.getDictionaryItemByIdentifier.mockImplementation(
      async (
        _stateRootHash: string | null,
        identifier: { contractNamedKey?: { dictionaryName?: string } },
      ) =>
        identifier.contractNamedKey?.dictionaryName === "balances"
          ? dictionaryU256("2000000")
          : dictionaryBool(false),
    );
    const store = new InMemoryPendingSettlementStore();
    let waitCalls = 0;
    const signer = createMockSigner({
      putTransaction: vi
        .fn()
        .mockResolvedValueOnce("a".repeat(64))
        .mockResolvedValueOnce("b".repeat(64)),
      waitForTransaction: vi.fn(async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw new Error("Timed out waiting for transaction");
        }
      }),
    });
    const scheme = new ExactCasperScheme(signer, { pendingSettlementStore: store });

    await expect(
      scheme.settle(wrapPayload(payloadA, requirementsA), requirementsA),
    ).resolves.toMatchObject({ success: false, errorReason: ErrSettlementPending });

    // Same payer and nonce, different value, freshly signed: this must not
    // claim transaction A's outcome; it settles (or fails) on its own.
    await expect(
      scheme.settle(wrapPayload(payloadB, requirementsB), requirementsB),
    ).resolves.toMatchObject({ success: true, transaction: "b".repeat(64) });
    expect(signer.putTransaction).toHaveBeenCalledTimes(2);
    expect(Object.values(store.entriesSnapshot())).toEqual(["a".repeat(64)]);
  });

  it("serializes a concurrent settle during the confirmation wait", async () => {
    const payload = await createValidPayload();
    let releaseWait!: () => void;
    const signer = createMockSigner({
      waitForTransaction: vi.fn(
        () =>
          new Promise<void>(resolve => {
            releaseWait = resolve;
          }),
      ),
    });
    const scheme = new ExactCasperScheme(signer);

    const first = scheme.settle(buildPaymentPayload(payload), buildRequirements());
    await vi.waitFor(() => expect(signer.putTransaction).toHaveBeenCalledTimes(1));
    const second = scheme.settle(buildPaymentPayload(payload), buildRequirements());
    // Once the first transaction lands, preflight sees the used nonce.
    rpcClient.getDictionaryItemByIdentifier.mockImplementation(
      async (
        _stateRootHash: string | null,
        identifier: { contractNamedKey?: { dictionaryName?: string } },
      ) =>
        identifier.contractNamedKey?.dictionaryName === "balances"
          ? dictionaryU256("1000000")
          : dictionaryBool(true),
    );
    releaseWait();

    await expect(first).resolves.toMatchObject({ success: true });
    await expect(second).resolves.toMatchObject({
      success: false,
      errorReason: ErrAuthorizationUsed,
    });
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("reports in-flight pending to another instance sharing the store", async () => {
    const payload = await createValidPayload();
    const store = new InMemoryPendingSettlementStore();
    let releaseWait!: () => void;
    const signer = createMockSigner({
      waitForTransaction: vi.fn(
        () =>
          new Promise<void>(resolve => {
            releaseWait = resolve;
          }),
      ),
    });
    const schemeA = new ExactCasperScheme(signer, { pendingSettlementStore: store });
    const schemeB = new ExactCasperScheme(signer, { pendingSettlementStore: store });

    const first = schemeA.settle(buildPaymentPayload(payload), buildRequirements());
    await vi.waitFor(() => expect(signer.putTransaction).toHaveBeenCalledTimes(1));

    await expect(
      schemeB.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettlementPending,
      transaction: "a".repeat(64),
    });
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);

    releaseWait();
    await expect(first).resolves.toMatchObject({ success: true });
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("lets only one of two parallel retries claim a pending entry", async () => {
    const payload = await createValidPayload();
    let waitCalls = 0;
    const signer = createMockSigner({
      waitForTransaction: vi.fn(async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw new Error("Timed out waiting for transaction");
        }
      }),
    });
    const scheme = new ExactCasperScheme(signer);

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({ success: false, errorReason: ErrSettlementPending });
    rpcClient.getDictionaryItemByIdentifier.mockImplementation(
      async (
        _stateRootHash: string | null,
        identifier: { contractNamedKey?: { dictionaryName?: string } },
      ) =>
        identifier.contractNamedKey?.dictionaryName === "balances"
          ? dictionaryU256("1000000")
          : dictionaryBool(true),
    );

    const results = await Promise.all([
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ]);
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("lets only one of two instances sharing the store claim a pending entry", async () => {
    const payload = await createValidPayload();
    const store = new InMemoryPendingSettlementStore();
    let waitCalls = 0;
    let releaseWait!: () => void;
    const signer = createMockSigner({
      waitForTransaction: vi.fn(async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw new Error("Timed out waiting for transaction");
        }
        await new Promise<void>(resolve => {
          releaseWait = resolve;
        });
      }),
    });
    const schemeA = new ExactCasperScheme(signer, { pendingSettlementStore: store });
    const schemeB = new ExactCasperScheme(signer, { pendingSettlementStore: store });

    await expect(
      schemeA.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({ success: false, errorReason: ErrSettlementPending });

    // Two replicas retry at the same moment against one shared store: the
    // atomic claim admits exactly one reconciler, the other reports
    // pending instead of also waiting and reporting a second success.
    const retryA = schemeA.settle(buildPaymentPayload(payload), buildRequirements());
    const retryB = schemeB.settle(buildPaymentPayload(payload), buildRequirements());
    await vi.waitFor(() => expect(waitCalls).toBe(2));
    // While the winner waits, the entry carries the in-flight marker, so a
    // further retry cannot miss it and broadcast again.
    expect(Object.values(store.entriesSnapshot())).toEqual([`inflight:${"a".repeat(64)}`]);
    releaseWait();

    const results = await Promise.all([retryA, retryB]);
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(results.filter(result => !result.success)).toEqual([
      expect.objectContaining({
        errorReason: ErrSettlementPending,
        transaction: "a".repeat(64),
      }),
    ]);
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("downgrades settlement_pending when the retry cannot restore the pending record", async () => {
    const payload = await createValidPayload();
    const inner = new InMemoryPendingSettlementStore();
    let failRestore = false;
    const store = {
      get: (key: string) => inner.get(key),
      set: async (key: string, txHash: string) => {
        if (failRestore && !txHash.startsWith("inflight:")) {
          throw new Error("store down");
        }
        await inner.set(key, txHash);
      },
      delete: (key: string) => inner.delete(key),
      claim: (key: string, expected: string, replacement: string) =>
        inner.claim(key, expected, replacement),
    };
    const signer = createMockSigner({
      waitForTransaction: vi.fn(async () => {
        throw new Error("Timed out waiting for transaction");
      }),
    });
    const scheme = new ExactCasperScheme(signer, { pendingSettlementStore: store });

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({ success: false, errorReason: ErrSettlementPending });
    expect(Object.values(inner.entriesSnapshot())).toEqual(["a".repeat(64)]);

    // The retry claims the entry and times out again, but restoring the
    // bare hash fails: the record is no longer claimable, so this must
    // not report the retryable settlement_pending shape.
    failRestore = true;
    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettleFailed,
      transaction: "a".repeat(64),
    });
    expect(Object.values(inner.entriesSnapshot())).toEqual([`inflight:${"a".repeat(64)}`]);
    expect(signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("clears the pending entry when reconciliation confirms terminal failure", async () => {
    const payload = await createValidPayload();
    const store = new InMemoryPendingSettlementStore();
    let waitCalls = 0;
    const signer = createMockSigner({
      waitForTransaction: vi.fn(async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw new Error("Timed out waiting for transaction");
        }
        throw new CasperTransactionExecutionError("User error: 37005");
      }),
    });
    const scheme = new ExactCasperScheme(signer, { pendingSettlementStore: store });

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({ success: false, errorReason: ErrSettlementPending });
    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettleFailed,
      transaction: "a".repeat(64),
    });
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("fails closed when the pending store cannot be read", async () => {
    const payload = await createValidPayload();
    const signer = createMockSigner();
    const scheme = new ExactCasperScheme(signer, {
      pendingSettlementStore: {
        get: async () => {
          throw new Error("store down");
        },
        set: async () => {},
        delete: async () => {},
      },
    });

    await expect(
      scheme.settle(buildPaymentPayload(payload), buildRequirements()),
    ).resolves.toMatchObject({
      success: false,
      errorReason: ErrSettlementPending,
      transaction: "",
    });
    expect(signer.putTransaction).not.toHaveBeenCalled();
  });

  it("preserves package-hash recipients in settlement runtime args", async () => {
    const requirements = buildRequirements({ payTo: testPackagePayTo });
    const payload = await createValidPayload(requirements);
    const signer = createMockSigner();
    const scheme = new ExactCasperScheme(signer);

    await scheme.settle(buildPaymentPayload(payload), requirements);

    const transaction = vi.mocked(signer.signTransaction).mock.calls[0]?.[0] as
      | Transaction
      | undefined;
    expect(transaction?.args.getByName("from")?.key?.toString()).toBe(
      `account-hash-${payload.authorization.from.slice(2)}`,
    );
    expect(transaction?.args.getByName("to")?.key?.toString()).toBe(
      `hash-${testPackagePayTo.slice(2)}`,
    );
  });
});

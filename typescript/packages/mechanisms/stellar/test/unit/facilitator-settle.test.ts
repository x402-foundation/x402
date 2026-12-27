import { Buffer } from "buffer";
import {
  Networks as StellarNetworks,
  rpc,
  Account,
  SorobanDataBuilder,
  TransactionBuilder,
  FeeBumpTransaction,
  Transaction,
  BASE_FEE,
  xdr,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { InMemoryPendingSettlementStore } from "@x402/core/facilitator";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STELLAR_PUBNET_CAIP2, STELLAR_TESTNET_CAIP2 } from "../../src/constants";
import { ExactStellarScheme } from "../../src/exact/facilitator/scheme";
import { createEd25519Signer } from "../../src/signer";
import * as stellarUtils from "../../src/utils";
import type { FacilitatorStellarSigner } from "../../src/signer";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";

function mockVerifySuccess(minResourceFee = "100") {
  return {
    response: {
      isValid: true as const,
      payer: "GBBO4ZDDZTSM2IUKQYBAST3CFHNPFXECGEFTGWTA2WELR2BIWDK57UVE",
    },
    simResponse: {
      id: "test",
      latestLedger: 123,
      events: [],
      _parsed: true,
      transactionData: new SorobanDataBuilder().setResourceFee(minResourceFee),
      minResourceFee,
      cost: { cpuInsns: "0", memBytes: "0" },
      results: [],
    } as Api.SimulateTransactionSuccessResponse,
  };
}

vi.mock("../../src/utils", async () => {
  const actual = await vi.importActual<typeof stellarUtils>("../../src/utils");
  return {
    ...actual,
    getNetworkPassphrase: vi.fn(),
    getRpcUrl: vi.fn(),
    getRpcClient: vi.fn(),
  };
});

describe("ExactStellarScheme - Settle (randomly using 1-2 facilitator signers)", () => {
  const CLIENT_PUBLIC = "GBBO4ZDDZTSM2IUKQYBAST3CFHNPFXECGEFTGWTA2WELR2BIWDK57UVE";
  const FACILITATOR_SECRET_1 = "SCKB3ECHCPVM4HJPNCQWTQWJJ5XRL6UNKLTTCIH4B7TB22NKJ5GUFMIV";
  const FACILITATOR_PUBLIC_1 = "GCQAXB2D77Y4C66CTGVH25H2RMUKMQJGOWUPK7UXGG5MAQBONUEKFQ4P";
  const FACILITATOR_SECRET_2 = "SA6LFVPCYMDQILBRXQ2B2HRPK6DV2TX4FTQQQHWFPSCSY4H2RTCD3XAK";
  const FACILITATOR_PUBLIC_2 = "GDEDUVINLPX4AN7HYK3MZGY6YDQSNVJT657CVWHEM3QMAH4QHSGLIHVI";
  // The transaction's recipient (different from facilitator signer address)
  const TRANSACTION_RECIPIENT = "GCHEI4PQEFJOA27MNZRPQNLGURS6KASW76X5UZCUZIXCOJLKXYCXOR2W";
  const ASSET = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

  const validRequirements: PaymentRequirements = {
    scheme: "exact",
    network: STELLAR_TESTNET_CAIP2,
    amount: "10000", // Extracted from transaction XDR
    payTo: TRANSACTION_RECIPIENT, // Must match transaction's recipient
    maxTimeoutSeconds: 60,
    asset: ASSET,
    extra: {
      areFeesSponsored: true,
    },
  };

  const facilitatorSigner1 = createEd25519Signer(FACILITATOR_SECRET_1, STELLAR_TESTNET_CAIP2);
  const facilitatorSigner2 = createEd25519Signer(FACILITATOR_SECRET_2, STELLAR_TESTNET_CAIP2);

  let facilitatorSigners: FacilitatorStellarSigner[];
  let validPayload: PaymentPayload;
  let facilitator: ExactStellarScheme;
  let mockSignedTxXdr: string;
  let mockServer: rpc.Server;

  // Use a real transaction XDR from shared test (base64 encoded JSON with tx field)
  const signedTxJson =
    "eyJtZXRob2QiOiJ0cmFuc2ZlciIsInR4IjoiQUFBQUFnQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQURsM0lBQUFBQUFBQUFBUUFBQUFFQUFBQUFBQUFBQUFBQUFBQnBGcEdGQUFBQUFBQUFBQUVBQUFBQUFBQUFHQUFBQUFBQUFBQUJVRVhOWHNCeW1uYVAxYTBDVUZoUzMwOENqYzZERGxyRklnbTZTRWc3THdFQUFBQUlkSEpoYm5ObVpYSUFBQUFEQUFBQUVnQUFBQUFBQUFBQVF1NWtZOHprelNLS2hnSUpUMklwMnZMY2dqRUxNMXBnMVlpNDZDaXcxZDhBQUFBU0FBQUFBQUFBQUFDT1JISHdJVkxnYSt4dVl2ZzFacVJsNVFKVy82L2FaRlRLTGljbGFyNEZkd0FBQUFvQUFBQUFBQUFBQUFBQUFBQUFBQ2NRQUFBQUFRQUFBQUVBQUFBQUFBQUFBRUx1WkdQTTVNMGlpb1lDQ1U5aUtkcnkzSUl4Q3pOYVlOV0l1T2dvc05YZlh4amsrOHlZOGhnQUk4ck9BQUFBRUFBQUFBRUFBQUFCQUFBQUVRQUFBQUVBQUFBQ0FBQUFEd0FBQUFwd2RXSnNhV05mYTJWNUFBQUFBQUFOQUFBQUlFTHVaR1BNNU0waWlvWUNDVTlpS2RyeTNJSXhDek5hWU5XSXVPZ29zTlhmQUFBQUR3QUFBQWx6YVdkdVlYUjFjbVVBQUFBQUFBQU5BQUFBUUl2bjJjU3VLbFl5TU96T0pTWnkwc0VaN3dkN1QwYmdSQ0ZxZjg1M3VXQXFVcjE1ZUpycXNqVjROUVpTQW05WXNWbHZEcEUrSFRLc3pUQUVBaTJBRkFnQUFBQUFBQUFBQVZCRnpWN0FjcHAyajlXdEFsQllVdDlQQW8zT2d3NWF4U0lKdWtoSU95OEJBQUFBQ0hSeVlXNXpabVZ5QUFBQUF3QUFBQklBQUFBQUFBQUFBRUx1WkdQTTVNMGlpb1lDQ1U5aUtkcnkzSUl4Q3pOYVlOV0l1T2dvc05YZkFBQUFFZ0FBQUFBQUFBQUFqa1J4OENGUzRHdnNibUw0Tldha1plVUNWdit2Mm1SVXlpNG5KV3ErQlhjQUFBQUtBQUFBQUFBQUFBQUFBQUFBQUFBbkVBQUFBQUFBQUFBQkFBQUFBQUFBQUFJQUFBQUFBQUFBQUVMdVpHUE01TTBpaW9ZQ0NVOWlLZHJ5M0lJeEN6TmFZTldJdU9nb3NOWGZBQUFBQmdBQUFBRlFSYzFld0hLYWRvL1ZyUUpRV0ZMZlR3S056b01PV3NVaUNicElTRHN2QVFBQUFCUUFBQUFCQUFBQUF3QUFBQUVBQUFBQVF1NWtZOHprelNLS2hnSUpUMklwMnZMY2dqRUxNMXBnMVlpNDZDaXcxZDhBQUFBQlZWTkVRd0FBQUFCQ1BuMEY4dXl2dit3Wkt5RmFQeHZwYXUyNDJPY0NWS3ZqUVQ0Q0I5NVdzZ0FBQUFFQUFBQUFqa1J4OENGUzRHdnNibUw0Tldha1plVUNWdit2Mm1SVXlpNG5KV3ErQlhjQUFBQUJWVk5FUXdBQUFBQkNQbjBGOHV5dnYrd1pLeUZhUHh2cGF1MjQyT2NDVkt2alFUNENCOTVXc2dBQUFBWUFBQUFBQUFBQUFFTHVaR1BNNU0waWlvWUNDVTlpS2RyeTNJSXhDek5hWU5XSXVPZ29zTlhmQUFBQUZWOFk1UHZNbVBJWUFBQUFBQUFMNVRFQUFBRjRBQUFCTkFBQUFBQUFBNWNPQUFBQUFBPT0iLCJzaW11bGF0aW9uUmVzdWx0Ijp7ImF1dGgiOlsiQUFBQUFRQUFBQUFBQUFBQVF1NWtZOHprelNLS2hnSUpUMklwMnZMY2dqRUxNMXBnMVlpNDZDaXcxZDlmR09UN3pKanlHQUFBQUFBQUFBQUJBQUFBQUFBQUFBRlFSYzFld0hLYWRvL1ZyUUpRV0ZMZlR3S056b01PV3NVaUNicElTRHN2QVFBQUFBaDBjbUZ1YzJabGNnQUFBQU1BQUFBU0FBQUFBQUFBQUFCQzdtUmp6T1ROSW9xR0FnbFBZaW5hOHR5Q01Rc3pXbURWaUxqb0tMRFYzd0FBQUJJQUFBQUFBQUFBQUk1RWNmQWhVdUJyN0c1aStEVm1wR1hsQWxiL3I5cGtWTW91SnlWcXZnVjNBQUFBQ2dBQUFBQUFBQUFBQUFBQUFBQUFKeEFBQUFBQSJdLCJyZXR2YWwiOiJBQUFBQVE9PSJ9LCJzaW11bGF0aW9uVHJhbnNhY3Rpb25EYXRhIjoiQUFBQUFBQUFBQUlBQUFBQUFBQUFBRUx1WkdQTTVNMGlpb1lDQ1U5aUtkcnkzSUl4Q3pOYVlOV0l1T2dvc05YZkFBQUFCZ0FBQUFGUVJjMWV3SEthZG8vVnJRSlFXRkxmVHdLTnpvTU9Xc1VpQ2JwSVNEc3ZBUUFBQUJRQUFBQUJBQUFBQXdBQUFBRUFBQUFBUXU1a1k4emt6U0tLaGdJSlQySXAydkxjZ2pFTE0xcGcxWWk0NkNpdzFkOEFBQUFCVlZORVF3QUFBQUJDUG4wRjh1eXZ2K3daS3lGYVB4dnBhdTI0Mk9jQ1ZLdmpRVDRDQjk1V3NnQUFBQUVBQUFBQWprUng4Q0ZTNEd2c2JtTDROV2FrWmVVQ1Z2K3YybVJVeWk0bkpXcStCWGNBQUFBQlZWTkVRd0FBQUFCQ1BuMEY4dXl2dit3Wkt5RmFQeHZwYXUyNDJPY0NWS3ZqUVQ0Q0I5NVdzZ0FBQUFZQUFBQUFBQUFBQUVMdVpHUE01TTBpaW9ZQ0NVOWlLZHJ5M0lJeEN6TmFZTldJdU9nb3NOWGZBQUFBRlY4WTVQdk1tUElZQUFBQUFBQUw1VEVBQUFGNEFBQUJOQUFBQUFBQUE1Y08ifQ==";
  const { tx: mockTransactionXDR } = JSON.parse(
    Buffer.from(signedTxJson, "base64").toString("utf8"),
  );
  // The payer auth entry in the signed XDR expires at this ledger.
  const MOCK_AUTH_EXPIRATION_LEDGER = Number(
    (
      TransactionBuilder.fromXdr(mockTransactionXDR, StellarNetworks.TESTNET).operations[0] as {
        auth?: { credentials: { address?: { signatureExpirationLedger: number } } }[];
      }
    ).auth?.[0].credentials.address?.signatureExpirationLedger,
  );

  beforeAll(async () => {
    vi.mocked(stellarUtils.getNetworkPassphrase).mockReturnValue(StellarNetworks.TESTNET);
    vi.mocked(stellarUtils.getRpcUrl).mockReturnValue("https://soroban-testnet.stellar.org");

    // Build full V2 PaymentPayload with mocked transaction
    validPayload = {
      x402Version: 2,
      resource: {
        url: "https://example.com/resource",
        description: "Test payment",
        mimeType: "application/json",
      },
      accepted: validRequirements,
      payload: {
        transaction: mockTransactionXDR,
      },
    };

    // Use the same XDR for signed transaction
    mockSignedTxXdr = mockTransactionXDR;
  });

  beforeEach(() => {
    // Random selection for 1-2 facilitators
    const useTwoFacilitators = Math.random() > 0.5;
    facilitatorSigners = useTwoFacilitators
      ? [facilitatorSigner1, facilitatorSigner2]
      : [facilitatorSigner1];
    facilitator = new ExactStellarScheme(facilitatorSigners);

    // Create a fresh mock server for each test
    mockServer = {
      getAccount: vi.fn().mockImplementation(async addr => new Account(addr, "100")),
      sendTransaction: vi.fn().mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse),
      getTransaction: vi
        .fn()
        .mockResolvedValue({ status: "SUCCESS" } as Api.GetTransactionResponse),
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 100000 }),
      simulateTransaction: vi.fn().mockResolvedValue({
        id: "test",
        latestLedger: 123,
        events: [],
        _parsed: true,
        transactionData: new SorobanDataBuilder(),
        minResourceFee: "100",
        cost: { cpuInsns: "0", memBytes: "0" },
        results: [],
      } as Api.SimulateTransactionSuccessResponse),
    } as unknown as rpc.Server;

    vi.clearAllMocks();

    vi.mocked(stellarUtils.getRpcClient).mockReturnValue(mockServer);
    vi.mocked(stellarUtils.getNetworkPassphrase).mockReturnValue(StellarNetworks.TESTNET);
    vi.mocked(stellarUtils.getRpcUrl).mockReturnValue("https://soroban-testnet.stellar.org");

    // Mock _verify to pass for settle tests (verify is tested separately)
    vi.spyOn(
      facilitator as unknown as { _verify: typeof facilitator.verify },
      "_verify",
    ).mockImplementation(async () => mockVerifySuccess());

    // Mock signTransaction for all signers to return the mock signed XDR
    vi.spyOn(facilitatorSigner1, "signTransaction").mockResolvedValue({
      signedTxXdr: mockSignedTxXdr,
      error: undefined,
    });
    vi.spyOn(facilitatorSigner2, "signTransaction").mockResolvedValue({
      signedTxXdr: mockSignedTxXdr,
      error: undefined,
    });
  });

  describe("settlement failures", () => {
    it("should return error when verify fails", async () => {
      vi.spyOn(
        facilitator as unknown as { _verify: typeof facilitator.verify },
        "_verify",
      ).mockRestore();
      // Use requirements with wrong amount to make verify fail
      const invalidRequirements = {
        ...validRequirements,
        amount: "9999", // Wrong amount (transaction has 10000)
      };

      const result = await facilitator.settle(validPayload, invalidRequirements);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe("invalid_exact_stellar_payload_wrong_amount");
      expect(result.payer).toBe(CLIENT_PUBLIC);
      expect(result.network).toBe(STELLAR_TESTNET_CAIP2);
      expect(result.transaction).toBe("");
      expect(mockServer.sendTransaction).not.toHaveBeenCalled();
    });

    it("should return error when signing fails", async () => {
      vi.spyOn(facilitatorSigner1, "signTransaction").mockResolvedValue({
        signedTxXdr: "",
        error: { code: 1, message: "Signing failed" },
      });

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_signing_failed",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "",
      });
    });

    it("should surface a retryable errorReason and RPC status when submission returns TRY_AGAIN_LATER", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "TRY_AGAIN_LATER",
        hash: "",
        latestLedger: 4085901,
      } as Api.SendTransactionResponse);

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_submission_retryable",
        errorMessage: "Soroban RPC sendTransaction returned status TRY_AGAIN_LATER",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "",
        extra: {
          rpcStatus: "TRY_AGAIN_LATER",
          retryable: true,
          latestLedger: 4085901,
        },
      });
    });

    it("should surface a terminal errorReason and the RPC error result when submission returns ERROR", async () => {
      const errorResult = new xdr.TransactionResult({
        feeCharged: 32755n,
        result: xdr.TransactionResultResult.txBadSeq(),
        ext: xdr.TransactionResultExt.v0(),
      });
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "ERROR",
        hash: "",
        latestLedger: 4085902,
        errorResult,
      } as Api.SendTransactionResponse);

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_submission_failed",
        errorMessage: "Soroban RPC sendTransaction returned status ERROR (txBadSeq)",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "",
        extra: {
          rpcStatus: "ERROR",
          retryable: false,
          latestLedger: 4085902,
          errorResultCode: "txBadSeq",
        },
      });
    });

    it("should return error when transaction confirmation fails", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "FAILED",
      } as Api.GetTransactionResponse);

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_failed",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "test-tx-hash-123",
      });
    });

    it("should report settlement_pending when confirmation polling times out", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "NOT_FOUND",
      } as Api.GetTransactionResponse);

      const result = await facilitator.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 1,
      });

      expect(result).toEqual({
        success: false,
        errorReason: "settlement_pending",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "test-tx-hash-123",
      });
    });

    it("should report settlement_pending when every poll attempt errors until the budget runs out", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-456",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockRejectedValue(new Error("RPC unavailable"));

      const result = await facilitator.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 1,
      });

      expect(result).toEqual({
        success: false,
        errorReason: "settlement_pending",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "test-tx-hash-456",
      });
    });

    it("should report a terminal failure when NOT_FOUND outlives the auth entry's expiration ledger", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "NOT_FOUND",
        latestLedger: MOCK_AUTH_EXPIRATION_LEDGER + 1,
      } as Api.GetTransactionResponse);

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 5,
      });

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_failed",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "test-tx-hash-123",
      });
      // Expiry is conclusive: no further polls, and nothing kept for a retry.
      expect(mockServer.getTransaction).toHaveBeenCalledTimes(1);
      expect(store.entriesSnapshot()).toEqual({});
    });

    it("should keep polling while the ledger is still within the auth entry's expiration", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "NOT_FOUND",
        latestLedger: MOCK_AUTH_EXPIRATION_LEDGER - 1,
      } as Api.GetTransactionResponse);

      const result = await facilitator.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 1,
      });

      expect(result.errorReason).toBe("settlement_pending");
    });

    it("should fail once the latest ledger reaches the auth entry's expiration ledger", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse);
      // On a closed ledger the host rejects `ledger_seq > live_until_ledger`, so at the
      // expiration ledger itself the earliest inclusion is exp + 1 and the auth is dead.
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "NOT_FOUND",
        latestLedger: MOCK_AUTH_EXPIRATION_LEDGER,
      } as Api.GetTransactionResponse);

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 5,
      });

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_failed",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "test-tx-hash-123",
      });
      expect(mockServer.getTransaction).toHaveBeenCalledTimes(1);
      expect(store.entriesSnapshot()).toEqual({});
    });

    it("should handle unexpected errors during account fetch", async () => {
      vi.mocked(mockServer.getAccount).mockRejectedValue(new Error("Network error"));

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: false,
        errorReason: "unexpected_settle_error",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "",
      });
    });
  });

  describe("successful settlement", () => {
    it("should successfully settle valid payment", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-123",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "SUCCESS",
      } as Api.GetTransactionResponse);

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: true,
        transaction: "test-tx-hash-123",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
      });

      // Verify getAccount was called with one of the facilitator addresses
      expect(mockServer.getAccount).toHaveBeenCalledTimes(1);
      const calledWithAddress = vi.mocked(mockServer.getAccount).mock.calls[0][0];
      expect(facilitator.signingAddresses).toContain(calledWithAddress);
      expect(mockServer.sendTransaction).toHaveBeenCalled();
      expect(mockServer.getTransaction).toHaveBeenCalledWith("test-tx-hash-123");
    });

    it("should poll until transaction succeeds", async () => {
      let callCount = 0;
      vi.mocked(mockServer.getTransaction).mockImplementation(async () => {
        callCount++;
        if (callCount < 3) {
          return { status: "NOT_FOUND" } as Api.GetTransactionResponse;
        }
        return { status: "SUCCESS" } as Api.GetTransactionResponse;
      });

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result.success).toBe(true);
      expect(mockServer.getTransaction).toHaveBeenCalledTimes(3);
    });

    it("should continue polling on errors", async () => {
      let callCount = 0;
      vi.mocked(mockServer.getTransaction).mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error("Temporary network error");
        }
        return { status: "SUCCESS" } as Api.GetTransactionResponse;
      });

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result.success).toBe(true);
      expect(mockServer.getTransaction).toHaveBeenCalledTimes(2);
    });

    it("should set rebuilt transaction fee from simulation-derived resource fee plus inclusion buffer", async () => {
      const minResourceFee = "100";
      vi.spyOn(
        facilitator as unknown as { _verify: typeof facilitator.verify },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess(minResourceFee));

      await facilitator.settle(validPayload, validRequirements);

      const rebuiltTxXdr = vi.mocked(facilitatorSigner1.signTransaction).mock.calls[0][0];
      const rebuiltTx = new Transaction(rebuiltTxXdr, StellarNetworks.TESTNET);
      expect(rebuiltTx.fee).toBe(String(parseInt(minResourceFee, 10) + parseInt(BASE_FEE, 10)));
    });

    it("should bid the configured inclusion fee on the rebuilt transaction", async () => {
      const minResourceFee = "100";
      const highFeeFacilitator = new ExactStellarScheme([facilitatorSigner1], {
        inclusionFeeStroops: 5_000,
      });
      vi.spyOn(
        highFeeFacilitator as unknown as { _verify: typeof highFeeFacilitator.verify },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess(minResourceFee));

      await highFeeFacilitator.settle(validPayload, validRequirements);

      const rebuiltTxXdr = vi.mocked(facilitatorSigner1.signTransaction).mock.calls[0][0];
      const rebuiltTx = new Transaction(rebuiltTxXdr, StellarNetworks.TESTNET);
      expect(rebuiltTx.fee).toBe("5100");
    });
  });

  describe("multi-signer tests", () => {
    const multiSigners: FacilitatorStellarSigner[] = [facilitatorSigner1, facilitatorSigner2];

    it("should use custom selectSigner callback", async () => {
      const customFacilitator = new ExactStellarScheme(multiSigners, {
        selectSigner: addrs => addrs[1],
      });

      vi.spyOn(
        customFacilitator as unknown as { _verify: typeof customFacilitator.verify },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      const result = await customFacilitator.settle(validPayload, validRequirements);

      expect(result.success).toBe(true);
      expect(mockServer.getAccount).toHaveBeenCalledWith(FACILITATOR_PUBLIC_2);
      expect(facilitatorSigner2.signTransaction).toHaveBeenCalled();
      expect(facilitatorSigner1.signTransaction).not.toHaveBeenCalled();
    });

    it("should use round-robin by default with multiple signers", async () => {
      const roundRobinFacilitator = new ExactStellarScheme(multiSigners);

      vi.spyOn(
        roundRobinFacilitator as unknown as { _verify: typeof roundRobinFacilitator.verify },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      const calledAddresses: string[] = [];

      for (let i = 0; i < 4; i++) {
        await roundRobinFacilitator.settle(validPayload, validRequirements);
        const callArgs = vi.mocked(mockServer.getAccount).mock.calls[i];
        calledAddresses.push(callArgs[0]);
      }

      // Verify round-robin pattern: [addr1, addr2, addr1, addr2]
      expect(calledAddresses).toEqual([
        FACILITATOR_PUBLIC_1,
        FACILITATOR_PUBLIC_2,
        FACILITATOR_PUBLIC_1,
        FACILITATOR_PUBLIC_2,
      ]);
    });
  });
  describe("pending settlement reconciliation", () => {
    /**
     * Runs a settle whose confirmation poll runs out of attempts, so the
     * broadcast hash is recorded as pending.
     *
     * @param scheme - Facilitator under test
     * @param hash - Hash the mocked sendTransaction reports
     * @returns The pending settle response
     */
    async function settlePending(scheme: ExactStellarScheme, hash = "first-tx-hash") {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash,
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "NOT_FOUND",
      } as Api.GetTransactionResponse);
      return scheme.settle(validPayload, { ...validRequirements, maxTimeoutSeconds: 1 });
    }

    it("should broadcast once and reconcile to success when a retried settle finds a pending record", async () => {
      const result1 = await settlePending(facilitator);
      expect(result1.errorReason).toBe("settlement_pending");
      expect(result1.transaction).toBe("first-tx-hash");
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      const accountsAfterFirst = vi.mocked(mockServer.getAccount).mock.calls.length;

      // The retry: the transaction the first attempt broadcast has now succeeded.
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "SUCCESS",
      } as Api.GetTransactionResponse);

      const result2 = await facilitator.settle(validPayload, validRequirements);

      expect(result2).toEqual({
        success: true,
        transaction: "first-tx-hash",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
      });
      // No second broadcast and no second verification: the cached hash is polled.
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockServer.getAccount).mock.calls.length).toBe(accountsAfterFirst);
      expect(mockServer.getTransaction).toHaveBeenLastCalledWith("first-tx-hash");

      // The record is released once reconciled, so a later settle takes the normal path.
      const result3 = await facilitator.settle(validPayload, validRequirements);
      expect(result3.success).toBe(true);
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(2);
      expect(vi.mocked(mockServer.getAccount).mock.calls.length).toBe(accountsAfterFirst + 1);
    });

    it("should report a terminal failure for the cached hash when the ledger recorded it as FAILED", async () => {
      await settlePending(facilitator);
      const accountsAfterFirst = vi.mocked(mockServer.getAccount).mock.calls.length;

      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "FAILED",
      } as Api.GetTransactionResponse);

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_failed",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "first-tx-hash",
      });
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockServer.getAccount).mock.calls.length).toBe(accountsAfterFirst);
    });

    it("should stay pending and keep the record when the cached hash is still unconfirmed", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);
      const accountsAfterFirst = vi.mocked(mockServer.getAccount).mock.calls.length;

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 1,
      });

      expect(result).toEqual({
        success: false,
        errorReason: "settlement_pending",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "first-tx-hash",
      });
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockServer.getAccount).mock.calls.length).toBe(accountsAfterFirst);
    });

    it("should report a terminal failure when the pending record cannot be persisted", async () => {
      const store = new InMemoryPendingSettlementStore();
      vi.spyOn(store, "set").mockRejectedValue(new Error("store unavailable"));
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      const result = await settlePending(scheme);

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_failed",
        errorMessage: "settlement_pending, but failed to persist for retry: store unavailable",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "first-tx-hash",
      });
      expect(store.entriesSnapshot()).toEqual({});
    });

    it("should not take the fast path when the requirements network differs from the payload", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      const verifySpy = vi.spyOn(scheme as unknown as { _verify: typeof scheme.verify }, "_verify");
      verifySpy.mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);
      verifySpy.mockRestore();

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        network: STELLAR_PUBNET_CAIP2,
      });

      expect(result.errorReason).toBe("network_mismatch");
      expect(result.network).toBe(validPayload.accepted.network);
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);
    });

    it("should fail a reconciled settle when NOT_FOUND outlives the auth entry's expiration", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);

      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "NOT_FOUND",
        latestLedger: MOCK_AUTH_EXPIRATION_LEDGER + 1,
      } as Api.GetTransactionResponse);

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 5,
      });

      expect(result).toEqual({
        success: false,
        errorReason: "settle_exact_stellar_transaction_failed",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
        transaction: "first-tx-hash",
      });
      expect(mockServer.getTransaction).toHaveBeenCalledTimes(2);
      expect(store.entriesSnapshot()).toEqual({});
    });

    it("should let two concurrent settles reconcile the same record without broadcasting again", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);

      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "SUCCESS",
      } as Api.GetTransactionResponse);

      // Start the second settle while the first is already polling the cached hash, so it
      // runs against a record that is still in the store.
      const firstSettle = scheme.settle(validPayload, validRequirements);
      await vi.waitFor(() => {
        expect(mockServer.getTransaction).toHaveBeenCalled();
      });
      const secondSettle = scheme.settle(validPayload, validRequirements);
      const [first, second] = await Promise.all([firstSettle, secondSettle]);

      expect(first).toEqual({
        success: true,
        transaction: "first-tx-hash",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
      });
      expect(second).toEqual(first);
      // Neither concurrent call fell through to a second broadcast or verification.
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(store.entriesSnapshot()).toEqual({});
    });

    it("should delete the record once a reconciled settle is terminally failed", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      expect(Object.values(store.entriesSnapshot())).toEqual(["first-tx-hash"]);

      // The record must stay in the store until the reconcile reaches a verdict.
      let recordDuringPoll: string[] | undefined;
      vi.mocked(mockServer.getTransaction).mockImplementation(async () => {
        recordDuringPoll = Object.values(store.entriesSnapshot());
        return {
          status: "NOT_FOUND",
          latestLedger: MOCK_AUTH_EXPIRATION_LEDGER + 1,
        } as Api.GetTransactionResponse;
      });

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 5,
      });

      expect(recordDuringPoll).toEqual(["first-tx-hash"]);
      expect(result.errorReason).toBe("settle_exact_stellar_transaction_failed");
      expect(store.entriesSnapshot()).toEqual({});
    });

    it("should keep the record and refresh its TTL when a reconciled settle stays pending", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      const setSpy = vi.spyOn(store, "set");
      const deleteSpy = vi.spyOn(store, "delete");
      const valueAfterSeed = store.entriesSnapshot();

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 1,
      });

      expect(result.errorReason).toBe("settlement_pending");
      expect(result.transaction).toBe("first-tx-hash");
      // The record survives a pending reconcile and is re-set with the same hash so the
      // store's TTL is refreshed; nothing is deleted.
      expect(store.entriesSnapshot()).toEqual(valueAfterSeed);
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(setSpy.mock.calls[0][1]).toBe("first-tx-hash");
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("should still answer settlement_pending when refreshing the record fails", async () => {
      const store = new InMemoryPendingSettlementStore();
      const scheme = new ExactStellarScheme([facilitatorSigner1], {
        pendingSettlementStore: store,
      });
      vi.spyOn(
        scheme as unknown as { _verify: () => Promise<unknown> },
        "_verify",
      ).mockImplementation(async () => mockVerifySuccess());

      await settlePending(scheme);
      const valueAfterSeed = store.entriesSnapshot();
      vi.spyOn(store, "set").mockRejectedValue(new Error("store down"));

      const result = await scheme.settle(validPayload, {
        ...validRequirements,
        maxTimeoutSeconds: 1,
      });

      expect(result.errorReason).toBe("settlement_pending");
      expect(result.transaction).toBe("first-tx-hash");
      expect(store.entriesSnapshot()).toEqual(valueAfterSeed);
    });

    it("should verify and broadcast normally when no pending record exists", async () => {
      vi.mocked(mockServer.sendTransaction).mockResolvedValue({
        status: "PENDING",
        hash: "fresh-tx-hash",
      } as Api.SendTransactionResponse);
      vi.mocked(mockServer.getTransaction).mockResolvedValue({
        status: "SUCCESS",
      } as Api.GetTransactionResponse);

      const result = await facilitator.settle(validPayload, validRequirements);

      expect(result).toEqual({
        success: true,
        transaction: "fresh-tx-hash",
        payer: CLIENT_PUBLIC,
        network: STELLAR_TESTNET_CAIP2,
      });
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(mockServer.getAccount).toHaveBeenCalledTimes(1);
    });
  });
});

describe("ExactStellarScheme - Settle with feeBumpSigner", () => {
  const CLIENT_PUBLIC = "GBBO4ZDDZTSM2IUKQYBAST3CFHNPFXECGEFTGWTA2WELR2BIWDK57UVE";
  const FACILITATOR_SECRET_1 = "SCKB3ECHCPVM4HJPNCQWTQWJJ5XRL6UNKLTTCIH4B7TB22NKJ5GUFMIV";
  const FACILITATOR_SECRET_2 = "SA6LFVPCYMDQILBRXQ2B2HRPK6DV2TX4FTQQQHWFPSCSY4H2RTCD3XAK";
  // A separate keypair for the fee bump signer
  const FEE_BUMP_SECRET = "SACGSSH2Y7Q6P6BK3BBKGH5Z2RDSQQGD2XHOCDYQN7N6BU37HE2OLKMD";
  const FEE_BUMP_PUBLIC = "GDBNQWJ67SGPPEZ2GALX5W5YGT2NACBJQDK64T6WXDGJNAA4IPWIULMV";
  const TRANSACTION_RECIPIENT = "GCHEI4PQEFJOA27MNZRPQNLGURS6KASW76X5UZCUZIXCOJLKXYCXOR2W";
  const ASSET = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

  const validRequirements: PaymentRequirements = {
    scheme: "exact",
    network: STELLAR_TESTNET_CAIP2,
    amount: "10000",
    payTo: TRANSACTION_RECIPIENT,
    maxTimeoutSeconds: 60,
    asset: ASSET,
    extra: {
      areFeesSponsored: true,
    },
  };

  const facilitatorSigner1 = createEd25519Signer(FACILITATOR_SECRET_1, STELLAR_TESTNET_CAIP2);
  const facilitatorSigner2 = createEd25519Signer(FACILITATOR_SECRET_2, STELLAR_TESTNET_CAIP2);
  const feeBumpSigner = createEd25519Signer(FEE_BUMP_SECRET, STELLAR_TESTNET_CAIP2);

  let validPayload: PaymentPayload;
  let mockSignedTxXdr: string;
  let mockServer: rpc.Server;

  const signedTxJson =
    "eyJtZXRob2QiOiJ0cmFuc2ZlciIsInR4IjoiQUFBQUFnQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQURsM0lBQUFBQUFBQUFBUUFBQUFFQUFBQUFBQUFBQUFBQUFBQnBGcEdGQUFBQUFBQUFBQUVBQUFBQUFBQUFHQUFBQUFBQUFBQUJVRVhOWHNCeW1uYVAxYTBDVUZoUzMwOENqYzZERGxyRklnbTZTRWc3THdFQUFBQUlkSEpoYm5ObVpYSUFBQUFEQUFBQUVnQUFBQUFBQUFBQVF1NWtZOHprelNLS2hnSUpUMklwMnZMY2dqRUxNMXBnMVlpNDZDaXcxZDhBQUFBU0FBQUFBQUFBQUFDT1JISHdJVkxnYSt4dVl2ZzFacVJsNVFKVy82L2FaRlRLTGljbGFyNEZkd0FBQUFvQUFBQUFBQUFBQUFBQUFBQUFBQ2NRQUFBQUFRQUFBQUVBQUFBQUFBQUFBRUx1WkdQTTVNMGlpb1lDQ1U5aUtkcnkzSUl4Q3pOYVlOV0l1T2dvc05YZlh4amsrOHlZOGhnQUk4ck9BQUFBRUFBQUFBRUFBQUFCQUFBQUVRQUFBQUVBQUFBQ0FBQUFEd0FBQUFwd2RXSnNhV05mYTJWNUFBQUFBQUFOQUFBQUlFTHVaR1BNNU0waWlvWUNDVTlpS2RyeTNJSXhDek5hWU5XSXVPZ29zTlhmQUFBQUR3QUFBQWx6YVdkdVlYUjFjbVVBQUFBQUFBQU5BQUFBUUl2bjJjU3VLbFl5TU96T0pTWnkwc0VaN3dkN1QwYmdSQ0ZxZjg1M3VXQXFVcjE1ZUpycXNqVjROUVpTQW05WXNWbHZEcEUrSFRLc3pUQUVBaTJBRkFnQUFBQUFBQUFBQVZCRnpWN0FjcHAyajlXdEFsQllVdDlQQW8zT2d3NWF4U0lKdWtoSU95OEJBQUFBQ0hSeVlXNXpabVZ5QUFBQUF3QUFBQklBQUFBQUFBQUFBRUx1WkdQTTVNMGlpb1lDQ1U5aUtkcnkzSUl4Q3pOYVlOV0l1T2dvc05YZkFBQUFFZ0FBQUFBQUFBQUFqa1J4OENGUzRHdnNibUw0Tldha1plVUNWdit2Mm1SVXlpNG5KV3ErQlhjQUFBQUtBQUFBQUFBQUFBQUFBQUFBQUFBbkVBQUFBQUFBQUFBQkFBQUFBQUFBQUFJQUFBQUFBQUFBQUVMdVpHUE01TTBpaW9ZQ0NVOWlLZHJ5M0lJeEN6TmFZTldJdU9nb3NOWGZBQUFBQmdBQUFBRlFSYzFld0hLYWRvL1ZyUUpRV0ZMZlR3S056b01PV3NVaUNicElTRHN2QVFBQUFCUUFBQUFCQUFBQUF3QUFBQUVBQUFBQVF1NWtZOHprelNLS2hnSUpUMklwMnZMY2dqRUxNMXBnMVlpNDZDaXcxZDhBQUFBQlZWTkVRd0FBQUFCQ1BuMEY4dXl2dit3Wkt5RmFQeHZwYXUyNDJPY0NWS3ZqUVQ0Q0I5NVdzZ0FBQUFFQUFBQUFqa1J4OENGUzRHdnNibUw0Tldha1plVUNWdit2Mm1SVXlpNG5KV3ErQlhjQUFBQUJWVk5FUXdBQUFBQkNQbjBGOHV5dnYrd1pLeUZhUHh2cGF1MjQyT2NDVkt2alFUNENCOTVXc2dBQUFBWUFBQUFBQUFBQUFFTHVaR1BNNU0waWlvWUNDVTlpS2RyeTNJSXhDek5hWU5XSXVPZ29zTlhmQUFBQUZWOFk1UHZNbVBJWUFBQUFBQUFMNVRFQUFBRjRBQUFCTkFBQUFBQUFBNWNPQUFBQUFBPT0iLCJzaW11bGF0aW9uUmVzdWx0Ijp7ImF1dGgiOlsiQUFBQUFRQUFBQUFBQUFBQVF1NWtZOHprelNLS2hnSUpUMklwMnZMY2dqRUxNMXBnMVlpNDZDaXcxZDlmR09UN3pKanlHQUFBQUFBQUFBQUJBQUFBQUFBQUFBRlFSYzFld0hLYWRvL1ZyUUpRV0ZMZlR3S056b01PV3NVaUNicElTRHN2QVFBQUFBaDBjbUZ1YzJabGNnQUFBQU1BQUFBU0FBQUFBQUFBQUFCQzdtUmp6T1ROSW9xR0FnbFBZaW5hOHR5Q01Rc3pXbURWaUxqb0tMRFYzd0FBQUJJQUFBQUFBQUFBQUk1RWNmQWhVdUJyN0c1aStEVm1wR1hsQWxiL3I5cGtWTW91SnlWcXZnVjNBQUFBQ2dBQUFBQUFBQUFBQUFBQUFBQUFKeEFBQUFBQSJdLCJyZXR2YWwiOiJBQUFBQVE9PSJ9LCJzaW11bGF0aW9uVHJhbnNhY3Rpb25EYXRhIjoiQUFBQUFBQUFBQUlBQUFBQUFBQUFBRUx1WkdQTTVNMGlpb1lDQ1U5aUtkcnkzSUl4Q3pOYVlOV0l1T2dvc05YZkFBQUFCZ0FBQUFGUVJjMWV3SEthZG8vVnJRSlFXRkxmVHdLTnpvTU9Xc1VpQ2JwSVNEc3ZBUUFBQUJRQUFBQUJBQUFBQXdBQUFBRUFBQUFBUXU1a1k4emt6U0tLaGdJSlQySXAydkxjZ2pFTE0xcGcxWWk0NkNpdzFkOEFBQUFCVlZORVF3QUFBQUJDUG4wRjh1eXZ2K3daS3lGYVB4dnBhdTI0Mk9jQ1ZLdmpRVDRDQjk1V3NnQUFBQUVBQUFBQWprUng4Q0ZTNEd2c2JtTDROV2FrWmVVQ1Z2K3YybVJVeWk0bkpXcStCWGNBQUFBQlZWTkVRd0FBQUFCQ1BuMEY4dXl2dit3Wkt5RmFQeHZwYXUyNDJPY0NWS3ZqUVQ0Q0I5NVdzZ0FBQUFZQUFBQUFBQUFBQUVMdVpHUE01TTBpaW9ZQ0NVOWlLZHJ5M0lJeEN6TmFZTldJdU9nb3NOWGZBQUFBRlY4WTVQdk1tUElZQUFBQUFBQUw1VEVBQUFGNEFBQUJOQUFBQUFBQUE1Y08ifQ==";
  const { tx: mockTransactionXDR } = JSON.parse(
    Buffer.from(signedTxJson, "base64").toString("utf8"),
  );

  beforeAll(async () => {
    vi.mocked(stellarUtils.getNetworkPassphrase).mockReturnValue(StellarNetworks.TESTNET);
    vi.mocked(stellarUtils.getRpcUrl).mockReturnValue("https://soroban-testnet.stellar.org");

    validPayload = {
      x402Version: 2,
      resource: {
        url: "https://example.com/resource",
        description: "Test payment",
        mimeType: "application/json",
      },
      accepted: validRequirements,
      payload: {
        transaction: mockTransactionXDR,
      },
    };

    mockSignedTxXdr = mockTransactionXDR;
  });

  beforeEach(() => {
    mockServer = {
      getAccount: vi.fn().mockImplementation(async addr => new Account(addr, "100")),
      sendTransaction: vi.fn().mockResolvedValue({
        status: "PENDING",
        hash: "test-tx-hash-fee-bump",
      } as Api.SendTransactionResponse),
      getTransaction: vi
        .fn()
        .mockResolvedValue({ status: "SUCCESS" } as Api.GetTransactionResponse),
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 100000 }),
      simulateTransaction: vi.fn().mockResolvedValue({
        id: "test",
        latestLedger: 123,
        events: [],
        _parsed: true,
        transactionData: new SorobanDataBuilder(),
        minResourceFee: "100",
        cost: { cpuInsns: "0", memBytes: "0" },
        results: [],
      } as Api.SimulateTransactionSuccessResponse),
    } as unknown as rpc.Server;

    vi.clearAllMocks();

    vi.mocked(stellarUtils.getRpcClient).mockReturnValue(mockServer);
    vi.mocked(stellarUtils.getNetworkPassphrase).mockReturnValue(StellarNetworks.TESTNET);
    vi.mocked(stellarUtils.getRpcUrl).mockReturnValue("https://soroban-testnet.stellar.org");

    // Mock signTransaction for all signers to return the mock signed XDR
    vi.spyOn(facilitatorSigner1, "signTransaction").mockResolvedValue({
      signedTxXdr: mockSignedTxXdr,
      error: undefined,
    });
    vi.spyOn(facilitatorSigner2, "signTransaction").mockResolvedValue({
      signedTxXdr: mockSignedTxXdr,
      error: undefined,
    });
  });

  it("should wrap inner tx in FeeBumpTransaction when feeBumpSigner is set", async () => {
    // Mock the fee bump signer to return a properly signed fee bump XDR
    const feeBumpSignSpy = vi
      .spyOn(feeBumpSigner, "signTransaction")
      .mockImplementation(async (txXdr, opts) => {
        // Verify the input is a fee bump transaction
        const parsed = TransactionBuilder.fromXdr(
          txXdr,
          opts?.networkPassphrase ?? StellarNetworks.TESTNET,
        );
        expect(parsed).toBeInstanceOf(FeeBumpTransaction);
        const fbTx = parsed as FeeBumpTransaction;
        expect(fbTx.feeSource).toBe(FEE_BUMP_PUBLIC);
        // Return the same XDR (mock — no real signature needed for send mock)
        return { signedTxXdr: txXdr, error: undefined };
      });

    const facilitator = new ExactStellarScheme([facilitatorSigner1], { feeBumpSigner });
    vi.spyOn(
      facilitator as unknown as { _verify: typeof facilitator.verify },
      "_verify",
    ).mockImplementation(async () => mockVerifySuccess());

    const result = await facilitator.settle(validPayload, validRequirements);

    expect(result.success).toBe(true);
    expect(result.transaction).toBe("test-tx-hash-fee-bump");
    // Inner tx signer called first
    expect(facilitatorSigner1.signTransaction).toHaveBeenCalledTimes(1);
    // Fee bump signer called second
    expect(feeBumpSignSpy).toHaveBeenCalledTimes(1);
    // The submitted transaction should be a FeeBumpTransaction
    const submitCall = vi.mocked(mockServer.sendTransaction).mock.calls[0][0];
    expect(submitCall).toBeInstanceOf(FeeBumpTransaction);
  });

  it("should bid the configured inclusion fee on the fee bump", async () => {
    vi.spyOn(feeBumpSigner, "signTransaction").mockImplementation(async txXdr => ({
      signedTxXdr: txXdr,
      error: undefined,
    }));
    const buildFeeBump = vi.spyOn(TransactionBuilder, "buildFeeBumpTransaction");

    const facilitator = new ExactStellarScheme([facilitatorSigner1], {
      feeBumpSigner,
      inclusionFeeStroops: 5_000,
    });
    vi.spyOn(
      facilitator as unknown as { _verify: typeof facilitator.verify },
      "_verify",
    ).mockImplementation(async () => mockVerifySuccess());

    const result = await facilitator.settle(validPayload, validRequirements);

    expect(result.success).toBe(true);
    expect(buildFeeBump.mock.calls[0][1]).toBe("5000");
    buildFeeBump.mockRestore();
  });

  it("should return error when fee bump signing fails", async () => {
    vi.spyOn(feeBumpSigner, "signTransaction").mockResolvedValue({
      signedTxXdr: "",
      error: { code: 1, message: "Fee bump signing failed" },
    });

    const facilitator = new ExactStellarScheme([facilitatorSigner1], { feeBumpSigner });
    vi.spyOn(
      facilitator as unknown as { _verify: typeof facilitator.verify },
      "_verify",
    ).mockImplementation(async () => mockVerifySuccess());

    const result = await facilitator.settle(validPayload, validRequirements);

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("settle_exact_stellar_fee_bump_signing_failed");
    expect(result.payer).toBe(CLIENT_PUBLIC);
    // Inner tx signing should have succeeded
    expect(facilitatorSigner1.signTransaction).toHaveBeenCalledTimes(1);
    // Transaction should not have been submitted
    expect(mockServer.sendTransaction).not.toHaveBeenCalled();
  });

  it("should not use fee bump when feeBumpSigner is not set", async () => {
    const facilitator = new ExactStellarScheme([facilitatorSigner1]);
    vi.spyOn(
      facilitator as unknown as { _verify: typeof facilitator.verify },
      "_verify",
    ).mockImplementation(async () => mockVerifySuccess());

    const result = await facilitator.settle(validPayload, validRequirements);

    expect(result.success).toBe(true);
    // The submitted transaction should be a regular Transaction, not FeeBumpTransaction
    const submitCall = vi.mocked(mockServer.sendTransaction).mock.calls[0][0];
    expect(submitCall).not.toBeInstanceOf(FeeBumpTransaction);
  });

  it("should use round-robin signer for inner tx while fee bump signer pays fees", async () => {
    vi.spyOn(feeBumpSigner, "signTransaction").mockImplementation(async txXdr => {
      return { signedTxXdr: txXdr, error: undefined };
    });

    const facilitator = new ExactStellarScheme([facilitatorSigner1, facilitatorSigner2], {
      feeBumpSigner,
    });
    vi.spyOn(
      facilitator as unknown as { _verify: typeof facilitator.verify },
      "_verify",
    ).mockImplementation(async () => mockVerifySuccess());

    // First settle — should use signer1 for inner tx
    await facilitator.settle(validPayload, validRequirements);
    expect(mockServer.getAccount).toHaveBeenLastCalledWith(facilitatorSigner1.address);

    // Second settle — should use signer2 for inner tx (round robin)
    await facilitator.settle(validPayload, validRequirements);
    expect(mockServer.getAccount).toHaveBeenLastCalledWith(facilitatorSigner2.address);

    // Fee bump signer should have been called for both settlements
    expect(feeBumpSigner.signTransaction).toHaveBeenCalledTimes(2);
  });
});

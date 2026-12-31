import { describe, it, expect } from "vitest";
import { x402Facilitator } from "../../../src/facilitator/x402Facilitator";
import { SchemeNetworkFacilitator, FacilitatorContext } from "../../../src/types/mechanisms";
import { PaymentPayload, PaymentRequirements } from "../../../src/types/payments";
import { VerifyResponse, SettleResponse } from "../../../src/types/facilitator";
import { Network } from "../../../src/types";
import { buildPaymentPayload, buildPaymentRequirements } from "../../mocks";

// Mock facilitator implementation
/**
 *
 */
class TestFacilitator implements SchemeNetworkFacilitator {
  public readonly scheme: string;
  public verifyCalls: Array<{ payload: PaymentPayload; requirements: PaymentRequirements }> = [];
  public settleCalls: Array<{ payload: PaymentPayload; requirements: PaymentRequirements }> = [];

  /**
   *
   * @param scheme
   * @param verifyResponse
   * @param settleResponse
   */
  constructor(
    scheme: string,
    private verifyResponse: VerifyResponse | Error = { isValid: true },
    private settleResponse: SettleResponse | Error = {
      success: true,
      transaction: "0xTestTx",
      network: "test:network",
    },
  ) {
    this.scheme = scheme;
  }

  getExtra(_: string): Record<string, unknown> | undefined {
    return undefined;
  }

  /**
   *
   * @param payload
   * @param requirements
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    this.verifyCalls.push({ payload, requirements });
    if (this.verifyResponse instanceof Error) {
      throw this.verifyResponse;
    }
    return this.verifyResponse;
  }

  /**
   *
   * @param payload
   * @param requirements
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    this.settleCalls.push({ payload, requirements });
    if (this.settleResponse instanceof Error) {
      throw this.settleResponse;
    }
    return this.settleResponse;
  }
}

describe("x402Facilitator", () => {
  describe("Construction", () => {
    it("should create empty instance", () => {
      const facilitator = new x402Facilitator();

      expect(facilitator).toBeDefined();
      expect(facilitator.getExtensions()).toEqual([]);
    });
  });

  describe("register", () => {
    it("should register scheme for current version (v2)", () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("test-scheme");

      const result = facilitator.register("test:network" as Network, testFacilitator);

      expect(result).toBe(facilitator); // Chaining
    });

    it("should return this for chaining", () => {
      const facilitator = new x402Facilitator();
      const scheme1 = new TestFacilitator("scheme1");
      const scheme2 = new TestFacilitator("scheme2");

      const result = facilitator
        .register("network1" as Network, scheme1)
        .register("network2" as Network, scheme2);

      expect(result).toBe(facilitator);
    });

    it("should support multiple schemes per network", () => {
      const facilitator = new x402Facilitator();
      const exactFacilitator = new TestFacilitator("exact");
      const intentFacilitator = new TestFacilitator("intent");

      facilitator
        .register("eip155:8453" as Network, exactFacilitator)
        .register("eip155:8453" as Network, intentFacilitator);

      // Should be able to verify with both schemes
      const payload1 = buildPaymentPayload({ x402Version: 2 });
      const req1 = buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network });

      const payload2 = buildPaymentPayload({ x402Version: 2 });
      const req2 = buildPaymentRequirements({
        scheme: "intent",
        network: "eip155:8453" as Network,
      });

      expect(() => facilitator.verify(payload1, req1)).not.toThrow();
      expect(() => facilitator.verify(payload2, req2)).not.toThrow();
    });

    it("should support same scheme on multiple networks", () => {
      const facilitator = new x402Facilitator();
      const evmFacilitator = new TestFacilitator("exact");
      const svmFacilitator = new TestFacilitator("exact");

      facilitator
        .register("eip155:8453" as Network, evmFacilitator)
        .register("solana:mainnet" as Network, svmFacilitator);

      const payload1 = buildPaymentPayload({ x402Version: 2 });
      const req1 = buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network });

      const payload2 = buildPaymentPayload({ x402Version: 2 });
      const req2 = buildPaymentRequirements({
        scheme: "exact",
        network: "solana:mainnet" as Network,
      });

      expect(() => facilitator.verify(payload1, req1)).not.toThrow();
      expect(() => facilitator.verify(payload2, req2)).not.toThrow();
    });
  });

  describe("registerV1", () => {
    it("should register scheme for v1", () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("test-scheme");

      const result = facilitator.registerV1("test-network" as Network, testFacilitator);

      expect(result).toBe(facilitator);
    });

    it("should handle v1 payment payloads", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.registerV1("base-sepolia" as Network, testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 1 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "base-sepolia" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result.isValid).toBe(true);
      expect(testFacilitator.verifyCalls.length).toBe(1);
    });
  });

  describe("Extensions", () => {
    it("should register extension", () => {
      const facilitator = new x402Facilitator();

      const result = facilitator.registerExtension({ key: "bazaar" });

      expect(result).toBe(facilitator);
      expect(facilitator.getExtensions()).toEqual(["bazaar"]);
    });

    it("should register multiple extensions", () => {
      const facilitator = new x402Facilitator();

      facilitator.registerExtension({ key: "bazaar" }).registerExtension({ key: "sign_in_with_x" });

      expect(facilitator.getExtensions()).toEqual(["bazaar", "sign_in_with_x"]);
    });

    it("should not duplicate extensions", () => {
      const facilitator = new x402Facilitator();

      facilitator
        .registerExtension({ key: "bazaar" })
        .registerExtension({ key: "bazaar" })
        .registerExtension({ key: "bazaar" });

      expect(facilitator.getExtensions()).toEqual(["bazaar"]);
    });

    it("should return copy of extensions array", () => {
      const facilitator = new x402Facilitator();
      facilitator.registerExtension({ key: "bazaar" });

      const extensions = facilitator.getExtensions();
      extensions.push("modified");

      expect(facilitator.getExtensions()).toEqual(["bazaar"]);
    });

    it("should return empty array if no extensions registered", () => {
      const facilitator = new x402Facilitator();

      expect(facilitator.getExtensions()).toEqual([]);
    });
  });

  describe("verify", () => {
    it("should delegate to registered scheme facilitator", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact", { isValid: true });

      facilitator.register(["eip155:8453" as Network], testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result.isValid).toBe(true);
      expect(testFacilitator.verifyCalls.length).toBe(1);
      expect(testFacilitator.verifyCalls[0].payload).toBe(payload);
      expect(testFacilitator.verifyCalls[0].requirements).toBe(requirements);
    });

    it("should use pattern matching for network", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      // Register with multiple EVM networks (will auto-derive eip155:* pattern)
      facilitator.register(["eip155:8453" as Network, "eip155:1" as Network], testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result.isValid).toBe(true);
      expect(testFacilitator.verifyCalls.length).toBe(1);
    });

    // Regression coverage for https://github.com/x402-foundation/x402/issues/3172:
    // a single register() call spanning more than one CAIP-2 namespace used
    // to derive a single pattern from networks[0]'s namespace only, so
    // every OTHER namespace involved got no wildcard coverage at all, not
    // even the one networks[0] belonged to (that namespace's "pattern"
    // was just a duplicate of the exact-match Set's own coverage of that
    // one network).
    it("keeps a namespace's own wildcard when it has multiple networks but is mixed with another namespace", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      // Two stellar networks (enough for derivePattern to justify a
      // "stellar:*" wildcard on its own, same as the single-namespace
      // "should use pattern matching for network" test above) PLUS one
      // eip155 network, all in a single register() call. Previously,
      // mixing in even one other-namespace network collapsed wildcard
      // derivation entirely: uniqueNamespaces.size !== 1, so the whole
      // call fell back to "use networks[0] for exact matching",
      // discarding the wildcard "stellar:*" would otherwise have
      // earned on its own.
      facilitator.register(
        ["stellar:testnet" as Network, "stellar:futurenet" as Network, "eip155:8453" as Network],
        testFacilitator,
      );

      // Unlisted stellar network: matched via the "stellar:*" wildcard,
      // previously lost the moment eip155:8453 joined the same call.
      const stellarResult = await facilitator.verify(
        buildPaymentPayload({ x402Version: 2 }),
        buildPaymentRequirements({ scheme: "exact", network: "stellar:pubnet" as Network }),
      );
      expect(stellarResult.isValid).toBe(true);

      // The explicitly-listed eip155 network still matches via the exact
      // Set, unaffected either way.
      const evmResult = await facilitator.verify(
        buildPaymentPayload({ x402Version: 2 }),
        buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
      );
      expect(evmResult.isValid).toBe(true);

      // eip155 only ever had ONE network registered here, so (same rule
      // as any single-network namespace, mixed registration or not)
      // it earns no wildcard of its own: an unlisted eip155 network must
      // still fail closed, not be swept in by stellar's wildcard.
      const unlistedEvmResult = await facilitator.verify(
        buildPaymentPayload({ x402Version: 2 }),
        buildPaymentRequirements({ scheme: "exact", network: "eip155:11155111" as Network }),
      );
      expect(unlistedEvmResult).toMatchObject({
        isValid: false,
        invalidReason: "unsupported_scheme",
      });

      // A namespace never registered at all must still fail closed too.
      const unknownNamespaceResult = await facilitator.verify(
        buildPaymentPayload({ x402Version: 2 }),
        buildPaymentRequirements({ scheme: "exact", network: "solana:mainnet" as Network }),
      );
      expect(unknownNamespaceResult).toMatchObject({
        isValid: false,
        invalidReason: "unsupported_scheme",
      });
    });

    it("derives independent wildcards for two namespaces registered together, each with multiple networks", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.register(
        [
          "stellar:testnet" as Network,
          "stellar:futurenet" as Network,
          "eip155:8453" as Network,
          "eip155:1" as Network,
        ],
        testFacilitator,
      );

      // Both namespaces have enough representatives to derive their own
      // wildcard; both must work independently in the same registration.
      const stellarResult = await facilitator.verify(
        buildPaymentPayload({ x402Version: 2 }),
        buildPaymentRequirements({ scheme: "exact", network: "stellar:pubnet" as Network }),
      );
      expect(stellarResult.isValid).toBe(true);

      const evmResult = await facilitator.verify(
        buildPaymentPayload({ x402Version: 2 }),
        buildPaymentRequirements({ scheme: "exact", network: "eip155:11155111" as Network }),
      );
      expect(evmResult.isValid).toBe(true);
      expect(testFacilitator.verifyCalls.length).toBe(2);
    });

    it("should not treat regex metacharacters in network namespaces as wildcards", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.register(["chain.v1:1" as Network, "chain.v1:2" as Network], testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "chainXv1:3" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result).toMatchObject({ isValid: false, invalidReason: "unsupported_scheme" });
      expect(testFacilitator.verifyCalls.length).toBe(0);
    });

    it("returns invalid_x402_version if only v1 is registered and the payload is v2", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.registerV1(["eip155:8453" as Network], testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result).toEqual({
        isValid: false,
        invalidReason: "invalid_x402_version",
        invalidMessage: "No facilitator registered for x402 version: 2",
      });
      expect(testFacilitator.verifyCalls.length).toBe(0);
    });

    it("returns invalid_x402_version for x402 version 3", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.register(["eip155:8453" as Network], testFacilitator);

      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });
      const payload = buildPaymentPayload({ x402Version: 3, accepted: requirements });

      const result = await facilitator.verify(payload, requirements);

      expect(result).toEqual({
        isValid: false,
        invalidReason: "invalid_x402_version",
        invalidMessage: "No facilitator registered for x402 version: 3",
      });
      expect(testFacilitator.verifyCalls.length).toBe(0);
    });

    it("routes by the requirements' scheme, not the payload's accepted scheme", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.register(["eip155:8453" as Network], testFacilitator);

      const payload = buildPaymentPayload({
        accepted: buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
      });
      const requirements = buildPaymentRequirements({
        scheme: "upto",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result).toEqual({
        isValid: false,
        invalidReason: "unsupported_scheme",
        invalidMessage:
          "No facilitator registered for x402 version: 2, scheme: upto and network: eip155:8453",
      });
      expect(testFacilitator.verifyCalls.length).toBe(0);
    });

    it("returns unsupported_scheme if no facilitator registered for network/scheme", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.register(["eip155:8453" as Network], testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "solana:mainnet" as Network, // Different network
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result).toEqual({
        isValid: false,
        invalidReason: "unsupported_scheme",
        invalidMessage:
          "No facilitator registered for x402 version: 2, scheme: exact and network: solana:mainnet",
      });
      expect(testFacilitator.verifyCalls.length).toBe(0);
    });

    it("should propagate errors from scheme facilitator", async () => {
      const facilitator = new x402Facilitator();
      const errorFacilitator = new TestFacilitator(
        "exact",
        new Error("Verification failed: invalid signature"),
      );

      facilitator.register("eip155:8453" as Network, errorFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      await expect(async () => await facilitator.verify(payload, requirements)).rejects.toThrow(
        "Verification failed: invalid signature",
      );
    });
  });

  describe("settle", () => {
    it("should delegate to registered scheme facilitator", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact", undefined, {
        success: true,
        transaction: "0xTestTx",
        network: "eip155:8453",
      });

      facilitator.register(["eip155:8453" as Network], testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.settle(payload, requirements);

      expect(result.success).toBe(true);
      expect(testFacilitator.settleCalls.length).toBe(1);
      expect(testFacilitator.settleCalls[0].payload).toBe(payload);
      expect(testFacilitator.settleCalls[0].requirements).toBe(requirements);
    });

    it("should use pattern matching for network", async () => {
      const facilitator = new x402Facilitator();
      const testFacilitator = new TestFacilitator("exact");

      facilitator.register("solana:*" as Network, testFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" as Network,
      });

      const result = await facilitator.settle(payload, requirements);

      expect(result.success).toBe(true);
      expect(testFacilitator.settleCalls.length).toBe(1);
    });

    it("returns invalid_x402_version if no facilitator registered for version", async () => {
      const facilitator = new x402Facilitator();

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.settle(payload, requirements);

      expect(result).toEqual({
        success: false,
        errorReason: "invalid_x402_version",
        errorMessage: "No facilitator registered for x402 version: 2",
        transaction: "",
        network: "eip155:8453",
      });
    });

    it("returns unsupported_scheme if the scheme and network are registered but not together", async () => {
      const facilitator = new x402Facilitator();
      const exactFacilitator = new TestFacilitator("exact");
      const uptoFacilitator = new TestFacilitator("upto");

      facilitator.register(["eip155:8453" as Network], exactFacilitator);
      facilitator.register(["eip155:84532" as Network], uptoFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:84532" as Network,
      });

      const result = await facilitator.settle(payload, requirements);

      expect(result).toEqual({
        success: false,
        errorReason: "unsupported_scheme",
        errorMessage:
          "No facilitator registered for x402 version: 2, scheme: exact and network: eip155:84532",
        transaction: "",
        network: "eip155:84532",
      });
      expect(exactFacilitator.settleCalls.length).toBe(0);
      expect(uptoFacilitator.settleCalls.length).toBe(0);
    });

    it("should propagate errors from scheme facilitator", async () => {
      const facilitator = new x402Facilitator();
      const errorFacilitator = new TestFacilitator(
        "exact",
        undefined,
        new Error("Settlement failed: insufficient funds"),
      );

      facilitator.register("eip155:8453" as Network, errorFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      await expect(async () => await facilitator.settle(payload, requirements)).rejects.toThrow(
        "Settlement failed: insufficient funds",
      );
    });
  });

  describe("Version support", () => {
    it("should handle v1 and v2 separately", async () => {
      const facilitator = new x402Facilitator();
      const v1Facilitator = new TestFacilitator("exact", { isValid: true });
      const v2Facilitator = new TestFacilitator("exact", { isValid: true });

      facilitator.registerV1("eip155:8453" as Network, v1Facilitator);
      facilitator.register("eip155:8453" as Network, v2Facilitator);

      const v1Payload = buildPaymentPayload({ x402Version: 1 });
      const v2Payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const v1Result = await facilitator.verify(v1Payload, requirements);
      const v2Result = await facilitator.verify(v2Payload, requirements);

      expect(v1Result.isValid).toBe(true);
      expect(v2Result.isValid).toBe(true);
    });
  });

  describe("FacilitatorContext", () => {
    it("passes registered extensions to scheme verify and settle", async () => {
      const facilitator = new x402Facilitator();
      const extension = { key: "bazaar", catalogItem: { name: "Bazaar" } };
      facilitator.registerExtension(extension);

      class ContextCapturingFacilitator implements SchemeNetworkFacilitator {
        readonly scheme = "exact";
        verifyContextExtension: unknown;
        settleContextExtension: unknown;

        getExtra(_: string): Record<string, unknown> | undefined {
          return undefined;
        }

        async verify(
          _payload: PaymentPayload,
          _requirements: PaymentRequirements,
          context?: FacilitatorContext,
        ): Promise<VerifyResponse> {
          this.verifyContextExtension = context?.getExtension("bazaar");
          return { isValid: true };
        }

        async settle(
          _payload: PaymentPayload,
          _requirements: PaymentRequirements,
          context?: FacilitatorContext,
        ): Promise<SettleResponse> {
          this.settleContextExtension = context?.getExtension("bazaar");
          return {
            success: true,
            transaction: "0xCtx",
            network: "eip155:8453",
          };
        }
      }

      const schemeFacilitator = new ContextCapturingFacilitator();
      facilitator.register("eip155:8453" as Network, schemeFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      await facilitator.verify(payload, requirements);
      await facilitator.settle(payload, requirements);

      expect(schemeFacilitator.verifyContextExtension).toBe(extension);
      expect(schemeFacilitator.settleContextExtension).toBe(extension);
    });
  });

  describe("Network pattern matching", () => {
    it("does not derive a wildcard pattern when registered networks span namespaces", async () => {
      const facilitator = new x402Facilitator();
      const mixedFacilitator = new TestFacilitator("exact");

      facilitator.register(
        ["eip155:8453" as Network, "solana:mainnet" as Network],
        mixedFacilitator,
      );

      const payload = buildPaymentPayload({ x402Version: 2 });

      await facilitator.verify(
        payload,
        buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
      );
      expect(mixedFacilitator.verifyCalls).toHaveLength(1);

      mixedFacilitator.verifyCalls.length = 0;

      const result = await facilitator.verify(
        payload,
        buildPaymentRequirements({ scheme: "exact", network: "eip155:1" as Network }),
      );
      expect(result).toMatchObject({ isValid: false, invalidReason: "unsupported_scheme" });
      expect(mixedFacilitator.verifyCalls).toHaveLength(0);
    });

    it("should prefer exact match over pattern", async () => {
      const facilitator = new x402Facilitator();
      const exactFacilitator = new TestFacilitator("exact", { isValid: true });
      const patternFacilitator = new TestFacilitator("exact", { isValid: true });

      facilitator.register("eip155:8453" as Network, exactFacilitator);
      facilitator.register("eip155:*" as Network, patternFacilitator);

      const payload = buildPaymentPayload({ x402Version: 2 });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await facilitator.verify(payload, requirements);

      expect(result.isValid).toBe(true);
      expect(exactFacilitator.verifyCalls.length).toBe(1);
      expect(patternFacilitator.verifyCalls.length).toBe(0);
    });

    it("advertises each network once in getSupported() for a mixed-namespace registration", async () => {
      // Regression for the bug reported on #3215: registering one
      // facilitator across two CAIP-2 namespaces (stellar + eip155) in a
      // single call used to store the full, mixed-namespace network set on
      // BOTH per-namespace SchemeData entries, so getSupported() walked
      // every network once per namespace entry and advertised it twice (or
      // once per namespace involved, generally).
      class MultiFamilyFacilitator implements SchemeNetworkFacilitator {
        readonly scheme = "exact";
        readonly caipFamily = "mixed:*";

        getExtra(): undefined {
          return undefined;
        }

        getSigners(): string[] {
          return ["0xSigner"];
        }

        async verify(): Promise<VerifyResponse> {
          return { isValid: true };
        }

        async settle(): Promise<SettleResponse> {
          return { success: true, transaction: "0xTestTx", network: "test:network" };
        }
      }

      const facilitator = new x402Facilitator();
      const mixedFacilitator = new MultiFamilyFacilitator();

      facilitator.register(
        ["stellar:testnet", "stellar:pubnet", "eip155:8453"] as Network[],
        mixedFacilitator,
      );

      const { kinds } = facilitator.getSupported();

      expect(kinds).toHaveLength(3);
      const networksSeen = kinds.map(kind => kind.network);
      expect(new Set(networksSeen).size).toBe(3);
      expect(networksSeen.sort()).toEqual(["eip155:8453", "stellar:pubnet", "stellar:testnet"]);

      // Exact match must still resolve correctly for both namespaces: each
      // network is only ever stored on its own namespace's entry now, not
      // duplicated across namespace entries like the shared `networks` set
      // used to.
      const stellarPayload = buildPaymentPayload({ x402Version: 2 });
      const stellarRequirements = buildPaymentRequirements({
        scheme: "exact",
        network: "stellar:testnet" as Network,
      });
      await facilitator.verify(stellarPayload, stellarRequirements);

      const evmPayload = buildPaymentPayload({ x402Version: 2 });
      const evmRequirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });
      await facilitator.verify(evmPayload, evmRequirements);
    });
  });
});

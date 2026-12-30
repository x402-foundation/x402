import { describe, it, expect, vi } from "vitest";
import {
  AuthCaptureEvmScheme,
  InMemoryAuthorizedPaymentStorage,
} from "../../../src/auth-capture/server/index";
import {
  AUTH_CAPTURE_ESCROW_ADDRESS,
  AUTH_CAPTURE_ESCROW_V1_0_ADDRESS,
  CAPTURE_TYPES_V1_0,
  EIP3009_TOKEN_COLLECTOR_ADDRESS,
} from "../../../src/auth-capture/constants";
import * as Errors from "../../../src/auth-capture/errors";
import type { FacilitatorClient } from "@x402/core/server";
import { DEFAULT_ASSETS } from "../../../src/defaultAssets";
import { zeroAddress } from "viem";
import type { AuthorizedPayment } from "../../../src/auth-capture/server/storage";

const BASE_SEPOLIA = DEFAULT_ASSETS["eip155:84532"]![0]!;
const BASE_SEPOLIA_USDC = BASE_SEPOLIA.asset;
const BASE_MAINNET = DEFAULT_ASSETS["eip155:8453"]![0]!;

describe("AuthCaptureEvmScheme", () => {
  describe("parsePrice", () => {
    it("should parse dollar amounts with default decimals (6 for USDC)", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("$1.00", "eip155:84532");

      expect(result.amount).toBe("1000000");
      expect(result.asset).toBe(BASE_SEPOLIA_USDC);
      expect(result.extra).toEqual({ name: BASE_SEPOLIA.name, version: BASE_SEPOLIA.version });
    });

    it("should parse amounts without dollar sign", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("0.50", "eip155:84532");

      expect(result.amount).toBe("500000");
      expect(result.extra).toEqual({ name: BASE_SEPOLIA.name, version: BASE_SEPOLIA.version });
    });

    it("should parse small amounts correctly", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("$0.01", "eip155:84532");

      expect(result.amount).toBe("10000");
    });

    it("should parse large amounts correctly", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("$1000.00", "eip155:84532");

      expect(result.amount).toBe("1000000000");
    });

    it("should reject thousands separators, matching core parseMoney", async () => {
      const scheme = new AuthCaptureEvmScheme();

      await expect(scheme.parsePrice("$1,000.50", "eip155:84532")).rejects.toThrow(
        "Invalid money format",
      );
    });

    it("should resolve a ticker-suffixed price against the network's default assets", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("1.00 USDC", "eip155:84532");

      expect(result.amount).toBe("1000000");
      expect(result.asset).toBe(BASE_SEPOLIA_USDC);
    });

    it("should throw for a ticker with no default asset on the network", async () => {
      const scheme = new AuthCaptureEvmScheme();

      await expect(scheme.parsePrice("1.00 NOPE", "eip155:84532")).rejects.toThrow(
        "No NOPE default asset configured for network eip155:84532",
      );
    });
    it("should handle zero amounts", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("$0.00", "eip155:84532");

      expect(result.amount).toBe("0");
    });

    it("should accept numeric price", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice(0.01, "eip155:84532");

      expect(result.amount).toBe("10000");
      expect(result.asset).toBe(BASE_SEPOLIA_USDC);
      expect(result.extra).toEqual({ name: BASE_SEPOLIA.name, version: BASE_SEPOLIA.version });
    });

    it("should return extra with name and version for Base mainnet", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice("$1.00", "eip155:8453");

      expect(result.extra).toEqual({ name: BASE_MAINNET.name, version: BASE_MAINNET.version });
    });

    it("should pass through AssetAmount objects with extra", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice(
        { asset: "0xCustomToken", amount: "42000", extra: { name: "Custom", version: "1" } },
        "eip155:84532",
      );

      expect(result.amount).toBe("42000");
      expect(result.asset).toBe("0xCustomToken");
      expect(result.extra).toEqual({ name: "Custom", version: "1" });
    });

    it("should pass through AssetAmount objects without extra", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.parsePrice(
        { asset: "0xCustomToken", amount: "42000" },
        "eip155:84532",
      );

      expect(result.amount).toBe("42000");
      expect(result.asset).toBe("0xCustomToken");
      expect(result.extra).toEqual({});
    });

    it("should throw when AssetAmount has no asset", async () => {
      const scheme = new AuthCaptureEvmScheme();
      await expect(
        scheme.parsePrice({ asset: "", amount: "42000" }, "eip155:84532"),
      ).rejects.toThrow("Asset address must be specified");
    });

    it("should throw for unsupported network", async () => {
      const scheme = new AuthCaptureEvmScheme();
      await expect(scheme.parsePrice("$1.00", "eip155:99999")).rejects.toThrow(
        "No default asset configured for network",
      );
    });

    it("should propagate assetTransferMethod from default-asset table for permit2 chains", async () => {
      // Mezo testnet defaults to mUSD which uses permit2 and supports EIP-2612,
      // so name/version remain (for the EIP-2612 sig) and assetTransferMethod is propagated.
      const scheme = new AuthCaptureEvmScheme();
      const mezo = DEFAULT_ASSETS["eip155:31611"]![0]!;
      const result = await scheme.parsePrice("$1.00", "eip155:31611");

      expect(result.asset).toBe(mezo.asset);
      expect(result.extra).toMatchObject({
        assetTransferMethod: mezo.assetTransferMethod,
        name: mezo.name,
        version: mezo.version,
      });
    });
  });

  describe("registerMoneyParser", () => {
    it("should use custom parser when it returns a result", async () => {
      const scheme = new AuthCaptureEvmScheme();
      scheme.registerMoneyParser(async (amount, _network) => ({
        asset: "0xCustomToken",
        amount: String(amount * 1e18),
        extra: { name: "Custom", version: "1" },
      }));

      const result = await scheme.parsePrice("$1.00", "eip155:84532");

      expect(result.asset).toBe("0xCustomToken");
      expect(result.amount).toBe(String(1e18));
      expect(result.extra).toEqual({ name: "Custom", version: "1" });
    });

    it("should fall through to default when custom parser returns null", async () => {
      const scheme = new AuthCaptureEvmScheme();
      scheme.registerMoneyParser(async () => null);

      const result = await scheme.parsePrice("$1.00", "eip155:84532");

      expect(result.asset).toBe(BASE_SEPOLIA_USDC);
      expect(result.amount).toBe("1000000");
      expect(result.extra).toEqual({ name: BASE_SEPOLIA.name, version: BASE_SEPOLIA.version });
    });

    it("should try parsers in registration order", async () => {
      const scheme = new AuthCaptureEvmScheme();
      scheme.registerMoneyParser(async () => null);
      scheme.registerMoneyParser(async (amount, _network) => ({
        asset: "0xSecondParser",
        amount: String(amount * 100),
        extra: {},
      }));

      const result = await scheme.parsePrice("$1.00", "eip155:84532");

      expect(result.asset).toBe("0xSecondParser");
      expect(result.amount).toBe("100");
    });
  });

  describe("enhancePaymentRequirements", () => {
    // A complete `extra` carrying every field `isAuthCaptureExtra` requires.
    // Use this in tests that aren't exercising the fail-fast validation path,
    // so the assertion against missing-field rejection doesn't fire and the
    // test can focus on whatever behavior it's actually trying to cover.
    // Passing `undefined` for a key removes it (vs. spreading, which would
    // leave a `key: undefined` entry that overrides supportedKind on merge).
    const completeExtra = (overrides: Record<string, unknown> = {}) => {
      const out: Record<string, unknown> = {
        captureAuthorizer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        captureDeadlineSeconds: 30 * 86400,
        refundDeadlineSeconds: 60 * 86400,
        feeRecipient: "0x0000000000000000000000000000000000000000",
        minFeeBps: 0,
        maxFeeBps: 100,
        name: "USDC",
        version: "2",
        captureMode: "deferred",
        receiverAuthorizer: zeroAddress,
      };
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete out[k];
        else out[k] = v;
      }
      return out;
    };

    const baseRequirements = {
      scheme: "auth-capture",
      network: "eip155:84532" as const,
      amount: "1000000",
      asset: BASE_SEPOLIA_USDC,
      payTo: "0x1234567890123456789012345678901234567890",
      maxTimeoutSeconds: 300,
      extra: completeExtra(),
    };

    it("should merge extra fields from supportedKind", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: {
          fromSupported1: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          fromSupported2: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      };

      const result = await scheme.enhancePaymentRequirements(baseRequirements, supportedKind, []);

      expect(result.extra).toMatchObject({
        fromSupported1: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        fromSupported2: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      });
    });

    it("should not mirror facilitator operators allowlist onto 402 extra", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: {
          operators: [{ address: "*", operatorType: "custom" }],
        },
      };

      const result = await scheme.enhancePaymentRequirements(baseRequirements, supportedKind, []);

      expect(result.extra).not.toHaveProperty("operators");
    });

    it("should preserve existing extra fields from requirements", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ customField: "custom-value" }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: { fromSupported: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      };

      const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

      expect(result.extra).toMatchObject({
        fromSupported: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        customField: "custom-value",
      });
    });

    it("should let requirements extra override supportedKind extra", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ sharedKey: "0xcccccccccccccccccccccccccccccccccccccccc" }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: { sharedKey: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      };

      const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

      expect(result.extra?.sharedKey).toBe("0xcccccccccccccccccccccccccccccccccccccccc");
    });

    it("should copy captureAuthorizer from supportedKind.extra for delegated routes", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureAuthorizer: undefined, operatorType: "delegated" }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: { captureAuthorizer: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      };

      const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

      expect(result.extra?.captureAuthorizer).toBe("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    });

    it("should throw when delegated captureAuthorizer is missing from route and supportedKind", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureAuthorizer: undefined, operatorType: "delegated" }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureAuthorizer/);
    });

    it("should not inherit facilitator-advertised captureAuthorizer on custom routes", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureAuthorizer: undefined, operatorType: "custom" }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: { captureAuthorizer: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/extra\.captureAuthorizer/);
    });

    it("should preserve all original requirement fields", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      const result = await scheme.enhancePaymentRequirements(baseRequirements, supportedKind, []);

      expect(result.scheme).toBe("auth-capture");
      expect(result.network).toBe("eip155:84532");
      expect(result.amount).toBe("1000000");
      expect(result.asset).toBe(BASE_SEPOLIA_USDC);
      expect(result.payTo).toBe("0x1234567890123456789012345678901234567890");
    });

    it("should convert a dotted amount for a default asset", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };
      const result = await scheme.enhancePaymentRequirements(
        { ...baseRequirements, amount: "0.01" },
        supportedKind,
        [],
      );

      expect(result.amount).toBe("10000");
    });

    it("should reject a dotted amount for a non-default asset", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      await expect(
        scheme.enhancePaymentRequirements(
          {
            ...baseRequirements,
            asset: "0x00000000000000000000000000000000000000aa",
            amount: "0.01",
          },
          supportedKind,
          [],
        ),
      ).rejects.toThrow("not a registered asset");
    });

    it("should declare captureDeadline and refundDeadline as dynamic extra fields", () => {
      const scheme = new AuthCaptureEvmScheme();
      expect(scheme.dynamicExtraFields).toEqual(["captureDeadline", "refundDeadline"]);
    });

    it("should convert captureDeadlineSeconds and refundDeadlineSeconds to absolute deadlines, stripping the offset keys", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadlineSeconds: 600,
          refundDeadlineSeconds: 1200,
        }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      const bucketStart = 1_700_000_040;
      vi.useFakeTimers();
      vi.setSystemTime(bucketStart * 1000);
      try {
        const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

        const captureDeadline = result.extra?.captureDeadline as number;
        const refundDeadline = result.extra?.refundDeadline as number;

        expect(captureDeadline).toBe(bucketStart + 600);
        expect(refundDeadline).toBe(bucketStart + 1200);

        expect(result.extra).not.toHaveProperty("captureDeadlineSeconds");
        expect(result.extra).not.toHaveProperty("refundDeadlineSeconds");
      } finally {
        vi.useRealTimers();
      }
    });

    it("should throw when mixing an absolute deadline with a relative offset", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      const reqs = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadline: 1700000000,
          captureDeadlineSeconds: undefined,
          refundDeadlineSeconds: 60,
        }),
      };
      await expect(scheme.enhancePaymentRequirements(reqs, supportedKind, [])).rejects.toThrow(
        /both absolute deadlines/,
      );
    });

    it("should throw when both absolute and relative deadline pairs are present", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadline: 1_700_000_000,
          refundDeadline: 1_800_000_000,
          captureDeadlineSeconds: 600,
          refundDeadlineSeconds: 1_200,
        }),
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/not a mix/);
    });

    it("should use absolute captureDeadline / refundDeadline when both are set without offsets", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadlineSeconds: undefined,
          refundDeadlineSeconds: undefined,
          captureDeadline: 1700000000,
          refundDeadline: 1800000000,
        }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

      expect(result.extra?.captureDeadline).toBe(1700000000);
      expect(result.extra?.refundDeadline).toBe(1800000000);
      expect(result.extra).not.toHaveProperty("captureDeadlineSeconds");
      expect(result.extra).not.toHaveProperty("refundDeadlineSeconds");
    });

    it("should keep relative deadlines stable across enhance calls within the same bucket", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadlineSeconds: 1,
          refundDeadlineSeconds: 2,
        }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      // Last two seconds of a 60s bucket. A wall-clock sleep here used to cross
      // the boundary and shift both deadlines by exactly one bucket.
      const bucketStart = 1_700_000_040;
      vi.useFakeTimers();
      vi.setSystemTime((bucketStart + 58) * 1000);
      try {
        const first = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);
        vi.setSystemTime((bucketStart + 59) * 1000);
        const second = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

        expect(first.extra?.captureDeadline).toBe(bucketStart + 1);
        expect(first.extra?.refundDeadline).toBe(bucketStart + 2);
        expect(second.extra?.captureDeadline).toBe(first.extra?.captureDeadline);
        expect(second.extra?.refundDeadline).toBe(first.extra?.refundDeadline);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should align relative deadlines to the offset bucket start", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadlineSeconds: 600,
          refundDeadlineSeconds: 1_200,
        }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      const bucketStart = 1_700_000_040;
      vi.useFakeTimers();
      vi.setSystemTime(bucketStart * 1000);
      try {
        const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

        expect(result.extra?.captureDeadline).toBe(bucketStart + 600);
        expect(result.extra?.refundDeadline).toBe(bucketStart + 1_200);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should throw on non-positive captureDeadlineSeconds", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureDeadlineSeconds: 0 }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureDeadlineSeconds/);
    });

    it("should throw on non-positive refundDeadlineSeconds", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ refundDeadlineSeconds: -1 }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/refundDeadlineSeconds/);
    });

    it("should throw on non-finite offset", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureDeadlineSeconds: Number.NaN }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureDeadlineSeconds/);
    });

    it("should throw on non-number offset", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureDeadlineSeconds: "30d" }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
      };

      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureDeadlineSeconds/);
    });

    it("should accept offsets from supportedKind.extra (facilitator-injected) when not set in requirements", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        // Drop the offsets from requirements so supportedKind's offsets are what gets used.
        extra: completeExtra({
          captureDeadlineSeconds: undefined,
          refundDeadlineSeconds: undefined,
        }),
      };
      const supportedKind = {
        x402Version: 2,
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        extra: {
          captureDeadlineSeconds: 600,
          refundDeadlineSeconds: 1200,
        },
      };

      const bucketStart = 1_700_000_040;
      vi.useFakeTimers();
      vi.setSystemTime(bucketStart * 1000);
      try {
        const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);

        const captureDeadline = result.extra?.captureDeadline as number;
        const refundDeadline = result.extra?.refundDeadline as number;

        expect(captureDeadline).toBe(bucketStart + 600);
        expect(refundDeadline).toBe(bucketStart + 1200);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("enhancePaymentRequirements - fail-fast field validation", () => {
    const completeExtra = (overrides: Record<string, unknown> = {}) => {
      const out: Record<string, unknown> = {
        captureAuthorizer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        captureDeadlineSeconds: 30 * 86400,
        refundDeadlineSeconds: 60 * 86400,
        feeRecipient: "0x0000000000000000000000000000000000000000",
        minFeeBps: 0,
        maxFeeBps: 100,
        name: "USDC",
        version: "2",
        captureMode: "deferred",
        receiverAuthorizer: zeroAddress,
      };
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete out[k];
        else out[k] = v;
      }
      return out;
    };

    const baseRequirements = {
      scheme: "auth-capture",
      network: "eip155:84532" as const,
      amount: "1000000",
      asset: BASE_SEPOLIA_USDC,
      payTo: "0x1234567890123456789012345678901234567890",
      maxTimeoutSeconds: 300,
    };

    const supportedKind = {
      x402Version: 2,
      scheme: "auth-capture",
      network: "eip155:84532" as const,
    };

    for (const field of ["feeRecipient", "minFeeBps", "maxFeeBps"] as const) {
      it(`should throw when extra.${field} is missing`, async () => {
        const scheme = new AuthCaptureEvmScheme();
        const requirements = {
          ...baseRequirements,
          extra: completeExtra({ [field]: undefined }),
        };
        await expect(
          scheme.enhancePaymentRequirements(requirements, supportedKind, []),
        ).rejects.toThrow(new RegExp(`extra\\.${field}`));
      });
    }

    it("should throw when extra.captureAuthorizer is missing for custom operatorType", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureAuthorizer: undefined, operatorType: "custom" }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/extra\.captureAuthorizer/);
    });

    it("should throw when neither captureDeadlineSeconds nor captureDeadline is provided", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadlineSeconds: undefined,
          refundDeadlineSeconds: undefined,
        }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/extra\.captureDeadline/);
    });

    it("should throw the mix error when only one relative deadline offset is set", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          refundDeadlineSeconds: undefined,
        }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/both absolute deadlines.*both relative offsets/);
    });

    it("should throw when captureAuthorizer is the wrong type", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureAuthorizer: 42 }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureAuthorizer/);
    });

    it("should include the path-to-fix hint in the deadline error message", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureDeadlineSeconds: undefined,
          refundDeadlineSeconds: undefined,
        }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureDeadlineSeconds.*captureDeadline/);
    });

    it("should not fail-fast on missing name (auto-populated by parsePrice for decimal pricing; wire-side rejection for AssetAmount path)", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ name: undefined }),
      };
      // Merchant uses decimal pricing → name is auto-populated by parsePrice → no need to throw here.
      // Merchant uses a custom AssetAmount and forgets name → facilitator catches with invalid_auth_capture_extra.
      // Either way enhance does not throw on missing name.
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).resolves.not.toThrow();
    });

    it("should not fail-fast on missing version (same rationale as name)", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ version: undefined }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).resolves.not.toThrow();
    });

    it("should throw when autoCapture is present", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ autoCapture: true }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/autoCapture/);
    });

    it("should derive receiverAuthorizer from the signer when the route omits it", async () => {
      const signerAddress = "0x1111111111111111111111111111111111111111" as `0x${string}`;
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: { address: signerAddress, signTypedData: vi.fn() },
      });
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureMode: undefined }),
      };
      const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);
      expect(result.extra?.receiverAuthorizer).toBe(signerAddress);
    });

    it("should let the signer win over a facilitator-advertised receiverAuthorizer", async () => {
      const signerAddress = "0x1111111111111111111111111111111111111111" as `0x${string}`;
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: { address: signerAddress, signTypedData: vi.fn() },
      });
      const result = await scheme.enhancePaymentRequirements(
        { ...baseRequirements, extra: completeExtra({ captureMode: "deferred" }) },
        {
          ...supportedKind,
          extra: { receiverAuthorizer: "0x9999999999999999999999999999999999999999" },
        },
        [],
      );
      expect(result.extra?.receiverAuthorizer).toBe(signerAddress);
    });

    it("should throw when the route sets a conflicting non-zero receiverAuthorizer", async () => {
      const signerAddress = "0x1111111111111111111111111111111111111111" as `0x${string}`;
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: { address: signerAddress, signTypedData: vi.fn() },
      });
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({
          captureMode: "deferred",
          receiverAuthorizer: "0x9999999999999999999999999999999999999999",
        }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/does not match the scheme's receiverAuthorizerSigner/);
    });

    it("should throw on escrow sync with an explicit zero receiverAuthorizer", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureMode: undefined }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/sync routes require a non-zero receiverAuthorizer/);
    });

    it("should throw when captureMode is set on an authorization route", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ paymentFlow: "authorization", captureMode: "sync" }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/captureMode/);
    });

    it("should throw on an authorization route without a receiver authorizer", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ paymentFlow: "authorization", captureMode: undefined }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/requires a non-zero receiverAuthorizer/);
    });

    it("should derive the required charge authorizer from the configured signer", async () => {
      const signerAddress = "0x1111111111111111111111111111111111111111" as `0x${string}`;
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: { address: signerAddress, signTypedData: vi.fn() },
      });
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ paymentFlow: "authorization", captureMode: undefined }),
      };
      const result = await scheme.enhancePaymentRequirements(requirements, supportedKind, []);
      expect(result.extra?.receiverAuthorizer).toBe(signerAddress);
    });

    it("should throw on escrow sync for a custom operator", async () => {
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: {
          address: "0x1111111111111111111111111111111111111111",
          signTypedData: vi.fn(),
        },
      });
      const requirements = {
        ...baseRequirements,
        extra: completeExtra({ captureMode: undefined, operatorType: "custom" }),
      };
      await expect(
        scheme.enhancePaymentRequirements(requirements, supportedKind, []),
      ).rejects.toThrow(/collect-only/);
    });

    it("should allow escrow deferred for a custom operator", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.enhancePaymentRequirements(
        { ...baseRequirements, extra: completeExtra({ operatorType: "custom" }) },
        supportedKind,
        [],
      );
      expect(result.extra?.captureMode).toBe("deferred");
      expect(result.extra?.operatorType).toBe("custom");
    });

    it("should write paymentFlow escrow onto extra for the default route", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const result = await scheme.enhancePaymentRequirements(
        { ...baseRequirements, extra: completeExtra() },
        supportedKind,
        [],
      );
      expect(result.extra?.paymentFlow).toBe("escrow");
      expect(result.extra?.captureMode).toBe("deferred");
    });
  });

  describe("enhancePaymentRequirements - receiver authorizer resolution", () => {
    const FACILITATOR_AUTHORIZER = "0x2222222222222222222222222222222222222222" as `0x${string}`;
    const SIGNER_ADDRESS = "0x1111111111111111111111111111111111111111" as `0x${string}`;
    const OTHER = "0x9999999999999999999999999999999999999999" as `0x${string}`;

    const route = (overrides: Record<string, unknown> = {}) => ({
      scheme: "auth-capture",
      network: "eip155:84532" as const,
      amount: "1000000",
      asset: BASE_SEPOLIA_USDC,
      payTo: "0x1234567890123456789012345678901234567890",
      maxTimeoutSeconds: 300,
      extra: {
        captureAuthorizer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        captureDeadlineSeconds: 3600,
        refundDeadlineSeconds: 7200,
        feeRecipient: zeroAddress,
        minFeeBps: 0,
        maxFeeBps: 0,
        name: "USDC",
        version: "2",
        ...overrides,
      },
    });
    const kind = (extra?: Record<string, unknown>) => ({
      x402Version: 2,
      scheme: "auth-capture",
      network: "eip155:84532" as const,
      extra,
    });
    const signerScheme = () =>
      new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: { address: SIGNER_ADDRESS, signTypedData: vi.fn() },
      });

    it("defaults an omitted route authorizer to the facilitator-advertised one", async () => {
      const result = await new AuthCaptureEvmScheme().enhancePaymentRequirements(
        route(),
        kind({ receiverAuthorizer: FACILITATOR_AUTHORIZER }),
        [],
      );
      expect(result.extra?.receiverAuthorizer).toBe(FACILITATOR_AUTHORIZER);
      expect(result.extra?.captureMode).toBe("sync");
    });

    it("accepts a route authorizer equal to the facilitator-advertised one", async () => {
      const result = await new AuthCaptureEvmScheme().enhancePaymentRequirements(
        route({ receiverAuthorizer: FACILITATOR_AUTHORIZER.toLowerCase() }),
        kind({ receiverAuthorizer: FACILITATOR_AUTHORIZER }),
        [],
      );
      expect(result.extra?.receiverAuthorizer).toBe(FACILITATOR_AUTHORIZER);
    });

    it("lets the scheme signer win over a facilitator-advertised authorizer", async () => {
      const result = await signerScheme().enhancePaymentRequirements(
        route(),
        kind({ receiverAuthorizer: FACILITATOR_AUTHORIZER }),
        [],
      );
      expect(result.extra?.receiverAuthorizer).toBe(SIGNER_ADDRESS);
    });

    it("throws naming all three fixes when nothing can authorize", async () => {
      await expect(
        new AuthCaptureEvmScheme().enhancePaymentRequirements(
          route({ captureMode: "deferred" }),
          kind(),
          [],
        ),
      ).rejects.toThrow(/receiverAuthorizerSigner.*delegates the authorizer.*zeroAddress/s);
    });

    it("throws when the route names a non-zero authorizer nobody can sign for", async () => {
      await expect(
        new AuthCaptureEvmScheme().enhancePaymentRequirements(
          route({ receiverAuthorizer: OTHER }),
          kind({ receiverAuthorizer: FACILITATOR_AUTHORIZER }),
          [],
        ),
      ).rejects.toThrow(/can not be signed/);
    });

    it("allows an explicit zero authorizer for escrow deferred, ignoring the advertisement", async () => {
      const result = await new AuthCaptureEvmScheme().enhancePaymentRequirements(
        route({ receiverAuthorizer: zeroAddress, captureMode: "deferred" }),
        kind({ receiverAuthorizer: FACILITATOR_AUTHORIZER }),
        [],
      );
      expect(result.extra?.receiverAuthorizer).toBe(zeroAddress);
    });

    it("rejects an explicit zero authorizer on escrow sync and on authorization", async () => {
      const scheme = new AuthCaptureEvmScheme();
      await expect(
        scheme.enhancePaymentRequirements(route({ receiverAuthorizer: zeroAddress }), kind(), []),
      ).rejects.toThrow(/non-zero receiverAuthorizer/);
      await expect(
        scheme.enhancePaymentRequirements(
          route({ receiverAuthorizer: zeroAddress, paymentFlow: "authorization" }),
          kind(),
          [],
        ),
      ).rejects.toThrow(/non-zero receiverAuthorizer/);
    });

    it("keeps the signer's conflict check against a different route authorizer", async () => {
      await expect(
        signerScheme().enhancePaymentRequirements(route({ receiverAuthorizer: OTHER }), kind(), []),
      ).rejects.toThrow(/does not match the scheme's receiverAuthorizerSigner/);
    });

    it("delegates an authorization route to the facilitator authorizer", async () => {
      const result = await new AuthCaptureEvmScheme().enhancePaymentRequirements(
        route({ paymentFlow: "authorization" }),
        kind({ receiverAuthorizer: FACILITATOR_AUTHORIZER }),
        [],
      );
      expect(result.extra?.receiverAuthorizer).toBe(FACILITATOR_AUTHORIZER);
      expect(result.extra?.paymentFlow).toBe("authorization");
    });

    it("ignores a zero facilitator advertisement", async () => {
      await expect(
        new AuthCaptureEvmScheme().enhancePaymentRequirements(
          route(),
          kind({ receiverAuthorizer: zeroAddress }),
          [],
        ),
      ).rejects.toThrow(/has no receiverAuthorizer/);
    });
  });

  describe("validateFacilitatorSupport", () => {
    const NETWORK = "eip155:84532" as const;
    const CAPTURE_AUTHORIZER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const RECEIVER_AUTHORIZER = "0x2222222222222222222222222222222222222222";

    function supportedKind(extra?: Record<string, unknown>) {
      return { x402Version: 2, scheme: "auth-capture", network: NETWORK, extra };
    }

    it("returns a problem when the facilitator omits captureAuthorizer", () => {
      const scheme = new AuthCaptureEvmScheme();
      const problem = scheme.validateFacilitatorSupport(
        NETWORK,
        supportedKind({ receiverAuthorizer: RECEIVER_AUTHORIZER }),
        [],
      );
      expect(problem).toMatch(/captureAuthorizer/);
    });

    it("returns a problem when no signer and the facilitator omits receiverAuthorizer", () => {
      const scheme = new AuthCaptureEvmScheme();
      const problem = scheme.validateFacilitatorSupport(
        NETWORK,
        supportedKind({ captureAuthorizer: CAPTURE_AUTHORIZER }),
        [],
      );
      expect(problem).toMatch(/receiverAuthorizer/);
    });

    it("returns void when the server has a receiver-authorizer signer", () => {
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: {
          address: "0x1111111111111111111111111111111111111111",
          signTypedData: vi.fn(),
        },
      });
      expect(
        scheme.validateFacilitatorSupport(
          NETWORK,
          supportedKind({ captureAuthorizer: CAPTURE_AUTHORIZER }),
          [],
        ),
      ).toBeUndefined();
    });

    it("returns void when the facilitator advertises capture and receiver authorizers", () => {
      const scheme = new AuthCaptureEvmScheme();
      expect(
        scheme.validateFacilitatorSupport(
          NETWORK,
          supportedKind({
            captureAuthorizer: CAPTURE_AUTHORIZER,
            receiverAuthorizer: RECEIVER_AUTHORIZER,
          }),
          [],
        ),
      ).toBeUndefined();
    });

    it("returns void for collect-only merchants when collectOnlyRoutes is set", () => {
      const scheme = new AuthCaptureEvmScheme({ collectOnlyRoutes: true });
      expect(
        scheme.validateFacilitatorSupport(
          NETWORK,
          supportedKind({ captureAuthorizer: CAPTURE_AUTHORIZER }),
          [],
        ),
      ).toBeUndefined();
    });
  });

  describe("scheme property", () => {
    it('should have scheme set to "auth-capture"', () => {
      const scheme = new AuthCaptureEvmScheme();
      expect(scheme.scheme).toBe("auth-capture");
    });
  });

  describe("getters", () => {
    it("should default storage and leave the receiver-authorizer signer unset", () => {
      const scheme = new AuthCaptureEvmScheme();
      expect(scheme.getStorage()).toBeInstanceOf(InMemoryAuthorizedPaymentStorage);
      expect(scheme.getReceiverAuthorizerSigner()).toBeUndefined();
    });

    it("should return the configured storage and signer", () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      const signer = {
        address: "0x1111111111111111111111111111111111111111" as `0x${string}`,
        signTypedData: vi.fn(),
      };
      const scheme = new AuthCaptureEvmScheme({
        storage,
        receiverAuthorizerSigner: signer,
      });
      expect(scheme.getStorage()).toBe(storage);
      expect(scheme.getReceiverAuthorizerSigner()).toBe(signer);
    });
  });

  describe("payment flow declaration", () => {
    it("should default to eip3009 and declare escrow (default) plus authorization for both collectors", () => {
      const scheme = new AuthCaptureEvmScheme();

      expect(scheme.defaultAssetTransferMethod).toBe("eip3009");
      expect(scheme.paymentFlows).toEqual({
        eip3009: { supported: ["escrow", "authorization"], default: "escrow" },
        permit2: { supported: ["escrow", "authorization"], default: "escrow" },
      });
    });
  });

  describe("getAssetDecimals", () => {
    it("should return decimals for a known default asset", () => {
      const scheme = new AuthCaptureEvmScheme();

      expect(scheme.getAssetDecimals(BASE_SEPOLIA_USDC, "eip155:84532")).toBe(
        BASE_SEPOLIA.decimals,
      );
    });

    it("should return undefined for an unknown asset", () => {
      const scheme = new AuthCaptureEvmScheme();

      expect(
        scheme.getAssetDecimals("0x9999999999999999999999999999999999999999", "eip155:84532"),
      ).toBeUndefined();
    });
  });

  describe("authorized payment storage and helpers", () => {
    const hash = ("0x" + "11".repeat(32)) as `0x${string}`;
    const saltNonce = ("0x" + "22".repeat(32)) as `0x${string}`;
    const receiverAuthorizer = "0x1111111111111111111111111111111111111111" as `0x${string}`;
    const payer = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as `0x${string}`;

    function sampleRecord(overrides: Partial<AuthorizedPayment> = {}): AuthorizedPayment {
      return {
        paymentInfoHash: hash,
        paymentInfo: {
          operator: "0x1234567890123456789012345678901234567890" as `0x${string}`,
          payer,
          receiver: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as `0x${string}`,
          token: BASE_SEPOLIA_USDC as `0x${string}`,
          maxAmount: "1000000",
          preApprovalExpiry: 1,
          authorizationExpiry: 2,
          refundExpiry: 3,
          minFeeBps: 0,
          maxFeeBps: 0,
          feeReceiver: "0x0000000000000000000000000000000000000000" as `0x${string}`,
          salt: ("0x" + "00".repeat(32)) as `0x${string}`,
        },
        saltNonce,
        receiverAuthorizer,
        policy: "0x0000000000000000000000000000000000000000" as `0x${string}`,
        network: "eip155:84532",
        capturableAmount: "1000000",
        refundableAmount: "0",
        collectTransaction: "0xabc",
        createdAt: Date.now(),
        name: "USDC",
        version: "2",
        paymentFlow: "escrow",
        operatorType: "delegated",
        assetTransferMethod: "eip3009",
        authCaptureEscrow: AUTH_CAPTURE_ESCROW_ADDRESS,
        ...overrides,
      };
    }

    function lifecycleScheme(storage: InMemoryAuthorizedPaymentStorage, settle = vi.fn()) {
      settle.mockResolvedValue({
        success: true,
        transaction: "0xtx",
        network: "eip155:84532",
        payer,
        amount: "500000",
      });
      const authorizerSigner = {
        address: receiverAuthorizer,
        signTypedData: vi.fn().mockResolvedValue("0xsig" as `0x${string}`),
      };
      const facilitator = { settle } as unknown as FacilitatorClient;
      const scheme = new AuthCaptureEvmScheme({
        storage,
        receiverAuthorizerSigner: authorizerSigner,
      });
      return {
        scheme,
        lifecycle: scheme.createLifecycleManager(facilitator),
        settle,
        authorizerSigner,
      };
    }

    it("should persist and list records through InMemoryAuthorizedPaymentStorage", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      const record = sampleRecord();
      await storage.update(hash, () => record);
      expect(await storage.get(hash)).toEqual(record);
      expect(await storage.list()).toHaveLength(1);
    });

    it("should throw when capture is called without a stored record", async () => {
      const { lifecycle } = lifecycleScheme(new InMemoryAuthorizedPaymentStorage());
      await expect(lifecycle.capture(hash)).rejects.toThrow(/no authorized payment/);
    });

    it("should send unsigned lifecycle payloads when the authorizer is delegated to the facilitator", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord());
      const settle = vi.fn().mockResolvedValue({
        success: true,
        transaction: "0xtx",
        network: "eip155:84532",
        payer,
      });
      const lifecycle = new AuthCaptureEvmScheme({ storage }).createLifecycleManager({
        settle,
      } as unknown as FacilitatorClient);

      await lifecycle.capture(hash, { amount: "500000", voidRemainder: true });
      await lifecycle.voidPayment(hash);
      await lifecycle.refund(hash, { amount: "1" });

      const [capture, voidPayload, refund] = settle.mock.calls.map(call => call[0].payload);
      expect(capture).toMatchObject({ type: "capture", amount: "500000", voidRemainder: true });
      expect(capture.authorizerSignature).toBeUndefined();
      expect(capture.voidAuthorizerSignature).toBeUndefined();
      expect(voidPayload.type).toBe("void");
      expect(voidPayload.authorizerSignature).toBeUndefined();
      expect(refund.type).toBe("refund");
      expect(refund.authorizerSignature).toBeUndefined();
    });

    it("should throw that lifecycle is out of band for a collect-only payment", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord({ receiverAuthorizer: zeroAddress }));
      const lifecycle = new AuthCaptureEvmScheme({ storage }).createLifecycleManager({
        settle: vi.fn(),
      } as unknown as FacilitatorClient);
      await expect(lifecycle.capture(hash)).rejects.toThrow(/lifecycle is out of band/);
      await expect(lifecycle.voidPayment(hash)).rejects.toThrow(/lifecycle is out of band/);
      await expect(lifecycle.refund(hash, { amount: "1" })).rejects.toThrow(
        /lifecycle is out of band/,
      );
    });

    it("should refuse capture, void and refund for a custom operator without calling the facilitator", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord({ operatorType: "custom" }));
      const { lifecycle, settle } = lifecycleScheme(storage);
      const unavailable = new RegExp(Errors.ErrServerLifecycleUnavailable);

      await expect(lifecycle.capture(hash)).rejects.toThrow(unavailable);
      await expect(lifecycle.voidPayment(hash)).rejects.toThrow(unavailable);
      await expect(lifecycle.refund(hash, { amount: "1" })).rejects.toThrow(unavailable);
      expect(settle).not.toHaveBeenCalled();
    });

    it("should refuse capture and void but allow refund for an authorization-flow payment", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () =>
        sampleRecord({
          paymentFlow: "authorization",
          capturableAmount: "0",
          refundableAmount: "1000000",
        }),
      );
      const { lifecycle, settle } = lifecycleScheme(storage);
      const unavailable = new RegExp(Errors.ErrServerLifecycleUnavailable);

      await expect(lifecycle.capture(hash)).rejects.toThrow(unavailable);
      await expect(lifecycle.voidPayment(hash)).rejects.toThrow(unavailable);
      expect(settle).not.toHaveBeenCalled();

      await lifecycle.refund(hash, { amount: "100" });
      expect(settle).toHaveBeenCalledOnce();
      const [paymentPayload, requirements] = settle.mock.calls[0];
      expect(paymentPayload.payload.type).toBe("refund");
      expect(requirements.extra.paymentFlow).toBe("authorization");
      expect(requirements.extra).not.toHaveProperty("captureMode");
    });

    it("should send captureMode deferred for an escrow-flow payment", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord());
      const { lifecycle, settle } = lifecycleScheme(storage);

      await lifecycle.capture(hash, { amount: "500000" });
      expect(settle.mock.calls[0][1].extra.captureMode).toBe("deferred");
    });

    it("should refuse lifecycle when the record has no saltNonce", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord({ saltNonce: undefined }));
      const { lifecycle, settle } = lifecycleScheme(storage);

      await expect(lifecycle.voidPayment(hash)).rejects.toThrow(
        new RegExp(Errors.ErrServerLifecycleUnavailable),
      );
      expect(settle).not.toHaveBeenCalled();
    });

    it("should capture through the facilitator and write remaining balances", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord());
      const { lifecycle, settle } = lifecycleScheme(storage);
      const result = await lifecycle.capture(hash, { amount: "500000" });
      expect(result.success).toBe(true);
      expect(settle).toHaveBeenCalledOnce();
      const payload = settle.mock.calls[0][0].payload;
      expect(payload.type).toBe("capture");
      expect(payload.amount).toBe("500000");
      expect(payload.voidAuthorizerSignature).toBeUndefined();
      const updated = await lifecycle.getAuthorizedPayment(hash);
      expect(updated?.capturableAmount).toBe("500000");
      expect(updated?.refundableAmount).toBe("500000");
    });

    it.each([
      [{ feeBps: 150 }, "7500"],
      [{ feeAmount: "6000" }, "6000"],
    ])("should capture with the requested fee %o", async (fee, feeAmount) => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      const paymentInfo = {
        ...sampleRecord().paymentInfo,
        minFeeBps: 100,
        maxFeeBps: 200,
        feeReceiver: "0x4444444444444444444444444444444444444444" as const,
      };
      await storage.update(hash, () => sampleRecord({ paymentInfo }));
      const { lifecycle, settle } = lifecycleScheme(storage);
      await lifecycle.capture(hash, { amount: "500000", ...fee });
      expect(settle.mock.calls[0][0].payload).toMatchObject({
        feeAmount,
        feeReceiver: paymentInfo.feeReceiver,
      });
    });

    it("should not settle a capture with feeAmount on a v1.0 deployment", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () =>
        sampleRecord({ authCaptureEscrow: AUTH_CAPTURE_ESCROW_V1_0_ADDRESS }),
      );
      const { lifecycle, settle } = lifecycleScheme(storage);
      await expect(lifecycle.capture(hash, { feeAmount: "0" })).rejects.toThrow(
        "invalid_auth_capture_evm_payload_format: ",
      );
      expect(settle).not.toHaveBeenCalled();
    });

    it("should attach voidAuthorizerSignature and zero capturable on voidRemainder", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord());
      const { lifecycle, settle } = lifecycleScheme(storage);
      await lifecycle.capture(hash, { amount: "500000", voidRemainder: true });
      const payload = settle.mock.calls[0][0].payload;
      expect(payload.voidAuthorizerSignature).toBe("0xsig");
      const updated = await lifecycle.getAuthorizedPayment(hash);
      expect(updated?.capturableAmount).toBe("0");
      expect(updated?.refundableAmount).toBe("500000");
    });

    it("should void remaining hold through voidPayment", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () => sampleRecord());
      const { lifecycle, settle } = lifecycleScheme(storage);
      await lifecycle.voidPayment(hash);
      expect(settle.mock.calls[0][0].payload.type).toBe("void");
      const updated = await lifecycle.getAuthorizedPayment(hash);
      expect(updated?.capturableAmount).toBe("0");
    });

    it("should refund captured funds and decrement refundableAmount", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      await storage.update(hash, () =>
        sampleRecord({ capturableAmount: "0", refundableAmount: "1000000" }),
      );
      const { lifecycle, settle } = lifecycleScheme(storage);
      await lifecycle.refund(hash, { amount: "250000" });
      expect(settle.mock.calls[0][0].payload.type).toBe("refund");
      const updated = await lifecycle.getAuthorizedPayment(hash);
      expect(updated?.refundableAmount).toBe("750000");
    });
  });

  describe("schemeHooks — deferred skip and persist", () => {
    const future = Math.floor(Date.now() / 1000) + 86400;
    const extra = {
      captureAuthorizer: "0x1234567890123456789012345678901234567890",
      captureDeadline: future,
      refundDeadline: future + 86400,
      feeRecipient: "0x0000000000000000000000000000000000000000",
      minFeeBps: 0,
      maxFeeBps: 0,
      name: "USDC",
      version: "2",
      paymentFlow: "escrow" as const,
      captureMode: "deferred" as const,
    };
    const requirements = {
      scheme: "auth-capture",
      network: "eip155:84532" as const,
      amount: "1000000",
      asset: BASE_SEPOLIA_USDC,
      payTo: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      maxTimeoutSeconds: 300,
      extra,
    };
    const paymentPayload = {
      x402Version: 2,
      accepted: requirements,
      payload: {
        authorization: {
          from: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
          value: "1000000",
          validAfter: "0",
          validBefore: String(future),
          nonce: "0x" + "33".repeat(32),
        },
        signature: "0xabcd",
        salt: "0x" + "44".repeat(32),
      },
    };
    const authorizeResult = {
      success: true,
      transaction: "0xauthorize",
      network: "eip155:84532",
      payer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };

    it("should skip the after-handler settle and echo the authorize receipt", async () => {
      const scheme = new AuthCaptureEvmScheme();
      await scheme.schemeHooks.onAfterSettle!({
        phase: "before-handler",
        paymentPayload,
        requirements,
        declaredExtensions: {},
        result: authorizeResult,
      } as never);
      const skip = await scheme.schemeHooks.onBeforeSettle!({
        phase: "after-handler",
        paymentPayload,
        requirements,
        declaredExtensions: {},
      } as never);
      expect(skip).toEqual({ skip: true, result: authorizeResult });
    });

    it("should persist an authorized payment after a successful authorize settle", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      const scheme = new AuthCaptureEvmScheme({ storage });
      await scheme.schemeHooks.onAfterSettle!({
        phase: "before-handler",
        paymentPayload,
        requirements,
        declaredExtensions: {},
        result: authorizeResult,
      } as never);
      const listed = await scheme.getStorage().list();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.capturableAmount).toBe("1000000");
      expect(listed[0]?.refundableAmount).toBe("0");
      expect(listed[0]?.collectTransaction).toBe("0xauthorize");
      expect(listed[0]?.authCaptureEscrow).toBe(AUTH_CAPTURE_ESCROW_ADDRESS);
    });

    it("should persist a v1.0 escrow pin and reconstruct it on lifecycle capture", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      const authorizerSigner = {
        address: "0x1111111111111111111111111111111111111111" as `0x${string}`,
        signTypedData: vi.fn().mockResolvedValue("0xsig" as `0x${string}`),
      };
      const settle = vi.fn().mockResolvedValue({
        success: true,
        transaction: "0xtx",
        network: "eip155:84532",
        payer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        amount: "1000000",
      });
      const scheme = new AuthCaptureEvmScheme({
        storage,
        receiverAuthorizerSigner: authorizerSigner,
      });
      const pinnedExtra = {
        ...extra,
        authCaptureEscrow: AUTH_CAPTURE_ESCROW_V1_0_ADDRESS,
        receiverAuthorizer: authorizerSigner.address,
      };
      const pinnedRequirements = { ...requirements, extra: pinnedExtra };
      const saltNonce = ("0x" + "22".repeat(32)) as `0x${string}`;
      await scheme.schemeHooks.onAfterSettle!({
        phase: "before-handler",
        paymentPayload: {
          ...paymentPayload,
          accepted: pinnedRequirements,
          payload: { ...paymentPayload.payload, saltNonce },
        },
        requirements: pinnedRequirements,
        declaredExtensions: {},
        result: authorizeResult,
      } as never);

      const [stored] = await storage.list();
      expect(stored?.authCaptureEscrow).toBe(AUTH_CAPTURE_ESCROW_V1_0_ADDRESS);

      const lifecycle = scheme.createLifecycleManager({ settle } as unknown as FacilitatorClient);
      await lifecycle.capture(stored!.paymentInfoHash);

      expect(settle).toHaveBeenCalledOnce();
      const settledExtra = settle.mock.calls[0][1].extra as { authCaptureEscrow: string };
      expect(settledExtra.authCaptureEscrow).toBe(AUTH_CAPTURE_ESCROW_V1_0_ADDRESS);
      expect(settle.mock.calls[0][0].payload).toMatchObject({ type: "capture", feeBps: 0 });
      expect(settle.mock.calls[0][0].payload.feeAmount).toBeUndefined();
      expect(authorizerSigner.signTypedData).toHaveBeenCalledWith(
        expect.objectContaining({ types: CAPTURE_TYPES_V1_0, primaryType: "Capture" }),
      );
    });

    it("should leave balances alone when a retried settle persists the same payment", async () => {
      const storage = new InMemoryAuthorizedPaymentStorage();
      const scheme = new AuthCaptureEvmScheme({ storage });
      const persist = () =>
        scheme.schemeHooks.onAfterSettle!({
          phase: "before-handler",
          paymentPayload,
          requirements,
          declaredExtensions: {},
          result: authorizeResult,
        } as never);

      await persist();
      // Stand in for an out-of-band capture that already moved the balances.
      const [stored] = await storage.list();
      await storage.update(stored!.paymentInfoHash, current => ({
        ...current!,
        capturableAmount: "400000",
        refundableAmount: "600000",
      }));

      await persist();

      const listed = await storage.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.capturableAmount).toBe("400000");
      expect(listed[0]?.refundableAmount).toBe("600000");
    });

    it("should not skip after-handler settle for sync escrow", async () => {
      const scheme = new AuthCaptureEvmScheme();
      const syncRequirements = {
        ...requirements,
        extra: {
          ...extra,
          captureMode: "sync" as const,
          receiverAuthorizer: "0x1111111111111111111111111111111111111111",
        },
      };
      await scheme.schemeHooks.onAfterSettle!({
        phase: "before-handler",
        paymentPayload,
        requirements: syncRequirements,
        declaredExtensions: {},
        result: authorizeResult,
      } as never);
      const skip = await scheme.schemeHooks.onBeforeSettle!({
        phase: "after-handler",
        paymentPayload,
        requirements: syncRequirements,
        declaredExtensions: {},
      } as never);
      expect(skip).toBeUndefined();
    });
  });

  describe("enrichSettlementPayload", () => {
    it("should add capture fields without re-emitting saltNonce", async () => {
      const authorizerSigner = {
        address: "0x1111111111111111111111111111111111111111" as `0x${string}`,
        signTypedData: vi.fn().mockResolvedValue("0xsig" as `0x${string}`),
      };
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: authorizerSigner,
      });
      const future = Math.floor(Date.now() / 1000) + 86400;
      const extra = {
        captureAuthorizer: "0x1234567890123456789012345678901234567890",
        captureDeadline: future,
        refundDeadline: future + 86400,
        feeRecipient: "0x0000000000000000000000000000000000000000",
        minFeeBps: 0,
        maxFeeBps: 0,
        name: "USDC",
        version: "2",
        paymentFlow: "escrow" as const,
        captureMode: "sync" as const,
        receiverAuthorizer: authorizerSigner.address,
      };
      const requirements = {
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        amount: "1000000",
        asset: BASE_SEPOLIA_USDC,
        payTo: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        maxTimeoutSeconds: 300,
        extra,
      };
      const enrichment = await scheme.enrichSettlementPayload({
        phase: "after-handler",
        paymentPayload: {
          x402Version: 2,
          accepted: requirements,
          payload: {
            authorization: {
              from: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
              value: "1000000",
              validAfter: "0",
              validBefore: String(future),
              nonce: "0x" + "33".repeat(32),
            },
            signature: "0xabcd",
            salt: "0x" + "44".repeat(32),
            saltNonce: "0x" + "22".repeat(32),
          },
        },
        requirements,
        declaredExtensions: {},
      } as never);
      expect(enrichment).toMatchObject({
        type: "capture",
        amount: "1000000",
        authorizerSignature: "0xsig",
      });
      expect(enrichment).not.toHaveProperty("saltNonce");
    });

    it("should keep authorized maxAmount in capture paymentInfo when settle amount is overridden", async () => {
      const authorizerSigner = {
        address: "0x1111111111111111111111111111111111111111" as `0x${string}`,
        signTypedData: vi.fn().mockResolvedValue("0xsig" as `0x${string}`),
      };
      const scheme = new AuthCaptureEvmScheme({
        receiverAuthorizerSigner: authorizerSigner,
      });
      const future = Math.floor(Date.now() / 1000) + 86400;
      const extra = {
        captureAuthorizer: "0x1234567890123456789012345678901234567890",
        captureDeadline: future,
        refundDeadline: future + 86400,
        feeRecipient: "0x0000000000000000000000000000000000000000",
        minFeeBps: 0,
        maxFeeBps: 0,
        name: "USDC",
        version: "2",
        paymentFlow: "escrow" as const,
        captureMode: "sync" as const,
        receiverAuthorizer: authorizerSigner.address,
      };
      const accepted = {
        scheme: "auth-capture",
        network: "eip155:84532" as const,
        amount: "1000000",
        asset: BASE_SEPOLIA_USDC,
        payTo: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        maxTimeoutSeconds: 300,
        extra,
      };
      const enrichment = await scheme.enrichSettlementPayload({
        phase: "after-handler",
        paymentPayload: {
          x402Version: 2,
          accepted: {
            ...accepted,
            amount: "1",
            payTo: "0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead",
          },
          payload: {
            authorization: {
              from: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              to: EIP3009_TOKEN_COLLECTOR_ADDRESS,
              value: "1000000",
              validAfter: "0",
              validBefore: String(future),
              nonce: "0x" + "33".repeat(32),
            },
            signature: "0xabcd",
            salt: "0x" + "44".repeat(32),
            saltNonce: "0x" + "22".repeat(32),
          },
        },
        requirements: { ...accepted, amount: "980000" },
        declaredExtensions: {},
      } as never);
      expect(enrichment).toMatchObject({
        type: "capture",
        amount: "980000",
        expectedCapturableAmount: "1000000",
      });
      expect(
        (enrichment as { paymentInfo: { maxAmount: string; receiver: string } }).paymentInfo,
      ).toEqual(
        expect.objectContaining({
          maxAmount: "1000000",
          receiver: accepted.payTo,
        }),
      );
      expect((enrichment as { paymentInfo: { receiver: string } }).paymentInfo.receiver).not.toBe(
        "0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead",
      );
    });
  });
});

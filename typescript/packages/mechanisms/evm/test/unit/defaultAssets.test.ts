import { describe, it, expect } from "vitest";
import { getAddress } from "viem";
import { ExactEvmScheme } from "../../src/exact/server/scheme";
import { DEFAULT_ASSETS, findDefaultAsset, getDefaultAsset } from "../../src/defaultAssets";

const BASE_USDC = DEFAULT_ASSETS["eip155:8453"]![0]!;
const MEZO_TESTNET_MUSD = DEFAULT_ASSETS["eip155:31611"]![0]!;

describe("defaultAssets (EVM)", () => {
  describe("findDefaultAsset", () => {
    it("matches checksummed and lowercase addresses on the same network", () => {
      const checksummed = getAddress(BASE_USDC.asset);
      const lowercase = BASE_USDC.asset.toLowerCase();

      expect(findDefaultAsset(checksummed, "eip155:8453")).toEqual(BASE_USDC);
      expect(findDefaultAsset(lowercase, "eip155:8453")).toEqual(BASE_USDC);
    });

    it("resolves v1 legacy network name base to eip155:8453", () => {
      expect(findDefaultAsset(BASE_USDC.asset, "base")).toEqual(BASE_USDC);
    });

    it("finds mUSD on Mezo testnet", () => {
      expect(findDefaultAsset(MEZO_TESTNET_MUSD.asset, "eip155:31611")).toEqual(MEZO_TESTNET_MUSD);
    });

    it("returns undefined for an unknown asset", () => {
      expect(
        findDefaultAsset("0x0000000000000000000000000000000000000001", "eip155:8453"),
      ).toBeUndefined();
    });

    it("returns undefined when asset is not a string", () => {
      expect(findDefaultAsset(undefined as unknown as string, "eip155:84532")).toBeUndefined();
      expect(findDefaultAsset(84532 as unknown as string, "eip155:84532")).toBeUndefined();
    });

    it("returns undefined when the network has no default asset table", () => {
      expect(findDefaultAsset(BASE_USDC.asset, "eip155:999999")).toBeUndefined();
    });
  });

  describe("getDefaultAsset", () => {
    it("returns the first list entry as the network default", () => {
      expect(getDefaultAsset("eip155:8453")).toEqual(BASE_USDC);
      expect(getDefaultAsset("base")).toEqual(BASE_USDC);
    });

    it("returns USDC as the default on Avalanche C-Chain and Fuji", () => {
      for (const [network, legacy, asset] of [
        ["eip155:43114", "avalanche", "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"],
        ["eip155:43113", "avalanche-fuji", "0x5425890298aed601595a70AB815c96711a31Bc65"],
      ] as const) {
        const usdc = getDefaultAsset(network);
        expect(usdc).toMatchObject({
          asset,
          name: "USD Coin",
          version: "2",
          decimals: 6,
          symbol: "USDC",
        });
        expect(getDefaultAsset(legacy)).toEqual(usdc);
        expect(findDefaultAsset(asset.toLowerCase(), network)).toEqual(usdc);
      }
    });

    it("looks up a configured symbol case-insensitively", () => {
      expect(getDefaultAsset("eip155:8453", "usdc")).toEqual(BASE_USDC);
    });

    it("throws when the network has no default asset table", () => {
      expect(() => getDefaultAsset("eip155:999999")).toThrow(
        /No default asset configured for network/,
      );
    });

    it("throws when requesting a symbol that is not configured on the network", () => {
      expect(() => getDefaultAsset("eip155:8453", "USDT")).toThrow(
        /No USDT default asset configured for network eip155:8453/,
      );
    });
  });

  describe("ExactEvmScheme.getAssetDecimals regression", () => {
    const server = new ExactEvmScheme();

    it("returns undefined for an unrecognized asset on an 18-decimal-default network", () => {
      const otherAsset = "0x0000000000000000000000000000000000000001";
      expect(server.getAssetDecimals(otherAsset, "eip155:31611")).toBeUndefined();
      expect(server.getAssetDecimals(MEZO_TESTNET_MUSD.asset, "eip155:31611")).toBe(
        MEZO_TESTNET_MUSD.decimals,
      );
    });
  });
});

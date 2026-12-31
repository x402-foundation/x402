export const ATTO_ASSET = "ATTO";
export const ATTO_DECIMALS = 9;
export const ATTO_CAIP_FAMILY = "atto:*";
export const ATTO_MAX_AMOUNT = 18_000_000_000_000_000_000n;
export const MAX_HEIGHT = (1n << 64n) - 1n;
export const MIN_TIMESTAMP = -(1n << 63n);
export const MAX_TIMESTAMP = (1n << 63n) - 1n;
export const MAX_FUTURE_MS = 60_000n;

export const ATTO_NETWORKS = {
  "atto:live": { native: "LIVE", byte: 0, thresholdFactor: 1n },
  "atto:beta": { native: "BETA", byte: 1, thresholdFactor: 10n },
  "atto:dev": { native: "DEV", byte: 2, thresholdFactor: 100n },
  "atto:local": { native: "LOCAL", byte: 3, thresholdFactor: 100_000n },
} as const;

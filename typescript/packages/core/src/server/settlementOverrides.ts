import type { PaymentRequirementsV2 } from "../types/payments";
import { convertToTokenAmount } from "../utils";

/**
 * Optional overrides for settlement parameters.
 * Used to support partial settlement (e.g., upto scheme billing by actual usage).
 *
 * Note: Overriding the amount to a value different from the agreed-upon
 * `PaymentRequirements.amount` is only valid in schemes that explicitly support
 * partial settlement, such as the `upto` scheme. Using this with standard
 * x402 schemes (e.g., `exact`) will likely cause settlement verification to fail.
 */
export interface SettlementOverrides {
  /**
   * Amount to settle. Supports three formats:
   *
   * - **Raw atomic units** — e.g., `"1000"` settles exactly 1000 atomic units.
   * - **Percent** — e.g., `"50%"` settles 50% of `PaymentRequirements.amount`.
   *   Supports up to two decimal places (e.g., `"33.33%"`). The result is floored
   *   to the nearest atomic unit.
   * - **Dollar price** — e.g., `"$0.05"` converts a USD-denominated price to
   *   atomic units. Decimals are determined from the registered scheme's
   *   `getAssetDecimals` method, falling back to 6 (standard for USDC stablecoins).
   *   The result is rounded to the nearest atomic unit.
   *
   * The resolved amount must be <= the authorized maximum in `PaymentRequirements`.
   *
   * Note: Setting this to an amount other than `PaymentRequirements.amount` is
   * only valid in schemes that support partial settlement, such as `upto`.
   */
  amount?: string;
}

/**
 * Resolves a settlement override amount string to a final atomic-unit string.
 *
 * Supports three input formats (see {@link SettlementOverrides.amount}):
 * - Raw atomic units: `"1000"`
 * - Percent of `PaymentRequirements.amount`: `"50%"`
 * - Dollar price: `"$0.05"` (converted using the provided decimals)
 *
 * @param rawAmount - The override amount string (e.g., `"1000"`, `"50%"`, `"$0.05"`)
 * @param requirements - The payment requirements containing the base amount
 * @param decimals - Decimal precision for dollar-format conversion. Required for `$…` amounts.
 * @returns The resolved amount as an atomic-unit string
 */
export function resolveSettlementOverrideAmount(
  rawAmount: string,
  requirements: PaymentRequirementsV2,
  decimals?: number,
): string {
  let resolved: string;

  // Percent format: "50%" or "33.33%"
  const percentMatch = rawAmount.match(/^(\d+(?:\.\d{0,2})?)%$/);
  if (percentMatch) {
    const [intPart, decPart = ""] = percentMatch[1].split(".");
    const scaledPercent = BigInt(intPart) * 100n + BigInt(decPart.padEnd(2, "0").slice(0, 2));
    const base = BigInt(requirements.amount);
    resolved = ((base * scaledPercent) / 10000n).toString();
  } else {
    // Dollar price format: "$0.05"
    const dollarMatch = rawAmount.match(/^\$(\d+(?:\.\d+)?)$/);
    if (dollarMatch) {
      if (decimals === undefined) {
        throw new Error(
          `Cannot convert dollar settlement override "${rawAmount}" to atomic units: ` +
            `asset decimals are unknown. Pass an atomic amount or register the asset.`,
        );
      }
      resolved = convertToTokenAmount(dollarMatch[1], decimals);
    } else {
      // Raw atomic units (existing behavior)
      resolved = rawAmount;
    }
  }

  // SettlementOverrides.amount's own contract: the resolved amount must be
  // <= the authorized maximum in PaymentRequirements, for every format above.
  if (BigInt(resolved) > BigInt(requirements.amount)) {
    throw new Error(
      `Settlement override amount "${rawAmount}" resolves to ${resolved} atomic units, ` +
        `which exceeds the authorized maximum of ${requirements.amount} in PaymentRequirementsV2.`,
    );
  }

  return resolved;
}

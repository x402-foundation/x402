import { Network } from "./";
import type { PaymentPayloadV1, PaymentRequiredV1, PaymentRequirementsV1 } from "./v1";

/** Supported x402 protocol versions. */
export type X402Version = 1 | 2;

export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
}

export type PaymentRequirementsV2 = {
  scheme: string;
  network: Network;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
};

export type PaymentRequiredV2 = {
  x402Version: 2;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirementsV2[];
  extensions?: Record<string, unknown>;
};

export type PaymentPayloadV2 = {
  x402Version: 2;
  resource?: ResourceInfo;
  accepted: PaymentRequirementsV2;
  payload: Record<string, unknown>;
  extensions?: Record<string, unknown>;
};

/** Payment requirements across all supported protocol versions (V1 or V2). */
export type PaymentRequirements = PaymentRequirementsV1 | PaymentRequirementsV2;

/** Discriminated union of 402 PaymentRequired responses across V1 and V2. */
export type PaymentRequired = PaymentRequiredV1 | PaymentRequiredV2;

/** Discriminated union of client PaymentPayload envelopes across V1 and V2. */
export type PaymentPayload = PaymentPayloadV1 | PaymentPayloadV2;

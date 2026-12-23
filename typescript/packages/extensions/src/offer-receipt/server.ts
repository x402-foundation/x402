/**
 * Offer-Receipt Extension for x402ResourceServer
 *
 * This module provides the ResourceServerExtension implementation that uses
 * the extension hooks (enrichPaymentRequiredResponse, enrichSettlementResponse)
 * to add signed offers and receipts to x402 payment flows.
 *
 * Based on: x402/specs/extensions/extension-offer-and-receipt.md (v1.0)
 */

import type {
  ResourceServerExtension,
  PaymentRequiredContext,
  SettleResultContext,
} from "@x402/core/types";
import type { PaymentRequirements } from "@x402/core/types";
import type { HTTPTransportContext } from "@x402/core/http";
import {
  OFFER_RECEIPT,
  type OfferReceiptIssuer,
  type OfferReceiptDeclaration,
  type OfferInput,
  type ResponseDigestInput,
  type SignedOffer,
  type SignedReceipt,
  type JWSSigner,
} from "./types";
import {
  createOfferJWS,
  createOfferEIP712,
  createReceiptJWS,
  createReceiptEIP712,
  type SignTypedDataFn,
} from "./signing";

// ============================================================================
// JSON Schemas for Extension Responses
// ============================================================================

/**
 * JSON Schema for offer extension data (§6.1)
 */
const OFFER_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    offers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          format: { type: "string" },
          acceptIndex: { type: "integer" },
          payload: {
            type: "object",
            properties: {
              version: { type: "integer" },
              resourceUrl: { type: "string" },
              scheme: { type: "string" },
              network: { type: "string" },
              asset: { type: "string" },
              payTo: { type: "string" },
              amount: { type: "string" },
              validUntil: { type: "integer" },
            },
            required: ["version", "resourceUrl", "scheme", "network", "asset", "payTo", "amount"],
          },
          signature: { type: "string" },
        },
        required: ["format", "signature"],
      },
    },
  },
  required: ["offers"],
};

const DELIVERY_FIELDS = {
  contentHash: { type: "string", pattern: "^0x[0-9a-f]{64}$" },
  contentHashAlg: { const: "sha256" },
  contentHashEncoding: { enum: ["raw", "jcs"] },
  requestHash: { type: "string", pattern: "^(0x[0-9a-f]{64})?$" },
  amount: { type: "string", pattern: "^(0|[1-9][0-9]*)?$" },
};

/**
 * Only v2 EIP-712 receipts expose binding fields outside the signature.
 *
 * @param receipt - Receipt included in the settlement response
 * @returns JSON schema for its envelope (§6.5)
 */
function receiptSchema(receipt: SignedReceipt) {
  const bindings =
    receipt.format === "eip712" && receipt.payload.version === 2 ? DELIVERY_FIELDS : {};
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      receipt: {
        type: "object",
        properties: {
          format: { type: "string" },
          payload: {
            type: "object",
            properties: {
              version: { type: "integer" },
              network: { type: "string" },
              resourceUrl: { type: "string" },
              payer: { type: "string" },
              issuedAt: { type: "integer" },
              transaction: { type: "string" },
              ...bindings,
            },
            required: [
              "version",
              "network",
              "resourceUrl",
              "payer",
              "issuedAt",
              ...Object.keys(bindings),
            ],
          },
          signature: { type: "string" },
        },
        required: ["format", "signature"],
      },
    },
    required: ["receipt"],
  };
}

// ============================================================================
// Extension Factory
// ============================================================================

/**
 * Convert PaymentRequirements to OfferInput
 *
 * @param requirements - The payment requirements
 * @param acceptIndex - Index into accepts[] array
 * @param offerValiditySeconds - Optional validity duration override
 * @returns The offer input object
 */
function requirementsToOfferInput(
  requirements: PaymentRequirements,
  acceptIndex: number,
  offerValiditySeconds?: number,
): OfferInput {
  return {
    acceptIndex,
    scheme: requirements.scheme,
    network: requirements.network,
    asset: requirements.asset,
    payTo: requirements.payTo,
    amount: requirements.amount,
    offerValiditySeconds: offerValiditySeconds ?? requirements.maxTimeoutSeconds,
  };
}

interface ToolTransport {
  toolName: string;
  resourceUrl: string;
  result?: { content: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean };
}

/**
 * Select only the delivered fields. The top-level MCP metadata includes the receipt.
 *
 * @param transport - Server-side HTTP or MCP context
 * @returns Response to bind, if the transport provided a usable body
 */
function deliveryInput(
  transport: HTTPTransportContext | ToolTransport,
): ResponseDigestInput | undefined {
  if ("toolName" in transport) {
    const result = transport.result;
    if (!result || result.isError || !Array.isArray(result.content)) return;
    const { content, structuredContent, isError } = result;
    return {
      encoding: "jcs",
      body: {
        content,
        ...(structuredContent !== undefined && { structuredContent }),
        ...(isError !== undefined && { isError }),
      },
    };
  }
  if (transport.responseBody === undefined) return;
  const encoded = Object.entries(transport.responseHeaders ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === "content-encoding" &&
      value.trim() !== "" &&
      value.trim().toLowerCase() !== "identity",
  );
  if (!encoded) return { body: transport.responseBody, encoding: "raw" };
}

/**
 * Creates an offer-receipt extension for use with x402ResourceServer.
 *
 * The extension uses the hook system to:
 * 1. Add signed offers to each PaymentRequirements in 402 responses
 * 2. Add signed receipts to settlement responses after successful payment
 *
 * @param issuer - The issuer to use for creating and signing offers and receipts
 * @param getRawRequestBody - Optional accessor for original HTTP bytes captured before parsing
 * @returns ResourceServerExtension that can be registered with x402ResourceServer
 */
export function createOfferReceiptExtension(
  issuer: OfferReceiptIssuer,
  getRawRequestBody?: (request: HTTPTransportContext["request"]) => Uint8Array | undefined,
): ResourceServerExtension {
  return {
    key: OFFER_RECEIPT,

    // `offers` is regenerated on every PaymentRequired response (fresh `validUntil`
    // timestamp and signature), so it is excluded from the client echo subset check.
    dynamicInfoFields: ["offers"],

    // Add signed offers to 402 PaymentRequired response
    enrichPaymentRequiredResponse: async (
      declaration: unknown,
      context: PaymentRequiredContext,
    ): Promise<unknown> => {
      const config = declaration as OfferReceiptDeclaration | undefined;

      // Get resource URL from transport context or payment required response
      const resourceUrl =
        context.paymentRequiredResponse.resource?.url ||
        (context.transportContext as HTTPTransportContext)?.request?.adapter?.getUrl?.();

      if (!resourceUrl) {
        console.warn("[offer-receipt] No resource URL available for signing offers");
        return undefined;
      }

      // Sign offers for each payment requirement
      const offers: SignedOffer[] = [];

      for (let i = 0; i < context.requirements.length; i++) {
        const requirement = context.requirements[i];
        try {
          const offerInput = requirementsToOfferInput(requirement, i, config?.offerValiditySeconds);
          const signedOffer = await issuer.issueOffer(resourceUrl, offerInput);
          offers.push(signedOffer);
        } catch (error) {
          console.error(`[offer-receipt] Failed to sign offer for requirement ${i}:`, error);
        }
      }

      if (offers.length === 0) {
        return undefined;
      }

      // Return extension data per spec structure
      return {
        info: {
          offers,
        },
        schema: OFFER_SCHEMA,
      };
    },

    // Add signed receipt to settlement response
    enrichSettlementResponse: async (
      declaration: unknown,
      context: SettleResultContext,
    ): Promise<unknown> => {
      const config = declaration as OfferReceiptDeclaration | undefined;

      // Skip if settlement failed
      if (!context.result.success) {
        return undefined;
      }

      // Get payer from settlement result
      const payer = context.result.payer;
      if (!payer) {
        console.warn("[offer-receipt] No payer available for signing receipt");
        return undefined;
      }

      // Get network and transaction from settlement result
      const network = context.result.network;
      if (!network) {
        console.warn("[offer-receipt] No network available for signing receipt");
        return undefined;
      }
      const transaction = context.result.transaction;

      const transport = context.transportContext as
        | HTTPTransportContext
        | ToolTransport
        | undefined;
      if (!transport) return undefined;
      const isTool = "toolName" in transport;
      const includeDigest = config?.includeResponseDigest === true;
      const resourceUrl = isTool ? transport.resourceUrl : transport.request?.adapter?.getUrl?.();
      if (!resourceUrl) {
        console.warn("[offer-receipt] No resource URL available for signing receipt");
        return undefined;
      }

      const includeTxHash = config?.includeTxHash === true;
      try {
        const response =
          includeDigest && context.phase === "after-handler" ? deliveryInput(transport) : undefined;
        if (isTool && !response) return undefined;
        if (response && !isTool && getRawRequestBody) {
          response.requestBody = getRawRequestBody(transport.request);
        }
        if (response && config?.includeAmount === true) {
          response.amount =
            context.result.amount ??
            (context.requirements.scheme === "exact" ? context.requirements.amount : undefined);
        }
        const signedReceipt: SignedReceipt = await issuer.issueReceipt(
          resourceUrl,
          payer,
          network,
          includeTxHash ? transaction || undefined : undefined,
          response,
        );
        // Return extension data per spec structure
        return {
          info: {
            receipt: signedReceipt,
          },
          schema: receiptSchema(signedReceipt),
        };
      } catch (error) {
        console.error("[offer-receipt] Failed to sign receipt:", error);
        return undefined;
      }
    },
  };
}

/**
 * Declare offer-receipt extension for a route
 *
 * Use this in route configuration to enable offer-receipt for a specific endpoint.
 *
 * @param config - Optional configuration for the extension
 * @returns Extension declaration object to spread into route config
 */
export function declareOfferReceiptExtension(
  config?: OfferReceiptDeclaration,
): Record<string, OfferReceiptDeclaration> {
  return {
    [OFFER_RECEIPT]: {
      includeTxHash: config?.includeTxHash,
      includeResponseDigest: config?.includeResponseDigest,
      includeAmount: config?.includeAmount,
      offerValiditySeconds: config?.offerValiditySeconds,
    },
  };
}

// ============================================================================
// Issuer Factory Functions
// ============================================================================

/**
 * Create an OfferReceiptIssuer that uses JWS format
 *
 * @param kid - Key identifier DID (e.g., did:web:api.example.com#key-1)
 * @param jwsSigner - JWS signer with sign() function and algorithm
 * @returns OfferReceiptIssuer for use with createOfferReceiptExtension
 */
export function createJWSOfferReceiptIssuer(kid: string, jwsSigner: JWSSigner): OfferReceiptIssuer {
  return {
    kid,
    format: "jws",

    async issueOffer(resourceUrl: string, input: OfferInput) {
      return createOfferJWS(resourceUrl, input, jwsSigner);
    },

    async issueReceipt(
      resourceUrl: string,
      payer: string,
      network: string,
      transaction?: string,
      response?: ResponseDigestInput,
    ) {
      return createReceiptJWS({ resourceUrl, payer, network, transaction, response }, jwsSigner);
    },
  };
}

/**
 * Create an OfferReceiptIssuer that uses EIP-712 format
 *
 * @param kid - Key identifier DID (e.g., did:pkh:eip155:1:0x...)
 * @param signTypedData - Function to sign EIP-712 typed data
 * @returns OfferReceiptIssuer for use with createOfferReceiptExtension
 */
export function createEIP712OfferReceiptIssuer(
  kid: string,
  signTypedData: SignTypedDataFn,
): OfferReceiptIssuer {
  return {
    kid,
    format: "eip712",

    async issueOffer(resourceUrl: string, input: OfferInput) {
      return createOfferEIP712(resourceUrl, input, signTypedData);
    },

    async issueReceipt(
      resourceUrl: string,
      payer: string,
      network: string,
      transaction?: string,
      response?: ResponseDigestInput,
    ) {
      return createReceiptEIP712(
        { resourceUrl, payer, network, transaction, response },
        signTypedData,
      );
    },
  };
}

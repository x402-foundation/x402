/**
 * x402 Offer/Receipt Extension
 */

// Types
export {
  OFFER_RECEIPT,
  type SignatureFormat,
  type Signer,
  type JWSSigner,
  type EIP712Signer,
  type OfferPayload,
  type SignedOffer,
  type JWSSignedOffer,
  type EIP712SignedOffer,
  type ReceiptPayload,
  type SignedReceipt,
  type JWSSignedReceipt,
  type EIP712SignedReceipt,
  type OfferReceiptDeclaration,
  type OfferReceiptIssuer,
  type OfferInput,
  type ReceiptInput,
  isJWSSignedOffer,
  isEIP712SignedOffer,
  isJWSSignedReceipt,
  isEIP712SignedReceipt,
  isJWSSigner,
  isEIP712Signer,
} from "./types";

// Signing utilities and offer/receipt creation
export {
  // Canonicalization
  canonicalize,
  hashCanonical,
  getCanonicalBytes,
  // JWS
  createJWS,
  extractJWSHeader,
  extractJWSPayload,
  // EIP-712
  createOfferDomain,
  createReceiptDomain,
  OFFER_TYPES,
  RECEIPT_TYPES,
  prepareOfferForEIP712,
  prepareReceiptForEIP712,
  hashOfferTypedData,
  hashReceiptTypedData,
  signOfferEIP712,
  signReceiptEIP712,
  type SignTypedDataFn,
  // Network utilities
  extractEIP155ChainId,
  convertNetworkStringToCAIP2,
  extractChainIdFromCAIP2,
  // Offer creation
  createOfferJWS,
  createOfferEIP712,
  extractOfferPayload,
  // Receipt creation
  createReceiptJWS,
  createReceiptEIP712,
  extractReceiptPayload,
} from "./signing";

// Server extension and factory functions
export {
  createOfferReceiptExtension,
  declareOfferReceiptExtension,
  createJWSOfferReceiptIssuer,
  createEIP712OfferReceiptIssuer,
} from "./server";

// Client utilities for extracting offers/receipts
export {
  decodeSignedOffers,
  extractOffersFromPaymentRequired,
  extractReceiptFromResponse,
  findAcceptsObjectFromSignedOffer,
  verifyReceiptMatchesOffer,
  type DecodedOffer,
} from "./client";

// Verification utilities (exported from signing.ts)
export {
  verifyOfferSignatureEIP712,
  verifyReceiptSignatureEIP712,
  verifyOfferSignatureJWS,
  verifyReceiptSignatureJWS,
  verifyOfferSignatureJWSWithHeaderJwk,
  verifyReceiptSignatureJWSWithHeaderJwk,
  type EIP712VerificationResult,
  type JWSVerificationResult,
} from "./signing";

// DID resolution utilities
export { extractPublicKeyFromKid } from "./did";

// ML-DSA-65 JWS support (spec §3.3.1): AKP JWK handling, signer, did:web
// key resolution and verification (bypasses jose, which has no AKP support)
export {
  ML_DSA_65_ALG,
  ML_DSA_65_PUBLIC_KEY_LENGTH,
  ML_DSA_65_SIGNATURE_LENGTH,
  ML_DSA_65_SEED_LENGTH,
  publicKeyToAkpJwk,
  keyPairToAkpJwk,
  assertPublicAkpJwk,
  akpJwkToPublicKey,
  createMlDsa65Signer,
  generateMlDsa65KeyPair,
  resolveAkpJwkFromDidWeb,
  calculateAkpJwkThumbprint,
  verifyMlDsa65JWS,
  verifyMlDsa65JWSWithHeaderJwk,
  verifyOfferMlDsa65,
  verifyReceiptMlDsa65,
  verifyOfferMlDsa65WithHeaderJwk,
  verifyReceiptMlDsa65WithHeaderJwk,
  type AkpJwk,
  type MlDsa65SignerOptions,
  type AkpKeyResolver,
  type MlDsa65JWSVerificationResult,
} from "./ml-dsa";

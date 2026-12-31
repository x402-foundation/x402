import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  VerifyResponse,
} from "@x402/core/types";
import {
  ContractCallBuilder,
  HttpHandler,
  PublicKey,
  SpeculativeClient,
  type Deploy,
  type Transaction,
} from "casper-js-sdk";
import { SCHEME_UPTO, type NetworkConfig } from "../../constants";
import { buildUptoPermit2Digest, parseCanonicalU256, parseCanonicalU64 } from "../../permit2";
import {
  getUptoContracts,
  parseUptoPayload,
  type FacilitatorCasperSigner,
  type UptoCasperPayload,
  type UptoContracts,
} from "../../types";
import { bytesToHex, hexToBytes, isCanonicalSecp256k1Signature } from "../../utils";
import { buildSettleArgs, revertReason } from "./args";
import {
  ErrFacilitatorMismatch,
  ErrInsufficientFunds,
  ErrInvalidDeadline,
  ErrInvalidNetwork,
  ErrInvalidPayload,
  ErrPermit2AllowanceRequired,
  ErrPermit2AmountMismatch,
  ErrPermit2DeadlineExpired,
  ErrPermit2InvalidNonce,
  ErrPermit2InvalidSignature,
  ErrPermit2InvalidSpender,
  ErrPermit2NotYetValid,
  ErrPermit2Paused,
  ErrPermit2RecipientMismatch,
  ErrPermit2SimulationFailed,
  ErrPermit2TokenMismatch,
  ErrPreflightFailed,
  ErrSelfPayment,
  ErrSettlementExceedsAmount,
  ErrUnsupportedScheme,
} from "./errors";
import type { ChainReader, ChainView } from "./state";
import type { Verified } from "./types";

/**
 * Selects the Phase 3 amount rule: at verify requirements.amount is the signed
 * maximum; at settle it is the amount to charge.
 */
export type VerifyPhase = "verify" | "settle";

/** Scheme internals verification needs. */
export type VerifyDeps = {
  signer: FacilitatorCasperSigner;
  limitedPaymentMotes: number;
  deadlineSkewSeconds: number;
  chainReader: ChainReader;
  /** The facilitator's accounts as lowercase 00-tagged addresses. */
  facilitatorAddresses(network: Network): string[];
};

export type VerifyResult =
  | { ok: true; verified: Verified }
  | { ok: false; response: VerifyResponse };

/** The least time a deadline must leave to settle, matching Casper's block time. */
export const MIN_SETTLE_WINDOW_SECONDS = 8n;

/** TTL of the simulation deploy: it is fully signed, so keep it short-lived. */
const SIMULATION_TTL_MS = 16_000;

/** TTL of the settle TransactionV1. */
const SETTLE_TRANSACTION_TTL_MS = 15 * 60_000;

const WIRE_ADDRESS_REGEX = /^(00|01)[0-9a-f]{64}$/;
const SIGNATURE_HEX_REGEX = /^[0-9a-fA-F]{130}$/;

const SECP256K1_ORDER = BigInt(
  "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
);

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Builds an invalid verify result.
 *
 * @param reason - Error reason.
 * @param payer - Payer, once the payload has parsed.
 * @param message - Detail message.
 * @returns Invalid result.
 */
function reject(reason: string, payer: string | undefined, message: string): VerifyResult {
  return {
    ok: false,
    response: { isValid: false, invalidReason: reason, invalidMessage: message, payer },
  };
}

/** The signer's key is not the witness.facilitator account, so the proxy would reject the call. */
export class SettlingAccountMismatchError extends Error {
  /**
   * Creates the error.
   *
   * @param message - Detail message.
   */
  constructor(message: string) {
    super(message);
    this.name = "SettlingAccountMismatchError";
  }
}

/**
 * Runs Phase 3 in spec order. At "settle" step 4 is replaced by
 * requirements.amount <= permitted.amount, and steps 8–10 use requirements.amount.
 * A zero settlement stops after step 4: no funds move and nothing is submitted,
 * so steps 5–10 do not apply and the chain is not read.
 *
 * @param deps - Scheme internals.
 * @param payload - Payment payload.
 * @param requirements - Payment requirements.
 * @param phase - Verify or settle.
 * @returns The verified payment, or the invalid response.
 */
export async function verifyUpto(
  deps: VerifyDeps,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  phase: VerifyPhase,
): Promise<VerifyResult> {
  // 1. Scheme, network, payload parsing.
  if (payload.accepted.scheme !== SCHEME_UPTO) {
    return reject(
      ErrUnsupportedScheme,
      undefined,
      `unsupported scheme: ${payload.accepted.scheme}`,
    );
  }
  if (payload.accepted.network !== requirements.network) {
    return reject(
      ErrInvalidNetwork,
      undefined,
      `network mismatch: payload=${payload.accepted.network} requirements=${requirements.network}`,
    );
  }
  const network = requirements.network;
  let contracts: UptoContracts;
  let networkConfig: NetworkConfig;
  try {
    contracts = getUptoContracts(network);
    networkConfig = await deps.signer.getNetworkConfig(network);
  } catch (err) {
    return reject(ErrInvalidNetwork, undefined, errorMessage(err));
  }

  let p: UptoCasperPayload;
  try {
    p = parseUptoPayload(payload.payload);
  } catch (err) {
    return reject(ErrInvalidPayload, undefined, errorMessage(err));
  }
  const auth = p.permit2Authorization;
  const payer = auth.from;
  let parsed: ParsedAuthorization;
  try {
    parsed = parseAuthorization(p);
  } catch (err) {
    return reject(ErrInvalidPayload, payer, errorMessage(err));
  }

  // 2. Bindings. Payload addresses are lowercase; requirements may not be.
  const asset = requirements.asset.toLowerCase();
  const payTo = requirements.payTo.toLowerCase();
  if (auth.permitted.token !== "01" + asset) {
    return reject(
      ErrPermit2TokenMismatch,
      payer,
      `permitted.token=${auth.permitted.token} asset=${requirements.asset}`,
    );
  }
  if (auth.witness.to !== payTo) {
    return reject(
      ErrPermit2RecipientMismatch,
      payer,
      `witness.to=${auth.witness.to} payTo=${requirements.payTo}`,
    );
  }
  const rawExtraFacilitator = requirements.extra?.facilitatorAddress;
  const extraFacilitator = typeof rawExtraFacilitator === "string" ? rawExtraFacilitator : "";
  if (auth.witness.facilitator !== extraFacilitator.toLowerCase()) {
    return reject(
      ErrFacilitatorMismatch,
      payer,
      `witness.facilitator=${auth.witness.facilitator} extra.facilitatorAddress=${extraFacilitator}`,
    );
  }
  if (!deps.facilitatorAddresses(network).includes(auth.witness.facilitator)) {
    return reject(
      ErrFacilitatorMismatch,
      payer,
      `witness.facilitator=${auth.witness.facilitator} is not an account of this facilitator`,
    );
  }
  if (auth.spender !== "01" + contracts.proxyPackage.toLowerCase()) {
    return reject(
      ErrPermit2InvalidSpender,
      payer,
      `spender=${auth.spender} is not the canonical proxy`,
    );
  }
  if (auth.from === payTo) {
    return reject(ErrSelfPayment, payer, "from equals payTo");
  }

  // 3. Signature.
  let signature: { signature: Uint8Array; publicKey: PublicKey };
  try {
    signature = verifySignature(p, network, contracts.permit2Package);
  } catch (err) {
    return reject(ErrPermit2InvalidSignature, payer, errorMessage(err));
  }

  // 4. Amount.
  let requiredAmount: bigint | undefined;
  let amountError: unknown;
  try {
    requiredAmount = parseCanonicalU256(requirements.amount);
  } catch (err) {
    amountError = err;
  }
  if (phase === "verify") {
    if (requiredAmount === undefined || requiredAmount !== parsed.permittedAmount) {
      return reject(
        ErrPermit2AmountMismatch,
        payer,
        `permitted.amount=${auth.permitted.amount} requirements.amount=${requirements.amount}`,
      );
    }
  } else if (requiredAmount === undefined) {
    return reject(
      ErrInvalidPayload,
      payer,
      `invalid requirements.amount: ${errorMessage(amountError)}`,
    );
  } else if (requiredAmount > parsed.permittedAmount) {
    return reject(
      ErrSettlementExceedsAmount,
      payer,
      `requirements.amount=${requirements.amount} exceeds permitted.amount=${auth.permitted.amount}`,
    );
  }

  const v: Verified = {
    ...parsed,
    ...signature,
    payload: p,
    payer,
    network,
    networkConfig,
    contracts,
    transferAmount: requiredAmount,
  };

  // Zero settlement: no funds move and nothing is submitted, so steps 5–10 do not apply.
  if (phase === "settle" && v.transferAmount === 0n) return { ok: true, verified: v };

  // 5–9. Chain state, read at one state root.
  let view: ChainView;
  try {
    view = await deps.chainReader(networkConfig.rpcUrl, contracts, asset, v.from, v.nonce);
  } catch (err) {
    return reject(ErrPreflightFailed, payer, errorMessage(err));
  }
  const chainFailure = checkChainView(
    view,
    v,
    requirements.maxTimeoutSeconds,
    deps.deadlineSkewSeconds,
  );
  if (chainFailure) return chainFailure;

  // 10. Simulate the exact settle call. The spec says SHOULD whenever a node
  // serving speculative_exec is available, so it runs when one is configured.
  if (v.transferAmount > 0n) {
    const speculativeRpcUrl = deps.signer.getSpeculativeRpcUrl(network);
    if (speculativeRpcUrl) {
      const simulationFailure = await simulateSettle(deps, v, speculativeRpcUrl);
      if (simulationFailure) return simulationFailure;
    }
  }
  return { ok: true, verified: v };
}

type ParsedAuthorization = Pick<
  Verified,
  "permittedAmount" | "nonce" | "deadline" | "validAfter" | "from" | "token" | "to" | "facilitator"
>;

/**
 * Decodes a 66-char lowercase tagged address.
 *
 * @param name - Field name for error messages.
 * @param value - Address hex.
 * @returns The 33 address bytes.
 */
function decodeAddress(name: string, value: string): Uint8Array {
  if (!WIRE_ADDRESS_REGEX.test(value)) {
    throw new Error(
      `invalid ${name}: ${JSON.stringify(value)} is not a 33-byte lowercase hex address tagged 00 or 01`,
    );
  }
  return hexToBytes(value);
}

/**
 * Parses a number field, prefixing failures with the field name.
 *
 * @param name - Field name for error messages.
 * @param parse - Parser to run.
 * @returns The parsed value.
 */
function parseNumber(name: string, parse: () => bigint): bigint {
  try {
    return parse();
  } catch (err) {
    throw new Error(`invalid ${name}: ${errorMessage(err)}`);
  }
}

/**
 * Decodes every address and number of the payload; any failure is invalid_payload.
 *
 * @param p - Upto payload.
 * @returns Parsed fields.
 */
function parseAuthorization(p: UptoCasperPayload): ParsedAuthorization {
  const a = p.permit2Authorization;
  const from = decodeAddress("from", a.from);
  const token = decodeAddress("permitted.token", a.permitted.token);
  decodeAddress("spender", a.spender);
  const to = decodeAddress("witness.to", a.witness.to);
  const facilitator = decodeAddress("witness.facilitator", a.witness.facilitator);
  if (from[0] !== 0x00) {
    throw new Error("invalid from: must be an account address (tag 00)");
  }
  return {
    from,
    token,
    to,
    facilitator,
    permittedAmount: parseNumber("permitted.amount", () => parseCanonicalU256(a.permitted.amount)),
    nonce: parseNumber("nonce", () => parseCanonicalU256(a.nonce)),
    deadline: parseNumber("deadline", () => parseCanonicalU64(a.deadline)),
    validAfter: parseNumber("witness.validAfter", () => parseCanonicalU64(a.witness.validAfter)),
  };
}

/**
 * Checks the signature format: secp256k1 scalars must be in range and s low.
 *
 * @param sig - 65-byte tagged signature.
 */
function validateSignatureFormat(sig: Uint8Array) {
  if (sig[0] === 0x01) return;
  if (sig[0] !== 0x02) {
    throw new Error(`unsupported Casper signature algorithm tag 0x${sig[0].toString(16)}`);
  }
  const r = BigInt("0x" + bytesToHex(sig.slice(1, 33)));
  const s = BigInt("0x" + bytesToHex(sig.slice(33)));
  if (r === 0n || r >= SECP256K1_ORDER) throw new Error("invalid secp256k1 signature r scalar");
  if (s === 0n || s >= SECP256K1_ORDER) throw new Error("invalid secp256k1 signature s scalar");
  if (!isCanonicalSecp256k1Signature(sig)) {
    throw new Error("non-canonical secp256k1 signature (high s)");
  }
}

/**
 * Checks Phase 3 step 3 and returns the decoded signature and public key.
 *
 * @param p - Upto payload.
 * @param network - CAIP-2 network.
 * @param permit2Package - Permit2 package hash.
 * @returns Signature bytes and public key.
 */
function verifySignature(
  p: UptoCasperPayload,
  network: string,
  permit2Package: string,
): { signature: Uint8Array; publicKey: PublicKey } {
  let publicKey: PublicKey;
  try {
    publicKey = PublicKey.fromHex(p.publicKey);
  } catch {
    throw new Error("invalid public key");
  }
  if (p.publicKey.length !== publicKey.bytes().length * 2) {
    throw new Error("invalid public key");
  }
  if (!SIGNATURE_HEX_REGEX.test(p.signature)) {
    throw new Error("signature must be 65 bytes hex");
  }
  const signature = hexToBytes(p.signature);
  if (signature[0] !== publicKey.bytes()[0]) {
    throw new Error("signature and public key algorithm tags must match");
  }
  validateSignatureFormat(signature);
  if (p.permit2Authorization.from !== "00" + publicKey.accountHash().toHex()) {
    throw new Error("from is not the account of publicKey");
  }
  const digest = buildUptoPermit2Digest(network, permit2Package, p.permit2Authorization);
  let ok: boolean;
  try {
    ok = publicKey.verifySignature(digest, signature);
  } catch (err) {
    throw new Error(`signature verification failed: ${errorMessage(err)}`);
  }
  if (!ok) throw new Error("signature verification failed");
  return { signature, publicKey };
}

/**
 * Applies Phase 3 steps 5–9 against chain time and state.
 *
 * @param view - Chain view.
 * @param v - Verified payment.
 * @param maxTimeoutSeconds - requirements.maxTimeoutSeconds.
 * @param deadlineSkewSeconds - Clock skew allowed beyond maxTimeoutSeconds.
 * @returns The invalid result, or undefined.
 */
function checkChainView(
  view: ChainView,
  v: Verified,
  maxTimeoutSeconds: number,
  deadlineSkewSeconds: number,
): VerifyResult | undefined {
  const now = view.chainTime;
  if (now < v.validAfter) {
    return reject(
      ErrPermit2NotYetValid,
      v.payer,
      `chain time ${now} is before validAfter ${v.validAfter}`,
    );
  }
  if (now > v.deadline) {
    return reject(
      ErrPermit2DeadlineExpired,
      v.payer,
      `chain time ${now} is after deadline ${v.deadline}`,
    );
  }
  const remaining = v.deadline - now;
  if (remaining < MIN_SETTLE_WINDOW_SECONDS) {
    return reject(
      ErrInvalidDeadline,
      v.payer,
      `deadline ${v.deadline} leaves under ${MIN_SETTLE_WINDOW_SECONDS} seconds to settle at chain time ${now}`,
    );
  }
  const maxTimeout =
    Number.isFinite(maxTimeoutSeconds) && maxTimeoutSeconds > 0
      ? BigInt(Math.trunc(maxTimeoutSeconds))
      : 0n;
  const skew = BigInt(Math.trunc(deadlineSkewSeconds));
  // Compared as Go does, so the bound cannot overflow there either.
  if (remaining > maxTimeout && remaining - maxTimeout > skew) {
    return reject(
      ErrInvalidDeadline,
      v.payer,
      `deadline ${v.deadline} is later than chain time ${now} + maxTimeoutSeconds ${maxTimeout} + skew ${skew}`,
    );
  }
  if (view.nonceUsed) {
    return reject(ErrPermit2InvalidNonce, v.payer, "Permit2 nonce is already used");
  }
  // Zero settlements return before the chain is read, so this only applies to a
  // verify of an authorization with permitted.amount 0: it has nothing to pause,
  // approve or fund.
  if (v.transferAmount === 0n) return undefined;
  if (view.paused) return reject(ErrPermit2Paused, v.payer, "Permit2 is paused");
  if (view.allowance < v.transferAmount) {
    return reject(
      ErrPermit2AllowanceRequired,
      v.payer,
      `Permit2 allowance ${view.allowance} is below ${v.transferAmount}`,
    );
  }
  if (view.balance < v.transferAmount) {
    return reject(
      ErrInsufficientFunds,
      v.payer,
      `balance ${view.balance} is below ${v.transferAmount}`,
    );
  }
  return undefined;
}

/**
 * Returns the key the signer settles with, which must be the account signed as
 * witness.facilitator: the proxy rejects any other caller.
 *
 * @param deps - Scheme internals.
 * @param v - Verified payment.
 * @returns Facilitator public key.
 */
function settlingPublicKey(deps: VerifyDeps, v: Verified): PublicKey {
  let publicKeyHex: string;
  try {
    publicKeyHex = deps.signer.getPublicKeyHex(v.network as Network);
  } catch (err) {
    throw new Error(`no facilitator public key: ${errorMessage(err)}`);
  }
  if (!publicKeyHex) throw new Error("no facilitator public key");
  let publicKey: PublicKey;
  try {
    publicKey = PublicKey.fromHex(publicKeyHex);
  } catch (err) {
    throw new Error(`invalid facilitator public key: ${errorMessage(err)}`);
  }
  const account = "00" + publicKey.accountHash().toHex();
  const facilitator = v.payload.permit2Authorization.witness.facilitator;
  if (account !== facilitator) {
    throw new SettlingAccountMismatchError(
      `settling account is not witness.facilitator: signer account ${account}, witness.facilitator ${facilitator}`,
    );
  }
  return publicKey;
}

/**
 * Builds the unsigned call to the proxy package's settle entry point for
 * v.transferAmount, from the facilitator account: a legacy deploy for
 * simulation (TTL 16 seconds) or a TransactionV1 to settle (TTL 15 minutes).
 *
 * @param deps - Scheme internals.
 * @param v - Verified payment.
 * @param mode - "deploy" or "transaction-v1".
 * @returns Unsigned transaction.
 * @throws SettlingAccountMismatchError if the signer is not witness.facilitator.
 */
export function buildSettleCall(
  deps: VerifyDeps,
  v: Verified,
  mode: "deploy" | "transaction-v1",
): Transaction {
  const publicKey = settlingPublicKey(deps, v);
  const builder = new ContractCallBuilder()
    .from(publicKey)
    .byPackageHash(v.contracts.proxyPackage)
    .entryPoint("settle")
    .runtimeArgs(buildSettleArgs(v, v.transferAmount))
    .chainName(v.networkConfig.chainName)
    .payment(deps.limitedPaymentMotes)
    .ttl(mode === "deploy" ? SIMULATION_TTL_MS : SETTLE_TRANSACTION_TTL_MS);
  return mode === "deploy" ? builder.buildFor1_5() : builder.build();
}

/**
 * Speculatively executes the proxy settle call for v.transferAmount from the
 * facilitator account. The deploy is never broadcast.
 *
 * @param deps - Scheme internals.
 * @param v - Verified payment.
 * @param speculativeRpcUrl - Speculative execution RPC URL.
 * @returns The invalid result, or undefined.
 */
async function simulateSettle(
  deps: VerifyDeps,
  v: Verified,
  speculativeRpcUrl: string,
): Promise<VerifyResult | undefined> {
  const fail = (message: string) => reject(ErrPermit2SimulationFailed, v.payer, message);
  let deploy: Deploy | undefined;
  try {
    const transaction = buildSettleCall(deps, v, "deploy");
    await deps.signer.signTransaction(transaction, v.network as Network);
    deploy = transaction.getDeploy();
  } catch (err) {
    if (err instanceof SettlingAccountMismatchError) {
      return reject(ErrFacilitatorMismatch, v.payer, err.message);
    }
    return fail(errorMessage(err));
  }
  if (!deploy) return fail("buildFor1_5 did not produce a deploy");

  let result;
  try {
    result = await SpeculativeClient.newSpeculativeClient(
      new HttpHandler(speculativeRpcUrl),
    ).speculativeExec("1", deploy);
  } catch (err) {
    return fail(errorMessage(err));
  }
  const execution = result.executionResult;
  if (!execution) {
    const raw = result.rawJSON === undefined ? "" : `: ${JSON.stringify(result.rawJSON)}`;
    return fail(`speculative execution returned an unrecognized response${raw}`);
  }
  if (typeof execution.errorMessage === "string") {
    // Only listed reverts carry their own reason; any other simulation
    // failure is permit2_simulation_failed (spec Phase 3 step 10).
    return reject(
      revertReason(execution.errorMessage) ?? ErrPermit2SimulationFailed,
      v.payer,
      `speculative execution failed: ${execution.errorMessage}`,
    );
  }
  if (!execution.effects?.length) {
    return fail("speculative execution returned no effects, so the settlement cannot be confirmed");
  }
  return undefined;
}

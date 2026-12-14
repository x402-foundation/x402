import type { Network } from "@x402/core/types";
import {
  CLEARING_ACCOUNTS_PATH,
  CLEARING_CANONICAL_OPERATOR_URLS,
  CLEARING_CURRENT_EPOCH_PATH,
  CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS,
  CLEARING_DEPLOYMENT_PATH,
  CLEARING_EPOCHS_PATH,
  CLEARING_KEY_HEADER,
  CLEARING_MAX_RESPONSE_BYTES,
  CLEARING_MAX_TIMEOUT_MS,
  CLEARING_PREPARE_PATH,
  CLEARING_REFUSAL_HEADER,
  CLEARING_WITHDRAWALS_PATH,
} from "./constants";
import { deploymentChainId, deploymentId, validateDeployment } from "./signature";
import {
  type ClearingAccountView,
  type ClearingCredit,
  type ClearingPayout,
  type ClearingWithdrawal,
  type ClearingWithdrawalRequest,
  type CurrentEpochResponse,
  type FeeQuote,
  type PrepareResponse,
  type PrepareTypedData,
  type PrepareTypedDomain,
  type PrepareTypedField,
  type PreviousState,
  type ResolvedClearingDeployment,
  isRecord,
  normalizeOperatorUrl,
  parseAccountViewResponse,
  parseBytes32,
  parseCanonicalSignature,
  parseCredit,
  parseCurrentEpochResponse,
  parseEntry,
  parsePayoutResponse,
  parseState,
  parseStrictAddress,
  parseU64String,
  parseWithdrawalResponse,
} from "./types";

const REFUSAL_CODE_RE = /^[a-z0-9_.-]{1,64}$/i;

/** Options for fetching deployment metadata from a clearing operator. */
export interface FetchClearingDeploymentOptions {
  /** Optional operator base URL override (defaults to `CLEARING_CANONICAL_OPERATOR_URLS[network]`). */
  operatorUrl?: string;
  /** Optional access key (or async supplier) sent as `Micropayments-Key`. */
  accessKey?: string | (() => string | Promise<string>);
  /** Optional custom `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Optional AbortSignal to cancel the request. */
  signal?: AbortSignal;
  /** Optional request timeout in milliseconds (default 15,000). */
  timeoutMs?: number;
}

/** Structured error thrown when an operator call fails. */
export class ClearingOperatorError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  /**
   * Constructs a `ClearingOperatorError` with a stable machine-readable code.
   *
   * @param code - Stable error code (`gateway_error`, `malformed_response`, `transport_error`, or operator refusal code)
   * @param message - Plain diagnostic message that never echoes raw credentials or full bodies
   * @param options - Optional HTTP status and retry-after duration
   * @param options.status - HTTP status code, if a response was received
   * @param options.retryAfterSeconds - Parsed Retry-After seconds, when present
   */
  constructor(
    code: string,
    message: string,
    options?: { status?: number; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = "ClearingOperatorError";
    this.code = code;
    this.status = options?.status;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

/**
 * Invokes `globalThis.fetch` without binding `this` to a wrapper object (required in edge runtimes).
 *
 * @param input - Request URL or Request object
 * @param init - Fetch init options
 * @returns Fetch response promise
 */
function defaultFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  return globalThis.fetch(input, init);
}

/**
 * Builds an AbortSignal combining an optional caller signal and a millisecond timeout.
 *
 * @param timeoutMs - Request timeout in milliseconds
 * @param callerSignal - Optional caller-supplied AbortSignal
 * @returns Combined AbortSignal
 */
function buildRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

/**
 * Reads a response body up to `maxBytes` without buffering unbounded data.
 *
 * @param response - Fetch response object
 * @param maxBytes - Maximum permitted UTF-8 byte length
 * @returns Response body decoded as UTF-8 text
 */
async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) {
      throw new ClearingOperatorError("malformed_response", "operator response body too large", {
        status: response.status,
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ClearingOperatorError("malformed_response", "operator response body too large", {
          status: response.status,
        });
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof ClearingOperatorError) {
      throw err;
    }
    throw new ClearingOperatorError("transport_error", "operator: failed to read response body");
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw new ClearingOperatorError("malformed_response", "operator: response is not valid UTF-8", {
      status: response.status,
    });
  }
}

/**
 * Parses an operator refusal JSON payload into a `ClearingOperatorError`.
 *
 * @param status - HTTP status code
 * @param headers - Response headers
 * @param text - Raw response body text
 * @returns `ClearingOperatorError` with refusal or malformed code
 */
function parseRefusal(status: number, headers: Headers, text: string): ClearingOperatorError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new ClearingOperatorError(
      "malformed_response",
      `operator: malformed refusal body: HTTP ${status}`,
      { status },
    );
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) {
    return new ClearingOperatorError(
      "malformed_response",
      `operator: malformed refusal body: HTTP ${status}`,
      { status },
    );
  }
  const code = parsed.error.code;
  if (typeof code !== "string" || !REFUSAL_CODE_RE.test(code)) {
    return new ClearingOperatorError(
      "malformed_response",
      `operator: refusal has invalid code: HTTP ${status}`,
      { status },
    );
  }
  const retryRaw = headers.get("retry-after")?.trim();
  const retryAfterSeconds =
    retryRaw && /^\d+$/.test(retryRaw) ? Number.parseInt(retryRaw, 10) : undefined;
  return new ClearingOperatorError(code, `operator refused: ${code}`, {
    status,
    retryAfterSeconds,
  });
}

/**
 * Resolves an optional static or dynamic access key, bounded by `signal`.
 *
 * @param accessKey - Static key string or async getter
 * @param signal - Request AbortSignal bounding key resolution
 * @returns Non-empty key string, or undefined
 */
async function resolveAccessKey(
  accessKey: string | (() => string | Promise<string>) | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!accessKey) {
    return undefined;
  }
  if (signal.aborted) {
    throw new ClearingOperatorError("transport_error", "operator: access key supplier aborted");
  }
  let value: unknown;
  try {
    if (typeof accessKey === "function") {
      let onAbort: (() => void) | undefined;
      try {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            reject(
              new ClearingOperatorError("transport_error", "operator: access key supplier aborted"),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
        value = await Promise.race([Promise.resolve().then(() => accessKey()), abortPromise]);
      } finally {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    } else {
      value = accessKey;
    }
  } catch (err) {
    if (err instanceof ClearingOperatorError) {
      throw err;
    }
    throw new ClearingOperatorError("transport_error", "operator: access key supplier failed");
  }
  if (typeof value !== "string") {
    throw new ClearingOperatorError(
      "transport_error",
      "operator: access key must resolve to a string",
    );
  }
  return value.length > 0 ? value : undefined;
}

/**
 * Sends a single non-redirecting JSON HTTP request to the operator and parses the response JSON.
 *
 * @param url - Full request URL
 * @param options - Request options
 * @param options.method - HTTP method
 * @param options.body - Optional JSON body string
 * @param options.accessKey - Optional access key or supplier
 * @param options.fetchFn - Fetch implementation
 * @param options.timeoutMs - Request timeout in milliseconds
 * @param options.signal - Optional AbortSignal
 * @param options.acceptedStatuses - Accepted HTTP success status codes (default `[200]`)
 * @param options.parseUnmarkedRefusal - Parse JSON `{ error: { code } }` even without `Micropayments-Refusal` header
 * @returns Parsed JSON body
 */
async function sendOperatorJson(
  url: string,
  options: {
    method: "GET" | "POST";
    body?: string;
    accessKey?: string | (() => string | Promise<string>);
    fetchFn: typeof globalThis.fetch;
    timeoutMs: number;
    signal?: AbortSignal;
    acceptedStatuses?: readonly number[];
    parseUnmarkedRefusal?: boolean;
  },
): Promise<unknown> {
  const signal = buildRequestSignal(options.timeoutMs, options.signal);
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const key = await resolveAccessKey(options.accessKey, signal);
  if (key) {
    headers[CLEARING_KEY_HEADER] = key;
  }

  const fetchFn = options.fetchFn;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: options.method,
      headers,
      body: options.body,
      redirect: "manual",
      signal,
    });
  } catch {
    throw new ClearingOperatorError("transport_error", "operator: transport request failed");
  }

  // Never follow redirects so credentials and signed payment bodies reach only the pinned origin.
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClearingOperatorError(
      "gateway_error",
      `operator gateway error: HTTP ${response.status}`,
      { status: response.status },
    );
  }

  const acceptedStatuses = options.acceptedStatuses ?? [200];
  const isOk = acceptedStatuses.includes(response.status);
  const refused = response.headers.get(CLEARING_REFUSAL_HEADER)?.trim().toLowerCase() === "true";
  if (!isOk && !refused && !options.parseUnmarkedRefusal) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClearingOperatorError(
      "gateway_error",
      `operator gateway error: HTTP ${response.status}`,
      { status: response.status },
    );
  }

  const text = await readBoundedText(response, CLEARING_MAX_RESPONSE_BYTES);
  if (!isOk) {
    const parsedError = parseRefusal(response.status, response.headers, text);
    if (!refused && parsedError.code === "malformed_response") {
      throw new ClearingOperatorError(
        "gateway_error",
        `operator gateway error: HTTP ${response.status}`,
        { status: response.status },
      );
    }
    throw parsedError;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new ClearingOperatorError(
      "malformed_response",
      `operator: malformed response body: HTTP ${response.status}`,
      { status: response.status },
    );
  }
}

/**
 * Parses a typed-data field descriptor from `POST /v1/payments:prepare`.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `PrepareTypedField`
 */
function parseTypedField(raw: unknown): PrepareTypedField {
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.type !== "string") {
    throw new Error("clearing: invalid typedData field");
  }
  return { name: raw.name, type: raw.type };
}

/**
 * Parses a typed-data domain object from `POST /v1/payments:prepare`.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `PrepareTypedDomain`
 */
function parseTypedDomain(raw: unknown): PrepareTypedDomain {
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.version !== "string") {
    throw new Error("clearing: invalid typedData domain");
  }
  return {
    name: raw.name,
    version: raw.version,
    chainId: parseU64String(raw.chainId).toString(),
    verifyingContract: parseStrictAddress(raw.verifyingContract),
    salt: parseBytes32(raw.salt),
  };
}

/**
 * Parses a `PrepareTypedData` section from `POST /v1/payments:prepare`.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `PrepareTypedData`
 */
function parsePrepareTypedData(raw: unknown): PrepareTypedData {
  if (!isRecord(raw) || !isRecord(raw.types) || typeof raw.primaryType !== "string") {
    throw new Error("clearing: invalid typedData");
  }
  const types = Object.create(null) as Record<string, PrepareTypedField[]>;
  for (const [typeName, fields] of Object.entries(raw.types)) {
    if (!Array.isArray(fields)) {
      throw new Error("clearing: typedData type fields must be an array");
    }
    types[typeName] = fields.map(parseTypedField);
  }
  return {
    types,
    primaryType: raw.primaryType,
    domain: parseTypedDomain(raw.domain),
    message: parseState(raw.message),
  };
}

/**
 * Parses `previous` state metadata returned by `POST /v1/payments:prepare`.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `PreviousState`
 */
function parsePreviousState(raw: unknown): PreviousState {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
    throw new Error("clearing: invalid previous state");
  }
  const payments = raw.payments == null ? null : parseBytes32(raw.payments);
  const payerSignature =
    raw.payerSignature == null ? null : parseCanonicalSignature(raw.payerSignature);
  return {
    cumulativeDebit: parseU64String(raw.cumulativeDebit).toString(),
    payments,
    payerSignature,
    entries: raw.entries.map(parseEntry),
  };
}

/**
 * Parses an optional `fee` quote returned by `POST /v1/payments:prepare`.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `FeeQuote` or null
 */
function parseFeeQuote(raw: unknown): FeeQuote | null {
  if (raw == null) {
    return null;
  }
  if (!isRecord(raw)) {
    throw new Error("clearing: invalid fee quote");
  }
  return {
    account: parseStrictAddress(raw.account),
    amount: parseU64String(raw.amount).toString(),
  };
}

/**
 * Parses and validates the full `POST /v1/payments:prepare` response.
 *
 * @param raw - Unknown decoded JSON
 * @returns Validated `PrepareResponse`
 */
export function parsePrepareResponse(raw: unknown): PrepareResponse {
  if (
    !isRecord(raw) ||
    !isRecord(raw.next) ||
    !Array.isArray(raw.credits) ||
    !Array.isArray(raw.entries)
  ) {
    throw new Error("clearing: malformed prepare response");
  }
  return {
    typedData: parsePrepareTypedData(raw.typedData),
    next: {
      typedData: parsePrepareTypedData(raw.next.typedData),
    },
    credits: raw.credits.map(parseCredit),
    fee: parseFeeQuote(raw.fee),
    previous: parsePreviousState(raw.previous),
    entries: raw.entries.map(parseEntry),
    spendable: parseU64String(raw.spendable).toString(),
  };
}

/**
 * Validates that a millisecond timeout is a positive 32-bit signed integer.
 *
 * @param timeoutMs - Candidate timeout in milliseconds
 * @returns True when `timeoutMs` is an integer in `[1, 2_147_483_647]`
 */
function isValidTimeoutMs(timeoutMs: number): boolean {
  return Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= CLEARING_MAX_TIMEOUT_MS;
}

/**
 * Fetches and verifies clearing deployment parameters from an operator's `GET /v1/deployment`.
 * Defaults to the network's canonical operator URL in `CLEARING_CANONICAL_OPERATOR_URLS` unless
 * `options.operatorUrl` overrides it (for dev/staging environments). Verifies `chainId` matches
 * `network`, rejects zero or invalid `genesisEpoch` when present, ignores unknown fields, and
 * verifies `deploymentId == SHA-256(chainId || settlement || salt)`.
 *
 * @param network - Expected CAIP-2 EVM network identifier (e.g. `eip155:84532`)
 * @param options - Optional operator URL override, access key, fetch implementation, timeout, and abort signal
 * @returns Verified `ResolvedClearingDeployment`
 */
export async function fetchClearingDeployment(
  network: Network,
  options?: FetchClearingDeploymentOptions,
): Promise<ResolvedClearingDeployment> {
  const expectedChainId = deploymentChainId(network);
  const rawUrl =
    options?.operatorUrl !== undefined
      ? options.operatorUrl.trim()
      : (CLEARING_CANONICAL_OPERATOR_URLS[network] ?? "");
  const baseUrl = normalizeOperatorUrl(rawUrl);
  if (!baseUrl) {
    throw new Error("clearing: operatorUrl is required");
  }
  const timeoutMs = options?.timeoutMs ?? CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS;
  if (!isValidTimeoutMs(timeoutMs)) {
    throw new Error("clearing: invalid timeoutMs");
  }
  const fetchFn = options?.fetch ?? defaultFetch;
  const raw = await sendOperatorJson(`${baseUrl}${CLEARING_DEPLOYMENT_PATH}`, {
    method: "GET",
    accessKey: options?.accessKey,
    fetchFn,
    timeoutMs,
    signal: options?.signal,
  });

  if (!isRecord(raw)) {
    throw new ClearingOperatorError("malformed_response", "operator: deployment must be an object");
  }

  let chainId: bigint;
  let declaredId: `0x${string}`;
  let deployment: ResolvedClearingDeployment;
  try {
    chainId = parseU64String(raw.chainId);
  } catch {
    throw new ClearingOperatorError("malformed_response", "operator: invalid deployment chainId");
  }
  if (chainId !== expectedChainId) {
    throw new ClearingOperatorError(
      "malformed_response",
      `operator: deployment chainId ${chainId.toString()} does not match expected network ${network}`,
    );
  }
  try {
    if (raw.genesisEpoch !== undefined && parseU64String(raw.genesisEpoch) === 0n) {
      throw new Error("genesisEpoch must be positive");
    }
    declaredId = parseBytes32(raw.deploymentId);
    if (raw.feeAccount == null) {
      throw new Error("feeAccount is required");
    }
    let epochSeconds: number | undefined;
    if (raw.parameters !== undefined) {
      if (!isRecord(raw.parameters)) {
        throw new Error("parameters must be an object");
      }
      if (raw.parameters.epochSeconds !== undefined) {
        const parsedSeconds = parseU64String(raw.parameters.epochSeconds);
        if (parsedSeconds === 0n || parsedSeconds > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error("epochSeconds must be a positive safe integer");
        }
        epochSeconds = Number(parsedSeconds);
      }
    }
    deployment = validateDeployment({
      network,
      asset: parseStrictAddress(raw.asset),
      operator: parseStrictAddress(raw.operator),
      feeAccount: parseStrictAddress(raw.feeAccount),
      operatorUrl: baseUrl,
      ...(epochSeconds !== undefined ? { epochSeconds } : {}),
      settlement: parseStrictAddress(raw.settlement),
      salt: parseBytes32(raw.salt),
    });
  } catch {
    throw new ClearingOperatorError("malformed_response", "operator: invalid deployment payload");
  }

  if (deploymentId(deployment).toLowerCase() !== declaredId.toLowerCase()) {
    throw new ClearingOperatorError(
      "malformed_response",
      "operator: deploymentId does not match chainId, settlement, and salt",
    );
  }

  return deployment;
}

/** Internal HTTP client for `POST /v1/payments:prepare` against one clearing operator. */
export class ClearingOperatorClient {
  private readonly baseUrl: string;
  private readonly accessKey?: string | (() => string | Promise<string>);
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  /**
   * Creates an operator client pinned to `baseUrl`.
   *
   * @param baseUrl - Operator base URL
   * @param accessKey - Optional static key or async supplier for `Micropayments-Key`
   * @param fetchFn - Optional custom `fetch` implementation
   * @param timeoutMs - Optional request timeout in milliseconds
   */
  constructor(
    baseUrl: string,
    accessKey?: string | (() => string | Promise<string>),
    fetchFn?: typeof globalThis.fetch,
    timeoutMs: number = CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS,
  ) {
    if (!isValidTimeoutMs(timeoutMs)) {
      throw new Error("clearing: invalid timeoutMs");
    }
    this.baseUrl = normalizeOperatorUrl(baseUrl);
    this.accessKey = accessKey;
    this.fetchFn = fetchFn ?? defaultFetch;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Requests dual-epoch prepared states from `POST /v1/payments:prepare`.
   *
   * @param payer - Checksummed payer address
   * @param credits - Requested payment credits without the protocol fee
   * @returns Validated `PrepareResponse`
   */
  async prepare(
    payer: `0x${string}`,
    credits: readonly ClearingCredit[],
  ): Promise<PrepareResponse> {
    return this.requestJson(
      CLEARING_PREPARE_PATH,
      { method: "POST", body: JSON.stringify({ payer, credits }) },
      parsePrepareResponse,
      "operator: invalid prepare response",
    );
  }

  /**
   * Reads the current open epoch and protocol fee rule from `GET /v1/epochs/current`.
   *
   * @returns Validated `CurrentEpochResponse`
   */
  async currentEpoch(): Promise<CurrentEpochResponse> {
    return this.requestJson(
      CLEARING_CURRENT_EPOCH_PATH,
      { method: "GET" },
      parseCurrentEpochResponse,
      "operator: invalid current epoch response",
    );
  }

  /**
   * Reads an account's open epoch view from `GET /v1/accounts/{address}`.
   *
   * @param address - Checksummed EVM account address
   * @param signal - Optional AbortSignal to cancel the request
   * @returns Validated `ClearingAccountView`
   */
  async getAccount(address: `0x${string}`, signal?: AbortSignal): Promise<ClearingAccountView> {
    const normalized = parseStrictAddress(address);
    return this.requestJson(
      `${CLEARING_ACCOUNTS_PATH}/${normalized}`,
      { method: "GET", signal },
      parseAccountViewResponse,
      "operator: invalid account response",
    );
  }

  /**
   * Submits a signed withdrawal request to `POST /v1/withdrawals`.
   *
   * @param request - Signed withdrawal request payload
   * @param signal - Optional AbortSignal to cancel the request
   * @returns Validated `ClearingWithdrawal`
   */
  async requestWithdrawal(
    request: ClearingWithdrawalRequest,
    signal?: AbortSignal,
  ): Promise<ClearingWithdrawal> {
    return this.requestJson(
      CLEARING_WITHDRAWALS_PATH,
      { method: "POST", body: JSON.stringify(request), signal, acceptedStatuses: [200, 201] },
      parseWithdrawalResponse,
      "operator: invalid withdrawal response",
    );
  }

  /**
   * Reads withdrawal status from `GET /v1/withdrawals/{withdrawalId}`.
   *
   * @param withdrawalId - Operator-assigned withdrawal identifier
   * @param signal - Optional AbortSignal to cancel the request
   * @returns Validated `ClearingWithdrawal`
   */
  async getWithdrawal(withdrawalId: string, signal?: AbortSignal): Promise<ClearingWithdrawal> {
    return this.requestJson(
      `${CLEARING_WITHDRAWALS_PATH}/${encodeURIComponent(withdrawalId)}`,
      { method: "GET", signal },
      parseWithdrawalResponse,
      "operator: invalid withdrawal response",
    );
  }

  /**
   * Reads an epoch payout proof bundle from `GET /v1/epochs/{epoch}/payouts/{account}`.
   *
   * @param epoch - Closed epoch decimal string
   * @param account - Checksummed EVM account address
   * @param signal - Optional AbortSignal to cancel the request
   * @returns Validated `ClearingPayout`
   */
  async getPayout(
    epoch: string,
    account: `0x${string}`,
    signal?: AbortSignal,
  ): Promise<ClearingPayout> {
    const parsedEpoch = parseU64String(epoch).toString();
    const normalized = parseStrictAddress(account);
    return this.requestJson(
      `${CLEARING_EPOCHS_PATH}/${parsedEpoch}/payouts/${normalized}`,
      { method: "GET", signal, parseUnmarkedRefusal: true },
      parsePayoutResponse,
      "operator: invalid payout response",
    );
  }

  /**
   * Sends a JSON request to an operator endpoint and validates the parsed response.
   *
   * @param path - Endpoint path relative to `this.baseUrl`
   * @param init - HTTP method, optional serialized JSON body, and optional AbortSignal
   * @param init.method - HTTP method
   * @param init.body - Optional serialized JSON request body
   * @param init.signal - Optional AbortSignal to cancel the request
   * @param init.acceptedStatuses - Accepted HTTP success status codes (default `[200]`)
   * @param init.parseUnmarkedRefusal - Parse JSON `{ error: { code } }` even without `Micropayments-Refusal` header
   * @param parse - Response validator/parser
   * @param invalidMessage - Error message thrown on malformed responses
   * @returns Validated response payload
   */
  private async requestJson<T>(
    path: string,
    init: {
      method: "GET" | "POST";
      body?: string;
      signal?: AbortSignal;
      acceptedStatuses?: readonly number[];
      parseUnmarkedRefusal?: boolean;
    },
    parse: (raw: unknown) => T,
    invalidMessage: string,
  ): Promise<T> {
    const raw = await sendOperatorJson(`${this.baseUrl}${path}`, {
      ...init,
      accessKey: this.accessKey,
      fetchFn: this.fetchFn,
      timeoutMs: this.timeoutMs,
    });
    try {
      return parse(raw);
    } catch {
      throw new ClearingOperatorError("malformed_response", invalidMessage);
    }
  }
}

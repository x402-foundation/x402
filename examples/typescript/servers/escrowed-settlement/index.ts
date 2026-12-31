// Reference server for the `escrowed-settlement` extension
// (specs/extensions/escrowed-settlement.md), Timotheia binding.
//
// Standalone demo: no dependencies beyond Node >= 18 (global fetch).
// Run:  npx tsx index.ts        (or compile with tsc)
//
// Flow:
//   1. GET /premium without payment proof
//      -> 402, a valid core v2 PaymentRequired: `resource` and a single
//         `escrowed-settlement` entry in `accepts` (with
//         `maxTimeoutSeconds`; escrow-only, `required: true` — this example
//         has no immediate settle path, so it advertises no `exact` entry),
//         plus the extension advertising a Timotheia
//         agreement the client must fund and a per-order `nonce`.
//   2. Client funds the agreement (see the client example), then retries
//      with a valid v2 PaymentPayload in the PAYMENT-SIGNATURE header
//      (base64 JSON): `accepted` = the escrow entry, `payload: {}`,
//      extension `info` echoed in full with `fundingTx` appended.
//   3. Server claims the agreementId atomically, verifies the agreement
//      state itself against the Timotheia API (never trusting the client's
//      pointer), fail-closed on any missing/mismatched field, marks the
//      agreement consumed after one delivery, and only then delivers.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT ?? 4021);
const TIMOTHEIA_API = process.env.TIMOTHEIA_API ?? "https://api.timotheia.com";

// What we sell, and the escrow terms we require. In production the
// agreement is created/quoted per order via POST /api/v1/agreements;
// here the id is configured so the demo is read-only. The per-order nonce
// still binds each challenge to one purchase, and one agreementId pays for
// exactly one delivery ever.
const OFFER = {
  provider: "timotheia",
  agreementId: process.env.AGREEMENT_ID ?? "89",
  chain: process.env.CHAIN ?? "base",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
  amount: "5000000", // 5 USDC, smallest unit
  payTo: process.env.PAY_TO ?? "0x1111111111111111111111111111111111111111",
  escrowContract: "0x09B8a527bb6a9f1bee5f5334acd849011e9067bF",
  conditions: [{ type: "optimistic", windowSeconds: 86400 }] as Array<
    Record<string, any>
  >,
  // Set AGREEMENT_EXPIRES_AT (unix seconds) to advertise + enforce expiry.
  expiresAt: process.env.AGREEMENT_EXPIRES_AT
    ? Number(process.env.AGREEMENT_EXPIRES_AT)
    : undefined,
  maxTimeoutSeconds: 3600,
};

const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    required: { type: "boolean" },
    provider: { type: "string" },
    agreementId: { type: "string" },
    nonce: { type: "string" },
    fundingTx: { type: "string" },
    payer: { type: "string" },
    network: { type: "string" },
    asset: { type: "string" },
    amount: { type: "string", pattern: "^[0-9]+$" },
    payTo: { type: "string" },
    escrowContract: { type: "string" },
    conditions: { type: "array", items: { type: "object" } },
    expiresAt: { type: "integer" },
    verifyUrl: { type: "string", format: "uri" },
  },
  required: [
    "provider",
    "agreementId",
    "nonce",
    "network",
    "asset",
    "amount",
    "payTo",
  ],
};

// nonce -> challenge expiry (ms). A nonce is accepted at most once: it is
// deleted when a delivery succeeds, and expired nonces are rejected.
const pendingNonces = new Map<string, number>();
// agreementIds that already paid for a delivery. Any reuse -> 409, same
// resource or not.
const consumed = new Set<string>();
// agreementIds with a verification in flight. Claimed synchronously before
// any await so concurrent retries cannot both pass the unconsumed check.
const inFlight = new Set<string>();

function escrowEntry() {
  return {
    scheme: "escrowed-settlement",
    network: OFFER.network,
    amount: OFFER.amount,
    asset: OFFER.asset,
    payTo: OFFER.payTo,
    maxTimeoutSeconds: OFFER.maxTimeoutSeconds,
    extra: { provider: OFFER.provider, agreementId: OFFER.agreementId },
  };
}

function advertisedInfo(nonce: string) {
  return {
    required: true,
    provider: OFFER.provider,
    agreementId: OFFER.agreementId,
    nonce,
    network: OFFER.network,
    asset: OFFER.asset,
    amount: OFFER.amount,
    payTo: OFFER.payTo,
    escrowContract: OFFER.escrowContract,
    conditions: OFFER.conditions,
    ...(OFFER.expiresAt ? { expiresAt: OFFER.expiresAt } : {}),
    verifyUrl: `${TIMOTHEIA_API}/api/v1/agreements/${OFFER.agreementId}?chain=${OFFER.chain}`,
  };
}

function challenge(host: string | undefined, error?: string) {
  const nonce = `ord_${randomUUID()}`;
  pendingNonces.set(nonce, Date.now() + OFFER.maxTimeoutSeconds * 1000);
  return {
    x402Version: 2,
    ...(error ? { error } : {}),
    resource: {
      url: `http://${host ?? `localhost:${PORT}`}/premium`,
      description: "Premium content, escrowed settlement",
      mimeType: "application/json",
    },
    // Escrow-only: advertise only the entry this server can settle.
    accepts: [escrowEntry()],
    extensions: {
      "escrowed-settlement": { info: advertisedInfo(nonce), schema },
    },
  };
}

type VerifyResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

const mismatch: VerifyResult = {
  ok: false,
  status: 402,
  error: "agreement_terms_mismatch",
};

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

// Advertised conditions must be present on the agreement with every
// advertised field matching exactly — e.g. a panel threshold, an arbiter
// address, or a proof verifierId/inputCommitment. Matching on type alone
// would accept a weaker condition set (panel 1-of-n for advertised 2-of-n,
// a different arbiter). The only at-least comparison is windowSeconds,
// where a longer dispute/veto window is unambiguously stronger. A field
// the agreement read does not return is a mismatch (fail-closed), never a
// skipped check. Mirrors the client helper.
function conditionFieldMatches(key: string, want: any, got: any): boolean {
  if (got === undefined) return false;
  if (key === "windowSeconds") {
    const window = Number(got ?? NaN);
    return Number.isFinite(window) && window >= Number(want);
  }
  if (typeof want === "string" && typeof got === "string") {
    // Addresses and hashes compare case-insensitively; other strings exact.
    return /^0x[0-9a-fA-F]+$/.test(want)
      ? want.toLowerCase() === got.toLowerCase()
      : want === got;
  }
  if (Array.isArray(want)) {
    return (
      Array.isArray(got) &&
      want.length === got.length &&
      want.every((item, i) => conditionFieldMatches(key, item, got[i]))
    );
  }
  if (want && typeof want === "object") {
    return (
      got !== null &&
      typeof got === "object" &&
      Object.entries(want).every(([k, v]) =>
        conditionFieldMatches(k, v, got[k]),
      )
    );
  }
  return want === got;
}

function conditionsMatch(agreement: any): boolean {
  const actual = agreement.conditions ?? agreement.condition;
  const list = Array.isArray(actual) ? actual : actual ? [actual] : null;
  if (!list) return false;
  return OFFER.conditions.every(want =>
    list.some((got: any) => {
      if (!got || got.type !== want.type) return false;
      return Object.entries(want).every(([key, value]) => {
        if (key === "type") return true;
        const actualValue =
          key === "windowSeconds"
            ? (got.windowSeconds ?? got.vetoWindowSeconds)
            : got[key];
        return conditionFieldMatches(key, value, actualValue);
      });
    }),
  );
}

async function verifyEscrow(payload: any): Promise<VerifyResult> {
  // Valid v2 PaymentPayload shape, escrow entry accepted verbatim.
  const accepted = payload?.accepted;
  if (
    payload?.x402Version !== 2 ||
    !accepted ||
    accepted.scheme !== "escrowed-settlement" ||
    accepted.network !== OFFER.network ||
    accepted.amount !== OFFER.amount ||
    !sameAddress(accepted.asset, OFFER.asset) ||
    !sameAddress(accepted.payTo, OFFER.payTo) ||
    typeof accepted.maxTimeoutSeconds !== "number" ||
    !payload.payload ||
    typeof payload.payload !== "object"
  ) {
    return mismatch;
  }
  // Echo rule: every advertised info field present and unchanged
  // (fundingTx/payer may be appended).
  const echo = payload?.extensions?.["escrowed-settlement"]?.info;
  if (
    !echo ||
    echo.required !== true ||
    echo.provider !== OFFER.provider ||
    echo.agreementId !== OFFER.agreementId ||
    echo.network !== OFFER.network ||
    !sameAddress(echo.asset, OFFER.asset) ||
    echo.amount !== OFFER.amount ||
    !sameAddress(echo.payTo, OFFER.payTo) ||
    !sameAddress(echo.escrowContract, OFFER.escrowContract) ||
    JSON.stringify(echo.conditions) !== JSON.stringify(OFFER.conditions) ||
    (OFFER.expiresAt !== undefined && echo.expiresAt !== OFFER.expiresAt)
  ) {
    return mismatch;
  }
  // Per-order nonce: must be one we issued, unexpired, never accepted.
  const nonceExpiry = pendingNonces.get(echo.nonce);
  if (!nonceExpiry || nonceExpiry < Date.now()) {
    return { ok: false, status: 402, error: "unknown_or_expired_nonce" };
  }
  // Atomic claim, synchronously before any await: one agreement, one
  // delivery, no concurrent double-spend.
  if (consumed.has(OFFER.agreementId) || inFlight.has(OFFER.agreementId)) {
    return { ok: false, status: 409, error: "agreement_already_consumed" };
  }
  inFlight.add(OFFER.agreementId);
  try {
    // Verify from a source we trust — the provider API here; production
    // servers may read the escrow contract directly instead.
    let agreement: any;
    try {
      const res = await fetch(
        `${TIMOTHEIA_API}/api/v1/agreements/${OFFER.agreementId}?chain=${OFFER.chain}`,
      );
      if (!res.ok) {
        return { ok: false, status: 402, error: "agreement_not_funded" };
      }
      agreement = await res.json();
    } catch {
      return { ok: false, status: 402, error: "agreement_not_funded" };
    }

    const funded =
      ["funded", "active", "open"].includes(
        String(agreement.status ?? agreement.state ?? "").toLowerCase(),
      ) && agreement.funded !== false;
    if (!funded) {
      return { ok: false, status: 402, error: "agreement_not_funded" };
    }

    // Terms binding, fail-closed: missing or malformed fields are a
    // mismatch, never a skipped check. Amount must be exactly advertised.
    const amount = agreement.amountRaw ?? agreement.amount;
    if (
      typeof amount !== "string" ||
      !/^[0-9]+$/.test(amount) ||
      BigInt(amount) !== BigInt(OFFER.amount)
    ) {
      return mismatch;
    }
    if (!sameAddress(agreement.asset ?? agreement.token, OFFER.asset)) {
      return mismatch;
    }
    if (!sameAddress(agreement.payee ?? agreement.payTo, OFFER.payTo)) {
      return mismatch;
    }
    if (!conditionsMatch(agreement)) return mismatch;
    const expiresAt = Number(
      agreement.expiresAt ?? agreement.expiry ?? agreement.deadline ?? NaN,
    );
    if (OFFER.expiresAt !== undefined) {
      if (!Number.isFinite(expiresAt) || expiresAt !== OFFER.expiresAt) {
        return mismatch;
      }
    }
    if (Number.isFinite(expiresAt) && expiresAt * 1000 < Date.now()) {
      return { ok: false, status: 402, error: "agreement_expired" };
    }

    consumed.add(OFFER.agreementId);
    pendingNonces.delete(echo.nonce);
    return { ok: true };
  } finally {
    // Failed verification releases the claim so the client can retry once
    // actually funded; success keeps `consumed` forever.
    inFlight.delete(OFFER.agreementId);
  }
}

createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.url !== "/premium") return send(404, { error: "not_found" });

    const header = req.headers["payment-signature"];
    if (!header || Array.isArray(header)) {
      return send(402, challenge(req.headers.host));
    }

    let payload: any;
    try {
      payload = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    } catch {
      return send(
        402,
        challenge(req.headers.host, "malformed_payment_payload"),
      );
    }
    const result = await verifyEscrow(payload);
    if (!result.ok) {
      return send(result.status, challenge(req.headers.host, result.error));
    }

    return send(200, {
      data: "premium content",
      settlement: {
        extension: "escrowed-settlement",
        provider: OFFER.provider,
        agreementId: OFFER.agreementId,
        note: "funds release per agreement conditions; refund on expiry",
      },
    });
  } catch {
    return send(500, { error: "internal_error" });
  }
}).listen(PORT, () => console.log(`escrowed-settlement server on :${PORT}`));

// Reference implementation of the `escrowed-settlement` extension
// (specs/extensions/escrowed-settlement.md) with an in-memory agreement
// store standing in for an escrow provider. No real funds move; the point
// is the wire shape and the binding checks a facilitator must run.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export const TERMS = {
  scheme: "exact",
  network: "eip155:8453",
  amount: "25000000",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  maxTimeoutSeconds: 3600,
  extra: { name: "USDC", version: "2" },
};
export const ARBITER = "0x857b06519E91e3A54538791bDbb0E22373e36b66";
export const RESOURCE = "/research-report";

const lower = (a) => String(a ?? "").toLowerCase();
// Simulated provider binding: the agreement commits
// to payTo, the one-time nonce, and the resource, plus the optional
// acceptance-criteria digest when the server advertises one, so what
// counts as delivery is fixed before the lock. A live provider uses
// keccak256 for this hash (spec appendix); sha256 keeps the demo zero-dep.
export const termsHash = (payTo, nonce, resource, criteriaDigest = "") =>
  "0x" + createHash("sha256")
    .update(`x402|${lower(payTo)}|${nonce}|${resource.slice(0, 200)}${criteriaDigest ? `|${lower(criteriaDigest)}` : ""}`)
    .digest("hex");
export const DIGEST_RE = /^0x[0-9a-fA-F]{64}$/;

export function createEscrow({ windowSeconds = 86400, criteriaDigest = null, now = () => Math.floor(Date.now() / 1000) } = {}) {
  const agreements = new Map();
  const consumedNonces = new Map(); // nonce -> agreementId
  const issuedNonces = new Map(); // nonce -> { arbiter, windowSeconds, network, criteriaDigest } as emitted in the 402
  let nextId = 1;

  // Client-side lock, simulating the provider agreement creation. In a real
  // deployment this is a wallet-signed transaction (e.g. Timotheia /prepare).
  function lock({ payer, nonce, resource, amount, asset, payTo, arbiter, window, network = TERMS.network, criteriaDigest: lockedCriteria = null }) {
    // Binding rule 2: payer, payTo and arbiter are three distinct parties.
    if (lower(arbiter) === lower(payer) || lower(arbiter) === lower(payTo) ||
        lower(payer) === lower(payTo))
      return { error: "escrowed_settlement_arbiter_mismatch" };
    // Binding rule 3: only a nonce this server issued in a 402 may lock.
    if (!issuedNonces.has(nonce)) return { error: "escrowed_settlement_binding_mismatch" };
    if (consumedNonces.has(nonce)) return { error: "escrowed_settlement_nonce_reused" };
    const id = String(nextId++);
    const lockedAt = now();
    agreements.set(id, {
      id, payer, nonce, amount, asset, payTo, arbiter, network,
      criteriaDigest: lockedCriteria, decisionDigest: null, objectionSource: null,
      termsHash: termsHash(payTo, nonce, resource, lockedCriteria ?? ""),
      state: "locked", lockedAt, servedAt: null,
      releaseAfter: lockedAt + window,
      expiresAt: lockedAt + window + 86400,
    });
    consumedNonces.set(nonce, id);
    return { agreement: agreements.get(id) };
  }

  // Facilitator-side verify: reads the agreement store, never client claims.
  function verify(info) {
    const ref = info?.agreement;
    if (!ref?.id) return { error: "escrowed_settlement_missing_agreement" };
    const a = agreements.get(ref.id);
    if (!a) return { error: "escrowed_settlement_agreement_not_found" };
    // Binding rule 1: at least `amount` locked. Over-locking is valid; the
    // excess is refunded to the payer, never paid to payTo (spec Lifecycle).
    let lockedAmount;
    try { lockedAmount = BigInt(a.amount); } catch { lockedAmount = -1n; }
    if (lockedAmount < BigInt(TERMS.amount) || lower(a.asset) !== lower(TERMS.asset) || lower(a.payTo) !== lower(TERMS.payTo) || a.network !== TERMS.network)
      return { error: "escrowed_settlement_terms_mismatch" };
    if (ref.payer && lower(ref.payer) !== lower(a.payer))
      return { error: "escrowed_settlement_binding_mismatch" };
    if (a.termsHash !== termsHash(TERMS.payTo, info.nonce, RESOURCE, a.criteriaDigest ?? "") || a.nonce !== info.nonce || !issuedNonces.has(info.nonce))
      return { error: "escrowed_settlement_binding_mismatch" };
    // Criteria binding: when the 402 advertised criteriaDigest, the
    // agreement must commit to exactly that digest and the client must
    // echo it unchanged; when none was advertised, neither may invent one.
    const issuedCriteria = issuedNonces.get(info.nonce).criteriaDigest ?? null;
    if (lower(a.criteriaDigest ?? "") !== lower(issuedCriteria ?? "") ||
        lower(info.criteriaDigest ?? "") !== lower(issuedCriteria ?? ""))
      return { error: "escrowed_settlement_binding_mismatch" };
    // Pin arbiter/window to the values this server issued, never to the
    // client-echoed info.arbiter / info.windowSeconds.
    const issued = issuedNonces.get(info.nonce);
    if (lower(a.arbiter) !== lower(ARBITER) || lower(a.arbiter) !== lower(issued.arbiter) ||
        lower(a.arbiter) === lower(a.payer) || lower(a.arbiter) === lower(a.payTo) ||
        lower(a.payer) === lower(a.payTo))
      return { error: "escrowed_settlement_arbiter_mismatch" };
    if (a.releaseAfter - a.lockedAt > windowSeconds || a.releaseAfter - a.lockedAt > issued.windowSeconds)
      return { error: "escrowed_settlement_window_too_long" };
    // Binding rules 4/5 also name the echoed info: a client echoing a
    // different arbiter or a shorter window than the agreement carries
    // does not verify, even when the issued values themselves are fine.
    if (lower(info.arbiter) !== lower(issued.arbiter))
      return { error: "escrowed_settlement_arbiter_mismatch" };
    if (!Number.isInteger(info.windowSeconds) || a.releaseAfter - a.lockedAt > info.windowSeconds)
      return { error: "escrowed_settlement_window_too_long" };
    if (consumedNonces.get(info.nonce) !== a.id)
      return { error: "escrowed_settlement_nonce_reused" };
    if (a.state === "objected") return { error: "escrowed_settlement_objected" };
    if (a.state !== "locked" || now() >= a.expiresAt) return { error: "escrowed_settlement_expired" };
    // One-shot delivery: the first successful verify atomically pairs this
    // (nonce, agreement) with one served request. Re-presenting the same
    // PAYMENT-SIGNATURE must not verify again (one lock, one delivery).
    if (a.servedAt !== null) return { error: "escrowed_settlement_agreement_already_served" };
    a.servedAt = now();
    return { agreement: a };
  }

  function object(id, caller, decisionDigest = null) {
    const a = agreements.get(id);
    if (!a) return { error: "escrowed_settlement_agreement_not_found" };
    if (lower(caller) !== lower(a.arbiter)) return { error: "escrowed_settlement_arbiter_mismatch" };
    // Error precedence: window first (a refunded/released agreement only
    // exists after the window, so that is the accurate reason), then
    // state (first objection/failure record stands; a later object()
    // must not overwrite objectionSource or decisionDigest, including
    // with null), then digest format.
    if (now() >= a.releaseAfter) return { error: "escrowed_settlement_window_not_over" };
    if (a.state !== "locked") return { error: "escrowed_settlement_objected" };
    if (decisionDigest !== null && !DIGEST_RE.test(decisionDigest))
      return { error: "escrowed_settlement_binding_mismatch" };
    a.state = "objected";
    a.objectionSource = "arbiter";
    // Optional digest of the arbiter's signed decision statement naming
    // the agreement, the criteria digest, and the per-criterion result,
    // so an objection carries its reason, not just its existence.
    a.decisionDigest = decisionDigest;
    return { agreement: a };
  }

  // The seller may concede a failed delivery inside the window (e.g.
  // verify succeeded, then the server crashed or returned 500). This is
  // equivalent to an arbiter objection for refund purposes. A live
  // provider MUST authenticate the caller as payTo (signature), or anyone
  // could grief a seller by conceding on their behalf.
  function markFailed(id, caller, decisionDigest = null) {
    const a = agreements.get(id);
    if (!a) return { error: "escrowed_settlement_agreement_not_found" };
    if (lower(caller) !== lower(a.payTo)) return { error: "escrowed_settlement_arbiter_mismatch" };
    // Same precedence as object(): window, then state, then digest.
    if (now() >= a.releaseAfter) return { error: "escrowed_settlement_window_not_over" };
    if (a.state !== "locked") return { error: "escrowed_settlement_objected" };
    if (decisionDigest !== null && !DIGEST_RE.test(decisionDigest))
      return { error: "escrowed_settlement_binding_mismatch" };
    a.state = "objected";
    a.objectionSource = "payTo";
    a.decisionDigest = decisionDigest;
    return { agreement: a };
  }

  // Anyone may trigger release after the window; refund follows objection+expiry.
  function settle(id) {
    const a = agreements.get(id);
    if (!a) return { error: "escrowed_settlement_agreement_not_found" };
    if (a.state === "objected") {
      if (now() < a.expiresAt) return { error: "escrowed_settlement_objected" };
      a.state = "refunded";
    } else if (a.state === "locked") {
      if (now() < a.releaseAfter) return { error: "escrowed_settlement_window_not_over" };
      // Never verified (no verify recorded a delivery): refund the payer
      // instead of releasing. This covers never-verified only: verify
      // records the delivery before the response is sent, so a
      // verified-then-failed delivery still releases unless the arbiter
      // objects or payTo records the failure inside the window.
      if (a.servedAt === null) { a.state = "refunded"; return { agreement: a }; }
      if (now() >= a.expiresAt) return { error: "escrowed_settlement_expired" };
      a.state = "released";
      // Exactly the accepted amount goes to payTo; any over-locked excess
      // returns to the payer in the same settlement.
      a.releasedAmount = TERMS.amount;
      a.excessRefund = (BigInt(a.amount) - BigInt(TERMS.amount)).toString();
    }
    return { agreement: a };
  }

  function paymentRequired() {
    const nonce = "req_" + randomBytes(8).toString("hex");
    issuedNonces.set(nonce, { arbiter: ARBITER, windowSeconds, network: TERMS.network, criteriaDigest });
    return {
      x402Version: 2,
      resource: { url: RESOURCE, description: "Long-running research report", mimeType: "application/json" },
      accepts: [TERMS],
      extensions: {
        "escrowed-settlement": {
          info: {
            version: 1, required: true, provider: "timotheia",
            facilitator: "https://api.timotheia.com/api/x402",
            arbiter: ARBITER, windowSeconds, nonce,
            ...(criteriaDigest ? { criteriaDigest } : {}),
          },
          schema: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            properties: {
              version: { type: "integer", const: 1 },
              required: { type: "boolean" },
              provider: { type: "string", minLength: 1, maxLength: 64 },
              facilitator: { type: "string", format: "uri" },
              arbiter: { type: "string", minLength: 1 },
              windowSeconds: { type: "integer", minimum: 120, maximum: 604800 },
              nonce: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" },
              criteriaDigest: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
              agreement: {
                type: "object",
                properties: {
                  id: { type: "string", minLength: 1 },
                  payer: { type: "string", minLength: 1 },
                  transaction: { type: "string" },
                },
                required: ["id", "payer"],
              },
            },
            required: ["version", "required", "provider", "arbiter", "windowSeconds", "nonce"],
          },
        },
      },
    };
  }

  return { agreements, lock, verify, object, markFailed, settle, paymentRequired, now };
}

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const readJson = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data ? JSON.parse(data) : {}));
  });

export function createApp(options) {
  const escrow = createEscrow(options);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === RESOURCE) {
      const header = req.headers["payment-signature"];
      if (!header) return send(res, 402, escrow.paymentRequired());
      const payload = JSON.parse(Buffer.from(header, "base64").toString());
      const info = payload.extensions?.["escrowed-settlement"]?.info;
      const { agreement, error } = escrow.verify(info);
      if (error) return send(res, 402, { ...escrow.paymentRequired(), error });
      return send(res, 200, {
        report: "escrowed research report",
        settlement: {
          success: true, transaction: "", network: TERMS.network, payer: agreement.payer,
          extensions: { "escrowed-settlement": { info: {
            state: agreement.state, agreementId: agreement.id, releaseAfter: agreement.releaseAfter,
            ...(agreement.criteriaDigest ? { criteriaDigest: agreement.criteriaDigest } : {}),
            ...(agreement.decisionDigest ? { decisionDigest: agreement.decisionDigest } : {}),
          } } },
        },
      });
    }
    if (req.method === "POST" && url.pathname === "/agreements") {
      const body = await readJson(req);
      const { agreement, error } = escrow.lock(body);
      return error ? send(res, 400, { error }) : send(res, 201, agreement);
    }
    const m = url.pathname.match(/^\/agreements\/(\w+)\/(object|settle|failed)$/);
    if (req.method === "POST" && m) {
      const body = await readJson(req);
      const out = m[2] === "object" ? escrow.object(m[1], body.caller, body.decisionDigest ?? null)
        : m[2] === "failed" ? escrow.markFailed(m[1], body.caller, body.decisionDigest ?? null)
        : escrow.settle(m[1]);
      return out.error ? send(res, 409, { error: out.error }) : send(res, 200, out.agreement);
    }
    if (req.method === "GET" && url.pathname.startsWith("/agreements/")) {
      const a = escrow.agreements.get(url.pathname.split("/")[2]);
      return a ? send(res, 200, a) : send(res, 404, { error: "escrowed_settlement_agreement_not_found" });
    }
    return send(res, 404, { error: "not_found" });
  });
  return { server, escrow };
}

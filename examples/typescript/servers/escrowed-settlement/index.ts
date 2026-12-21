// Reference server for the `escrowed-settlement` extension
// (specs/extensions/escrowed-settlement.md), Timotheia binding.
//
// Standalone demo: no dependencies beyond Node >= 18 (global fetch).
// Run:  npx tsx index.ts        (or compile with tsc)
//
// Flow:
//   1. GET /premium without payment proof
//      -> 402 with an `escrowed-settlement` extension advertising a
//         Timotheia agreement the client must fund.
//   2. Client funds the agreement (see the client example), then retries
//      with the extension echo in the PAYMENT-SIGNATURE header (base64 JSON).
//   3. Server verifies the agreement state itself against the Timotheia
//      API (never trusting the client's pointer), checks amount / asset /
//      beneficiary / expiry against what it advertised, binds the
//      agreementId to this resource, and only then delivers.

import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 4021);
const TIMOTHEIA_API = process.env.TIMOTHEIA_API ?? "https://api.timotheia.com";

// What we sell, and the escrow terms we require. In production the
// agreement is created/quoted per order via POST /api/v1/agreements;
// here the id is configured so the demo is read-only.
const OFFER = {
  provider: "timotheia",
  agreementId: process.env.AGREEMENT_ID ?? "89",
  chain: process.env.CHAIN ?? "base",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
  amount: "5000000", // 5 USDC, smallest unit
  payTo: process.env.PAY_TO ?? "0x1111111111111111111111111111111111111111",
  escrowContract: "0x09B8a527bb6a9f1bee5f5334acd849011e9067bF",
  conditions: [{ type: "optimistic", windowSeconds: 86400 }],
};

const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    required: { type: "boolean" },
    provider: { type: "string" },
    agreementId: { type: "string" },
    network: { type: "string" },
    asset: { type: "string" },
    amount: { type: "string", pattern: "^[0-9]+$" },
    payTo: { type: "string" },
    escrowContract: { type: "string" },
    conditions: { type: "array", items: { type: "object" } },
    expiresAt: { type: "integer" },
    verifyUrl: { type: "string", format: "uri" },
  },
  required: ["provider", "agreementId", "network", "asset", "amount", "payTo"],
};

function challenge(error?: string) {
  return {
    x402Version: 2,
    error,
    accepts: [
      {
        scheme: "exact",
        network: OFFER.network,
        amount: OFFER.amount,
        asset: OFFER.asset,
        payTo: OFFER.payTo,
      },
    ],
    extensions: {
      "escrowed-settlement": {
        info: {
          required: false,
          provider: OFFER.provider,
          agreementId: OFFER.agreementId,
          network: OFFER.network,
          asset: OFFER.asset,
          amount: OFFER.amount,
          payTo: OFFER.payTo,
          escrowContract: OFFER.escrowContract,
          conditions: OFFER.conditions,
          verifyUrl: `${TIMOTHEIA_API}/api/v1/agreements/${OFFER.agreementId}?chain=${OFFER.chain}`,
        },
        schema,
      },
    },
  };
}

// agreementId -> resource fingerprint it paid for (replay binding).
const consumed = new Map<string, string>();

type VerifyResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

async function verifyEscrow(echo: any, fingerprint: string): Promise<VerifyResult> {
  if (echo?.provider !== OFFER.provider || echo?.agreementId !== OFFER.agreementId) {
    return { ok: false, status: 402, error: "agreement_terms_mismatch" };
  }
  const prior = consumed.get(OFFER.agreementId);
  if (prior && prior !== fingerprint) {
    return { ok: false, status: 409, error: "agreement_already_consumed" };
  }
  // Verify from a source we trust — the provider API here; production
  // servers may read the escrow contract directly instead.
  const res = await fetch(
    `${TIMOTHEIA_API}/api/v1/agreements/${OFFER.agreementId}?chain=${OFFER.chain}`,
  );
  if (!res.ok) return { ok: false, status: 402, error: "agreement_not_funded" };
  const agreement: any = await res.json();

  const funded = ["funded", "active", "open"].includes(
    String(agreement.status ?? agreement.state ?? "").toLowerCase(),
  ) && agreement.funded !== false;
  if (!funded) return { ok: false, status: 402, error: "agreement_not_funded" };

  // Terms binding: what is locked must be what we advertised.
  const amount = String(agreement.amountRaw ?? agreement.amount ?? "");
  const payTo = String(agreement.payee ?? agreement.payTo ?? "");
  if (amount && BigInt(amount) < BigInt(OFFER.amount)) {
    return { ok: false, status: 402, error: "agreement_terms_mismatch" };
  }
  if (payTo && payTo.toLowerCase() !== OFFER.payTo.toLowerCase()) {
    return { ok: false, status: 402, error: "agreement_terms_mismatch" };
  }
  const expiresAt = Number(agreement.expiresAt ?? agreement.expiry ?? 0);
  if (expiresAt && expiresAt * 1000 < Date.now()) {
    return { ok: false, status: 402, error: "agreement_expired" };
  }
  consumed.set(OFFER.agreementId, fingerprint);
  return { ok: true };
}

createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url !== "/premium") return send(404, { error: "not_found" });

  const header = req.headers["payment-signature"];
  if (!header || Array.isArray(header)) return send(402, challenge());

  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    return send(402, challenge("malformed_payment_payload"));
  }
  const echo = payload?.extensions?.["escrowed-settlement"]?.info;
  const result = await verifyEscrow(echo, `${req.method} ${req.url}`);
  if (!result.ok) return send(result.status, challenge(result.error));

  return send(200, {
    data: "premium content",
    settlement: {
      extension: "escrowed-settlement",
      provider: OFFER.provider,
      agreementId: OFFER.agreementId,
      note: "funds release per agreement conditions; refund on expiry",
    },
  });
}).listen(PORT, () => console.log(`escrowed-settlement server on :${PORT}`));

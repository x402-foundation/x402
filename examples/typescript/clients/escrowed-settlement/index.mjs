// Client: 402 -> lock agreement -> retry with escrowed-settlement payload.
// The lock here calls the demo server's in-memory provider; against a real
// provider (e.g. Timotheia) this step is POST /prepare + a wallet signature.
const base = process.env.SERVER_URL ?? "http://localhost:4021";
const payer = process.env.PAYER ?? "0x1234567890AbcdEF1234567890aBcdef12345678";

const first = await fetch(`${base}/research-report`);
if (first.status !== 402) throw new Error(`expected 402, got ${first.status}`);
const required = await first.json();
const ext = required.extensions["escrowed-settlement"];
const terms = required.accepts[0];
console.log("402 terms:", terms.amount, terms.asset, "payTo", terms.payTo);
console.log("escrow:", ext.info.provider, "arbiter", ext.info.arbiter, "window", ext.info.windowSeconds, "nonce", ext.info.nonce,
  ...(ext.info.criteriaDigest ? ["criteriaDigest", ext.info.criteriaDigest] : []));

// Check the trust terms before locking: arbiter must be a third party.
if ([payer, terms.payTo].some((a) => a.toLowerCase() === ext.info.arbiter.toLowerCase()))
  throw new Error("arbiter is not independent; refusing to lock");

const lockRes = await fetch(`${base}/agreements`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    payer, nonce: ext.info.nonce, resource: "/research-report",
    amount: terms.amount, asset: terms.asset, payTo: terms.payTo,
    arbiter: ext.info.arbiter, window: ext.info.windowSeconds,
    // Commit to the advertised acceptance criteria, when present, so the
    // arbiter judges against what was fixed before the lock.
    ...(ext.info.criteriaDigest ? { criteriaDigest: ext.info.criteriaDigest } : {}),
  }),
});
if (!lockRes.ok) throw new Error(`lock failed: ${await lockRes.text()}`);
const agreement = await lockRes.json();
console.log("locked agreement", agreement.id, "releaseAfter", agreement.releaseAfter);

const payload = {
  x402Version: 2,
  resource: required.resource,
  accepted: terms,
  payload: {},
  extensions: {
    "escrowed-settlement": {
      info: { ...ext.info, agreement: { id: agreement.id, payer } },
      schema: ext.schema,
    },
  },
};
const retry = await fetch(`${base}/research-report`, {
  headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") },
});
console.log("retry status", retry.status, JSON.stringify(await retry.json(), null, 2));

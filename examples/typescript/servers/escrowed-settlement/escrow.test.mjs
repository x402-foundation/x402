import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ARBITER, createApp, TERMS } from "./escrow.mjs";

const PAYER = "0x1234567890AbcdEF1234567890aBcdef12345678";

async function boot(t, windowSeconds = 600) {
  let clock = 1_800_000_000;
  const { server, escrow } = createApp({ windowSeconds, now: () => clock });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  return { base: `http://localhost:${server.address().port}`, escrow, advance: (s) => (clock += s) };
}

async function get402(base) {
  const res = await fetch(`${base}/research-report`);
  assert.equal(res.status, 402);
  return res.json();
}

async function lock(base, required, overrides = {}) {
  const info = required.extensions["escrowed-settlement"].info;
  const res = await fetch(`${base}/agreements`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      payer: PAYER, nonce: info.nonce, resource: "/research-report",
      amount: TERMS.amount, asset: TERMS.asset, payTo: TERMS.payTo,
      arbiter: info.arbiter, window: info.windowSeconds, ...overrides,
    }),
  });
  return { status: res.status, body: await res.json(), info };
}

async function retry(base, required, agreementId) {
  const ext = required.extensions["escrowed-settlement"];
  const payload = {
    x402Version: 2, resource: required.resource, accepted: TERMS, payload: {},
    extensions: { "escrowed-settlement": { info: { ...ext.info, agreement: { id: agreementId, payer: PAYER } }, schema: ext.schema } },
  };
  const res = await fetch(`${base}/research-report`, {
    headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") },
  });
  return { status: res.status, body: await res.json() };
}

test("402 advertises escrowed-settlement with fresh nonce and schema", async (t) => {
  const { base } = await boot(t);
  const a = await get402(base);
  const b = await get402(base);
  const info = a.extensions["escrowed-settlement"].info;
  assert.equal(info.required, true);
  assert.equal(info.arbiter, ARBITER);
  assert.match(info.nonce, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(info.nonce, b.extensions["escrowed-settlement"].info.nonce);
  assert.ok(a.extensions["escrowed-settlement"].schema.required.includes("nonce"));
});

test("lock then retry serves with locked settlement outcome", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { status, body } = await lock(base, required);
  assert.equal(status, 201);
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 200);
  const outcome = out.body.settlement.extensions["escrowed-settlement"].info;
  assert.equal(outcome.state, "locked");
  assert.equal(outcome.agreementId, body.id);
  assert.ok(outcome.releaseAfter > 1_800_000_000);
});

test("nonce cannot be reused for a second agreement", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  assert.equal((await lock(base, required)).status, 201);
  const again = await lock(base, required);
  assert.equal(again.status, 400);
  assert.equal(again.body.error, "escrowed_settlement_nonce_reused");
});

test("arbiter equal to payTo or payer is rejected", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  assert.equal((await lock(base, required, { arbiter: TERMS.payTo })).body.error, "escrowed_settlement_arbiter_mismatch");
  const required2 = await get402(base);
  assert.equal((await lock(base, required2, { arbiter: PAYER })).body.error, "escrowed_settlement_arbiter_mismatch");
});

test("agreement bound to another nonce does not verify for this request", async (t) => {
  const { base } = await boot(t);
  const first = await get402(base);
  const { body } = await lock(base, first);
  const second = await get402(base); // different nonce
  const out = await retry(base, second, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_binding_mismatch");
});

test("amount mismatch does not verify", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { body } = await lock(base, required, { amount: "1" });
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_terms_mismatch");
});

test("release only after window; objection blocks release and refunds after expiry", async (t) => {
  const { base, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required);

  let res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).error, "escrowed_settlement_window_not_over");

  // Only the arbiter may object.
  res = await fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ caller: PAYER }),
  });
  assert.equal((await res.json()).error, "escrowed_settlement_arbiter_mismatch");

  res = await fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ caller: ARBITER }),
  });
  assert.equal((await res.json()).state, "objected");

  advance(601); // window over, but objected: no release, refund only after expiry
  res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).error, "escrowed_settlement_objected");

  advance(86400);
  res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).state, "refunded");
});

test("happy path releases to payTo after window", async (t) => {
  const { base, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required);
  assert.equal((await retry(base, required, body.id)).status, 200);
  advance(601);
  const res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  const settled = await res.json();
  assert.equal(settled.state, "released");
  assert.equal(settled.payTo, TERMS.payTo);
});

async function retryInfo(base, required, info) {
  const ext = required.extensions["escrowed-settlement"];
  const payload = {
    x402Version: 2, resource: required.resource, accepted: TERMS, payload: {},
    extensions: { "escrowed-settlement": { info, schema: ext.schema } },
  };
  const res = await fetch(`${base}/research-report`, {
    headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") },
  });
  return { status: res.status, body: await res.json() };
}

test("missing agreement does not verify", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const info = required.extensions["escrowed-settlement"].info;
  const out = await retryInfo(base, required, { ...info });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_missing_agreement");
});

test("unknown agreement id does not verify", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const out = await retry(base, required, "9999");
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_agreement_not_found");
});

test("agreement window longer than advertised does not verify", async (t) => {
  const { base } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required, { window: 601 });
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_window_too_long");
});

test("expired agreement does not verify or settle", async (t) => {
  const { base, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required);
  advance(600 + 86400); // past releaseAfter and the post-window expiry buffer
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_expired");
  // Never served, so settle refunds the payer even past expiry.
  const res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).state, "refunded");
});

test("over-lock verifies; excess is refunded, never paid to payTo", async (t) => {
  const { base, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required, { amount: "26000000" });
  assert.equal((await retry(base, required, body.id)).status, 200);
  advance(601);
  const res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  const settled = await res.json();
  assert.equal(settled.state, "released");
  assert.equal(settled.releasedAmount, TERMS.amount);
  assert.equal(settled.excessRefund, "1000000");
});

test("agreement presented by a different payer does not verify", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { body, info } = await lock(base, required);
  const out = await retryInfo(base, required, {
    ...info, agreement: { id: body.id, payer: "0x9999999999999999999999999999999999999999" },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_binding_mismatch");
});

test("conformance vectors cover every spec error reason", async () => {
  const vectors = JSON.parse(await readFile(new URL("./conformance-vectors.json", import.meta.url), "utf8"));
  const errors = vectors.vectors.map((v) => v.expect.error ?? v.expect.settleBeforeExpiryError).filter(Boolean);
  assert.deepEqual([...new Set(errors)].sort(), [
    "escrowed_settlement_agreement_already_served",
    "escrowed_settlement_agreement_not_found",
    "escrowed_settlement_arbiter_mismatch",
    "escrowed_settlement_binding_mismatch",
    "escrowed_settlement_expired",
    "escrowed_settlement_missing_agreement",
    "escrowed_settlement_nonce_reused",
    "escrowed_settlement_objected",
    "escrowed_settlement_terms_mismatch",
    "escrowed_settlement_window_not_over",
    "escrowed_settlement_window_too_long",
  ]);
});

test("same agreement cannot be served twice (one lock, one delivery)", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { body } = await lock(base, required);
  assert.equal((await retry(base, required, body.id)).status, 200);
  const replay = await retry(base, required, body.id);
  assert.equal(replay.status, 402);
  assert.equal(replay.body.error, "escrowed_settlement_agreement_already_served");
});

test("locked but never served refunds instead of releasing", async (t) => {
  const { base, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required);
  advance(601); // window over, no verify/serve ever recorded
  const res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).state, "refunded");
});

test("payer equal to payTo or arbiter is rejected at lock (rule 2)", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const asPayTo = await lock(base, required, { payer: TERMS.payTo });
  assert.equal(asPayTo.status, 400);
  assert.equal(asPayTo.body.error, "escrowed_settlement_arbiter_mismatch");
  const required2 = await get402(base);
  const asArbiter = await lock(base, required2, { payer: ARBITER });
  assert.equal(asArbiter.status, 400);
  assert.equal(asArbiter.body.error, "escrowed_settlement_arbiter_mismatch");
});

test("verify pins arbiter to the issued value, not the echoed info.arbiter", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const rogue = "0x9999999999999999999999999999999999999999";
  const { body, info } = await lock(base, required, { arbiter: rogue });
  const out = await retryInfo(base, required, {
    ...info, arbiter: rogue, agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_arbiter_mismatch");
});

test("verify caps window at the advertised windowSeconds, not the echoed one", async (t) => {
  const { base } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required, { window: 5000 });
  const out = await retryInfo(base, required, {
    ...info, windowSeconds: 5000, agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_window_too_long");
});

test("never-issued nonce cannot lock or verify (rule 3)", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const forged = await lock(base, required, { nonce: "never_issued_12345" });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.error, "escrowed_settlement_binding_mismatch");
});

test("agreement on another network does not verify", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { body } = await lock(base, required, { network: "eip155:1" });
  assert.equal(body.network, "eip155:1");
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_terms_mismatch");
});

test("echoed info.arbiter differing from issued does not verify (rule 4)", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { body, info } = await lock(base, required);
  const out = await retryInfo(base, required, {
    ...info, arbiter: "0x9999999999999999999999999999999999999999",
    agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_arbiter_mismatch");
});

test("agreement window exceeding echoed info.windowSeconds does not verify (rule 5)", async (t) => {
  const { base } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required, { window: 600 });
  const out = await retryInfo(base, required, {
    ...info, windowSeconds: 300, agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_window_too_long");
});

test("omitted echoed info.windowSeconds does not verify (rule 5)", async (t) => {
  const { base } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required, { window: 600 });
  const { windowSeconds: _omitted, ...echoed } = info;
  const out = await retryInfo(base, required, {
    ...echoed, agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_window_too_long");
});

test("non-numeric echoed info.windowSeconds does not verify (rule 5)", async (t) => {
  const { base } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required, { window: 600 });
  const out = await retryInfo(base, required, {
    ...info, windowSeconds: "abc", agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_window_too_long");
});

const CRITERIA = "0x" + "ab".repeat(32);
const DECISION = "0x" + "cd".repeat(32);

async function bootCriteria(t) {
  let clock = 1_800_000_000;
  const { server, escrow } = createApp({ windowSeconds: 600, criteriaDigest: CRITERIA, now: () => clock });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  return { base: `http://localhost:${server.address().port}`, escrow, advance: (s) => (clock += s) };
}

test("criteriaDigest advertised, committed in agreement, echoed in outcome", async (t) => {
  const { base } = await bootCriteria(t);
  const required = await get402(base);
  const info = required.extensions["escrowed-settlement"].info;
  assert.equal(info.criteriaDigest, CRITERIA);
  const { status, body } = await lock(base, required, { criteriaDigest: CRITERIA });
  assert.equal(status, 201);
  assert.equal(body.criteriaDigest, CRITERIA);
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 200);
  assert.equal(out.body.settlement.extensions["escrowed-settlement"].info.criteriaDigest, CRITERIA);
});

test("agreement committing to different criteria does not verify", async (t) => {
  const { base } = await bootCriteria(t);
  const required = await get402(base);
  const { body } = await lock(base, required, { criteriaDigest: "0x" + "ef".repeat(32) });
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_binding_mismatch");
});

test("agreement omitting advertised criteria does not verify", async (t) => {
  const { base } = await bootCriteria(t);
  const required = await get402(base);
  const { body } = await lock(base, required);
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_binding_mismatch");
});

test("echoed criteriaDigest differing or omitted does not verify", async (t) => {
  const { base } = await bootCriteria(t);
  const required = await get402(base);
  const { body, info } = await lock(base, required, { criteriaDigest: CRITERIA });
  const wrong = await retryInfo(base, required, {
    ...info, criteriaDigest: "0x" + "ef".repeat(32), agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(wrong.status, 402);
  assert.equal(wrong.body.error, "escrowed_settlement_binding_mismatch");
  const { criteriaDigest: _omitted, ...echoed } = info;
  const omitted = await retryInfo(base, required, {
    ...echoed, agreement: { id: body.id, payer: PAYER },
  });
  assert.equal(omitted.status, 402);
  assert.equal(omitted.body.error, "escrowed_settlement_binding_mismatch");
});

test("criteria invented when none advertised does not verify", async (t) => {
  const { base } = await boot(t);
  const required = await get402(base);
  const { body } = await lock(base, required, { criteriaDigest: CRITERIA });
  const out = await retry(base, required, body.id);
  assert.equal(out.status, 402);
  assert.equal(out.body.error, "escrowed_settlement_binding_mismatch");
});

test("objection carries optional decisionDigest; malformed digest rejected", async (t) => {
  const { base, advance } = await bootCriteria(t);
  const required = await get402(base);
  const { body } = await lock(base, required, { criteriaDigest: CRITERIA });
  assert.equal((await retry(base, required, body.id)).status, 200);
  let res = await fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: ARBITER, decisionDigest: "not-a-digest" }),
  });
  assert.equal((await res.json()).error, "escrowed_settlement_binding_mismatch");
  res = await fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: ARBITER, decisionDigest: DECISION }),
  });
  const objected = await res.json();
  assert.equal(objected.state, "objected");
  assert.equal(objected.objectionSource, "arbiter");
  assert.equal(objected.decisionDigest, DECISION);
  advance(600 + 86400);
  res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).state, "refunded");
});

test("verified then delivery fails, no objection: releases (arbiter is the protection)", async (t) => {
  const { base, escrow, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required);
  // Verify succeeds and records the delivery; the server then crashes /
  // returns 500 before sending anything. servedAt is already set.
  const verified = escrow.verify({ ...info, agreement: { id: body.id, payer: PAYER } });
  assert.ok(verified.agreement.servedAt !== null);
  advance(601); // window ends, arbiter never objected
  const res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).state, "released");
});

test("verified then delivery fails, payTo records failure: refunds after expiry", async (t) => {
  const { base, escrow, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required);
  assert.ok(escrow.verify({ ...info, agreement: { id: body.id, payer: PAYER } }).agreement);
  // Only payTo may concede its own failed delivery.
  let res = await fetch(`${base}/agreements/${body.id}/failed`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ caller: PAYER }),
  });
  assert.equal((await res.json()).error, "escrowed_settlement_arbiter_mismatch");
  res = await fetch(`${base}/agreements/${body.id}/failed`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: TERMS.payTo, decisionDigest: DECISION }),
  });
  const failed = await res.json();
  assert.equal(failed.state, "objected");
  assert.equal(failed.objectionSource, "payTo");
  assert.equal(failed.decisionDigest, DECISION);
  advance(600 + 86400);
  res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).state, "refunded");
});

test("second objection cannot overwrite first decisionDigest", async (t) => {
  const { base } = await bootCriteria(t);
  const required = await get402(base);
  const { body } = await lock(base, required, { criteriaDigest: CRITERIA });
  assert.equal((await retry(base, required, body.id)).status, 200);
  const object = (decisionDigest) => fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: ARBITER, ...(decisionDigest ? { decisionDigest } : {}) }),
  }).then((r) => r.json());
  assert.equal((await object(DECISION)).decisionDigest, DECISION);
  // Objecting again with a different digest fails; the first record stands.
  assert.equal((await object("0x" + "ef".repeat(32))).error, "escrowed_settlement_objected");
  // Objecting again with no digest must not erase the recorded one.
  assert.equal((await object(null)).error, "escrowed_settlement_objected");
  // State precedes digest format: malformed digest on a second objection
  // still reports the standing record, not a binding mismatch.
  assert.equal((await object("bad")).error, "escrowed_settlement_objected");
  const res = await fetch(`${base}/agreements/${body.id}/settle`, { method: "POST", body: "{}" });
  assert.equal((await res.json()).error, "escrowed_settlement_objected");
});

test("objection after payTo conceded failure fails; source stays payTo", async (t) => {
  const { base, escrow } = await boot(t, 600);
  const required = await get402(base);
  const { body, info } = await lock(base, required);
  assert.ok(escrow.verify({ ...info, agreement: { id: body.id, payer: PAYER } }).agreement);
  let res = await fetch(`${base}/agreements/${body.id}/failed`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: TERMS.payTo, decisionDigest: DECISION }),
  });
  assert.equal((await res.json()).objectionSource, "payTo");
  res = await fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: ARBITER, decisionDigest: "0x" + "ef".repeat(32) }),
  });
  assert.equal((await res.json()).error, "escrowed_settlement_objected");
  const agreement = escrow.agreements.get(body.id);
  assert.ok(agreement);
  assert.equal(agreement.objectionSource, "payTo");
  assert.equal(agreement.decisionDigest, DECISION);
});

test("objection after window reports window error, not objected", async (t) => {
  const { base, advance } = await boot(t, 600);
  const required = await get402(base);
  const { body } = await lock(base, required);
  advance(601);
  const res = await fetch(`${base}/agreements/${body.id}/object`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ caller: ARBITER, decisionDigest: DECISION }),
  });
  assert.equal((await res.json()).error, "escrowed_settlement_window_not_over");
});

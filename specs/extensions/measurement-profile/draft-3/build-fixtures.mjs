// Generates synthetic draft-3 conformance fixtures and pins all prior draft-1 and draft-2 fixture bytes.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jcs } from "../check-fixtures.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(root, "../../../..");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const save = (name, value) => writeFileSync(root + name, JSON.stringify(value, null, 2) + "\n");

const priorPaths = [
  ...readdirSync(resolve(root, "../fixtures"))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => `specs/extensions/measurement-profile/fixtures/${f}`),
  ...readdirSync(resolve(root, "../draft-2/fixtures"))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => `specs/extensions/measurement-profile/draft-2/fixtures/${f}`),
];

save("history.json", {
  prior_fixture_count: priorPaths.length,
  prior_files_unchanged: true,
  files: priorPaths.map((relPath) => {
    const bytes = readFileSync(resolve(repoRoot, relPath));
    return { path: relPath, bytes: bytes.length, sha256: sha(bytes) };
  }),
});

const reference = (filename) => ({
  uri: `https://publisher.example/fixtures/draft-2/${filename}`,
  sha256: sha(readFileSync(resolve(root, "../draft-2", filename))),
});

const kid = "did:web:publisher.example#test-key-1";
const privateKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    createHash("sha256").update(`x402 measurement profile test key ${kid}`).digest(),
  ]),
  format: "der",
  type: "pkcs8",
});

const baseUnpaid = {
  profile: "x402-measurement-profile/draft-3",
  kid,
  definition: {
    probe_level: "unpaid_request",
    unit: "resource",
    population: { ...reference("population.json"), size: 3 },
    as_of: "2026-12-07T00:00:00Z",
    terms_source: "mixed",
    method: reference("method.json"),
    observations: reference("observations.json"),
  },
  checks: [
    { id: "x402.payto-nonzero", level: "passive", checked: 2, failed: 0 },
    { id: "x402.availability", level: "passive", checked: 3, failed: 1 },
    { id: "x402.challenge-correctness", level: "passive", checked: 2, failed: 1 },
  ],
  not_measured: [
    { id: "x402.client-intent-nonce", level: "passive", reason: "out_of_scope" },
    { id: "x402.seller-retry-idempotency", level: "permissioned", reason: "no_permission" },
    { id: "x402.replay-protection", level: "permissioned", reason: "no_permission" },
    { id: "x402.payto-key-storage", level: "permissioned", reason: "not_defined" },
  ],
};

const grantPin = sha("x402 synthetic operator permission grant 2026-12-07 seller.example");
const basePermissioned = {
  profile: "x402-measurement-profile/draft-3",
  kid,
  definition: {
    probe_level: "permissioned",
    unit: "payment",
    population: {
      uri: "https://publisher.example/fixtures/draft-3/permissioned-intents.json",
      sha256: sha('["intent-1","intent-2","intent-3"]'),
      size: 3,
    },
    as_of: "2026-12-07T00:00:00Z",
    terms_source: "header",
    permission: {
      granted_by: "did:web:seller.example",
      scope: "staging-settlement-retry-2026-12",
      as_of: "2026-12-06T12:00:00Z",
      sha256: grantPin,
    },
  },
  checks: [
    { id: "x402.payto-nonzero", level: "passive", checked: 3, failed: 0 },
    { id: "x402.client-intent-nonce", level: "passive", checked: 3, failed: 0 },
    { id: "x402.seller-retry-idempotency", level: "permissioned", checked: 3, failed: 1 },
    { id: "x402.replay-protection", level: "permissioned", checked: 3, failed: 0 },
  ],
  not_measured: [
    { id: "x402.availability", level: "passive", reason: "out_of_scope" },
    { id: "x402.challenge-correctness", level: "passive", reason: "out_of_scope" },
    { id: "x402.payto-key-storage", level: "permissioned", reason: "not_defined" },
  ],
};

mkdirSync(root + "fixtures", { recursive: true });

const specs = [
  ["pass-complete-accounting", baseUnpaid, () => {}, null, "romeoreynolds #1/#2/#5 valid baseline"],
  ["pass-permissioned-grant", basePermissioned, () => {}, null, "romeoreynolds #4/#5 valid permissioned record with grant pin"],
  [
    "omitted-permissioned-check",
    baseUnpaid,
    (r) => {
      r.not_measured = r.not_measured.filter((c) => c.id !== "x402.replay-protection");
    },
    "incomplete_check_accounting",
    "romeoreynolds #1: dropping a permissioned check from not_measured fails accounting",
  ],
  [
    "vacuous-zero-checked",
    baseUnpaid,
    (r) => {
      r.checks[0].checked = 0;
    },
    "zero_checked_in_results",
    "romeoreynolds #2: checked: 0 in checks fails as vacuous",
  ],
  [
    "chain-read-payto-nonzero",
    baseUnpaid,
    (r) => {
      r.definition.probe_level = "chain_read";
      r.definition.terms_source = "listing";
      delete r.definition.method;
      delete r.definition.observations;
      r.checks = [{ id: "x402.payto-nonzero", level: "passive", checked: 2, failed: 0 }];
      r.not_measured = [
        { id: "x402.availability", level: "passive", reason: "out_of_scope" },
        { id: "x402.challenge-correctness", level: "passive", reason: "out_of_scope" },
        { id: "x402.client-intent-nonce", level: "passive", reason: "out_of_scope" },
        { id: "x402.seller-retry-idempotency", level: "permissioned", reason: "no_permission" },
        { id: "x402.replay-protection", level: "permissioned", reason: "no_permission" },
        { id: "x402.payto-key-storage", level: "permissioned", reason: "not_defined" },
      ];
    },
    "result_above_probe_level",
    "romeoreynolds #3: chain_read record cannot report x402.payto-nonzero",
  ],
  [
    "terms-none-payto-nonzero",
    baseUnpaid,
    (r) => {
      r.definition.terms_source = "none";
    },
    "terms_unavailable",
    "romeoreynolds #3: terms_source: none cannot report x402.payto-nonzero",
  ],
  [
    "permission-grant-unpinned",
    basePermissioned,
    (r) => {
      delete r.definition.permission.sha256;
    },
    "not_pinned",
    "romeoreynolds #4: permission grant object without sha256 fails pin requirement",
  ],
  [
    "retired-combined-idempotency",
    baseUnpaid,
    (r) => {
      r.not_measured[1].id = "x402.settle-idempotency";
    },
    "definition_missing",
    "romeoreynolds #5: retired combined x402.settle-idempotency id is rejected in draft-3",
  ],
  [
    "unpaid-cannot-report-client-nonce",
    baseUnpaid,
    (r) => {
      const moved = r.not_measured.shift();
      r.checks.push({ id: moved.id, level: moved.level, checked: 1, failed: 0 });
    },
    "result_above_probe_level",
    "romeoreynolds #5: unpaid_request cannot report x402.client-intent-nonce (requires paid_call or permissioned)",
  ],
  [
    "unknown-not-measured-reason",
    baseUnpaid,
    (r) => {
      r.not_measured[0].reason = "skipped";
    },
    "malformed",
    "romeoreynolds smaller note: unknown not_measured.reason value fails schema check",
  ],
];

for (const [name, template, change, reason, creditNote] of specs) {
  const record = structuredClone(template);
  change(record);
  record.signature = "ed25519:" + sign(null, Buffer.from(jcs(record)), privateKey).toString("base64");
  save(`fixtures/${name}.json`, {
    summary: `Synthetic draft-3 conformance case: ${name} (${creditNote})`,
    signed_with: kid,
    pointer: {
      uri: `https://publisher.example/records/draft-3/${name}.json`,
      sha256: sha(jcs(record)),
    },
    record,
    expect: reason ? { verdict: "invalid", reason } : { verdict: "valid" },
  });
}
console.log(`wrote history.json and ${specs.length} draft-3 fixtures`);

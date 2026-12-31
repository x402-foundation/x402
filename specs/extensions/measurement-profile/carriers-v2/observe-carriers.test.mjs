import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { observeCarriers as oldObserve } from "../carriers/observe-carriers.mjs";
import { verifyCarrierRecord as oldVerify } from "../carriers/replay.mjs";
import { observeCarriers, readNetworkMap, summarizeCarriers, decodeBase58Address } from "./observe-carriers.mjs";
import { verifyCarrierRecord } from "./replay.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url));
const json = (name) => JSON.parse(read(name));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const method = json("method.json"), map = read("network-map.json"), proof = json("counterexample.json");
const oldMethod = json("../carriers/method.json"), oldMap = read("../carriers/network-map.json");
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const ASSET = "So11111111111111111111111111111111111111112";
const EVM = "0x" + "aBcD".repeat(10);
const option = (change = {}) => ({ scheme: "exact", network: SOL, amount: "1000", asset: ASSET,
  payTo: proof.a, maxTimeoutSeconds: 60, ...change });
const document = (offers) => ({ x402Version: 2, resource: { url: "https://seller.example/constructed" }, accepts: offers });
function capture(name, headerOffers, bodyOffers, bodyChange = {}) {
  return { name, url: "https://seller.example/" + name, outcome: "response", status: 402,
    header: { observed: true, value: Buffer.from(JSON.stringify(document(headerOffers))).toString("base64") },
    body: { observed: true, value: JSON.stringify({ ...document(bodyOffers), ...bodyChange }) } };
}
const different = { terms_agree: "differ", carrier_mismatch: "disjoint", carriers_disjoint: true,
  challenge_correctness: "not_measured", challenge_reason: "carriers_disjoint", address_syntax: "checked" };
const same = { terms_agree: "offer", carriers_disjoint: false, challenge_correctness: "pass", address_syntax: "checked" };
const unreadable = { terms_agree: "unmeasured", carriers_disjoint: "unmeasured", challenge_correctness: "not_measured",
  challenge_reason: "offer_key_unreadable", address_syntax: "unmeasured" };
const vectors = [
  [capture("solana-recipient-case", [option()], [option({ network: "solana", payTo: proof.b })]), different],
  [capture("solana-asset-case", [option({ asset: proof.a })], [option({ network: "solana", asset: proof.b })]), different],
  [capture("solana-identical-alias", [option()], [option({ network: "solana-mainnet" })]), same],
  [capture("solana-unrelated", [option()], [option({ network: "solana", payTo: "8" + "A".repeat(43) })]), different],
  [capture("solana-zero-prefix", [option({ payTo: "1".repeat(32) })], [option({ network: "solana", payTo: "1".repeat(32) })]), same],
  [capture("evm-case", [option({ network: "eip155:8453", payTo: EVM, asset: EVM })],
    [option({ network: "base", payTo: EVM.toLowerCase(), asset: EVM.toLowerCase() })]), same],
  [capture("unknown-case", [option({ network: "unknown:1", payTo: "AbC", asset: "token" })],
    [option({ network: "unknown:1", payTo: "abc", asset: "token" })]), { ...different, address_syntax: "unmeasured" }],
  [capture("unknown-equal-text", [option({ network: "unknown:1", payTo: "not-an-address", asset: "token" })],
    [option({ network: "unknown:1", payTo: "not-an-address", asset: "token" })], { note: "force the offer rung" }),
    { ...same, address_syntax: "unmeasured" }],
  [capture("unlisted-evm-network", [option({ network: "eip155:999999", payTo: EVM, asset: EVM })],
    [option({ network: "eip155:999999", payTo: EVM.toLowerCase(), asset: EVM.toLowerCase() })]),
    { ...different, address_syntax: "unmeasured" }],
  [capture("solana-bad-alphabet", [option()], [option({ network: "solana", payTo: "0".repeat(44) })]), unreadable],
  [capture("solana-short", [option()], [option({ network: "solana", payTo: "A".repeat(31) })]), unreadable],
  [capture("solana-33-bytes", [option()], [option({ network: "solana", payTo: "z".repeat(44) })]), unreadable],
  [capture("evm-short", [option({ network: "eip155:8453", payTo: EVM, asset: EVM })],
    [option({ network: "base", payTo: "0xabcd", asset: EVM })]), unreadable],
  [capture("evm-nonhex", [option({ network: "eip155:8453", payTo: EVM, asset: EVM })],
    [option({ network: "base", payTo: EVM, asset: "0x" + "g".repeat(40) })]), unreadable],
  [capture("solana-trailing-newline", [option()], [option({ network: "solana", payTo: proof.a + "\n" })]), unreadable],
  [capture("evm-trailing-newline", [option({ network: "eip155:8453", payTo: EVM, asset: EVM })],
    [option({ network: "base", payTo: EVM + "\n", asset: EVM })]), unreadable],
];
const selected = (row, expect) => Object.fromEntries(Object.keys(expect).map((key) => [key,
  key === "challenge_reason" ? row.challenge_correctness.reason
    : key === "challenge_correctness" ? row.challenge_correctness.state : row[key]]));

test("all 56 historical profile files retain their exact bytes", () => {
  const base = json("base-files.json");
  assert.equal(base.base_revision, "14e4309cc142280d749af8a61638d5b6cb160bd1");
  assert.equal(base.files.length, 56);
  for (const entry of base.files) {
    const bytes = read("../../../../" + entry.path);
    assert.equal(bytes.length, entry.bytes, entry.path);
    assert.equal(sha(bytes), entry.sha256, entry.path);
  }
});

test("constructed proof is two different 32-byte base58 addresses with equal ASCII lowercase", () => {
  assert.equal(proof.constructed, true);
  assert.equal(proof.a.toLowerCase(), proof.b.toLowerCase());
  assert.notEqual(proof.a, proof.b);
  for (const name of ["a", "b"]) {
    const bytes = decodeBase58Address(proof[name]);
    assert.equal(bytes.length, 32);
    assert.equal(bytes.toString("hex"), proof[name + "_hex"]);
  }
  assert.notDeepEqual(decodeBase58Address(proof.a), decodeBase58Address(proof.b));
  const old = oldObserve(vectors[0][0], oldMethod, oldMap);
  assert.deepEqual(selected(old, proof.draft_1), proof.draft_1);
  assert.deepEqual(selected(observeCarriers(vectors[0][0], method, map), proof.draft_2), proof.draft_2);
});

for (const [sample, expect] of vectors) test(sample.name, () => {
  const observed = observeCarriers(sample, method, map);
  assert.deepEqual(selected(observed, expect), expect);
  if (sample.name.startsWith("unknown-") || sample.name === "unlisted-evm-network") {
    assert.equal(observed.unmeasured.address_syntax, "unknown_network_encoding");
  }
});

test("byte/JSON agreement does not imply address syntax was checked", () => {
  const sample = capture("same-bytes", [option()], [option()]);
  const bytes = observeCarriers(sample, method, map);
  assert.equal(bytes.terms_agree, "bytes");
  assert.equal(bytes.address_syntax, "unmeasured");
  sample.body.value = JSON.stringify(document([option()]), null, 2);
  const value = observeCarriers(sample, method, map);
  assert.equal(value.terms_agree, "json");
  assert.equal(value.unmeasured.address_syntax, "offer_comparison_not_reached");
});

test("base58 zero prefixes and bounds are handled before decoding oversized input", () => {
  assert.deepEqual(decodeBase58Address("1".repeat(32)), Buffer.alloc(32));
  for (const value of ["1".repeat(31), "1".repeat(33), "z".repeat(44), "A".repeat(10000), "0".repeat(44), "O".repeat(44), null]) {
    assert.equal(decodeBase58Address(value), null);
  }
});

test("method and map versions are explicit; historical signed record still replays only under draft-1", () => {
  assert.equal(method.id, "x402-http-carriers/draft-2");
  assert.equal(method.network_map.sha256, sha(map));
  const fixture = json("../carriers/fixtures/pass-carriers.json"), keys = json("../fixtures/key-set.json");
  const bytes = Object.fromEntries(["population", "method", "observations", "network-map"].map((name) =>
    [name.replace("-", "_"), read("../carriers/" + name + ".json")]));
  assert.equal(oldVerify(fixture, keys, bytes).verdict, "reproduced");
  assert.deepEqual(verifyCarrierRecord(fixture, keys, bytes), { verdict: "not_evaluated", reason: "definition_missing" });
  const wrongMethod = observeCarriers(vectors[0][0], oldMethod, oldMap);
  assert.equal(wrongMethod.challenge_correctness.state, "not_measured");
  assert.equal(wrongMethod.terms_agree, "unmeasured");
  const oldPinned = { ...method, network_map: { ...method.network_map, sha256: sha(oldMap) } };
  assert.equal(readNetworkMap(oldPinned, oldMap).reason, "network_map_unsupported");
});

const python = (captures, m = method, bytes = map) => JSON.parse(execFileSync("python3", [fileURLToPath(new URL("check-python.py", import.meta.url))], {
  input: JSON.stringify({ population: captures.map((c) => c.url), captures, method: m, network_map_base64: bytes === null ? null : bytes.toString("base64") }),
  encoding: "utf8", maxBuffer: 1 << 22,
}));

test("independent Python matches Node on 16 new vectors and all 53 retained synthetic captures", () => {
  const captures = [...vectors.map(([sample]) => sample), ...json("../carriers/observations.json")];
  assert.equal(captures.length, 69);
  const observed = summarizeCarriers(captures.map((c) => c.url), captures, method, map);
  assert.deepEqual(python(captures), observed);
  assert.equal(observed.observations[0].challenge_correctness.state, "not_measured");
});

test("both implementations reject lost, altered, old and conflicting map policies", () => {
  const capture = vectors[0][0];
  const changed = Buffer.concat([map, Buffer.from(" ")]);
  const badPolicy = json("network-map.json");
  badPolicy.map.solana.payTo = "evm-hex20";
  const badBytes = Buffer.from(JSON.stringify(badPolicy));
  const alias = json("network-map.json");
  alias.map[SOL] = { caip2: "eip155:8453", payTo: "evm-hex20", asset: "evm-hex20" };
  const aliasBytes = Buffer.from(JSON.stringify(alias));
  const pinned = (bytes) => ({ ...method, network_map: { ...method.network_map, sha256: sha(bytes) } });
  for (const [m, bytes, reason] of [[method, null, "network_map_unavailable"], [method, changed, "network_map_digest_mismatch"],
    [pinned(oldMap), oldMap, "network_map_unsupported"], [pinned(badBytes), badBytes, "network_map_unsupported"],
    [pinned(aliasBytes), aliasBytes, "network_map_unsupported"]]) {
    const observed = summarizeCarriers([capture.url], [capture], m, bytes);
    assert.equal(observed.observations[0].unmeasured.terms_agree, reason);
    assert.equal(observed.observations[0].challenge_correctness.state, "not_measured");
    assert.deepEqual(python([capture], m, bytes), observed);
  }
});

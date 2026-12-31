// Read-only check of the live reference binding documented in
// specs/extensions/escrowed-settlement.md (appendix): GET the facilitator's
// /supported and print the timotheia-agreement kinds. No wallet, no
// signature, no transaction, no funds move.
//
//   node check-supported.mjs
//   FACILITATOR_URL=https://api.timotheia.com/api/x402 node check-supported.mjs
const base = (process.env.FACILITATOR_URL ?? "https://api.timotheia.com/api/x402").replace(/\/$/, "");

const res = await fetch(`${base}/supported`);
if (!res.ok) throw new Error(`GET ${base}/supported -> ${res.status}`);
const { kinds } = await res.json();
const escrowKinds = (kinds ?? []).filter((k) => k.scheme === "timotheia-agreement");
if (escrowKinds.length === 0) throw new Error("no timotheia-agreement kinds in /supported");

for (const kind of escrowKinds) {
  const extra = kind.extra ?? {};
  console.log(
    kind.network,
    extra.chain ?? "",
    extra.assetSymbol ?? "",
    "maxWindowSeconds=" + (extra.maxWindowSeconds ?? "?"),
    "requires=" + (extra.requires ?? []).join(","),
  );
  if (!(extra.requires ?? []).includes("nonce") || !(extra.requires ?? []).includes("arbiter"))
    throw new Error(`kind ${kind.network} does not require nonce+arbiter`);
  if (extra.maxWindowSeconds !== 604800)
    throw new Error(`kind ${kind.network} maxWindowSeconds ${extra.maxWindowSeconds} != 604800 (spec cap)`);
}
console.log(`ok: ${escrowKinds.length} timotheia-agreement kind(s), read-only check passed`);

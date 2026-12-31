// Reference client for the `escrowed-settlement` extension
// (specs/extensions/escrowed-settlement.md), Timotheia binding.
//
// Standalone demo: no dependencies beyond Node >= 18 (global fetch).
// Run:  npx tsx index.ts [url]   (default http://localhost:4021/premium)
//
// Flow:
//   1. GET the resource; on 402, read the `escrowed-settlement` extension
//      and the matching `escrowed-settlement` entry in `accepts`.
//   2. Check the advertised terms against local policy (provider allowlist,
//      amount cap, beneficiary, expiry) BEFORE funding anything, and
//      cross-check the agreement itself. If the agreement state cannot be
//      read, abort — never fund blind.
//   3. Fund the agreement. Funding itself is provider-specific: for
//      Timotheia the API returns approve + create/fund transactions for the
//      client's own wallet to sign and send (the server never custodies).
//      This demo stops at the unsigned step list unless FUND=1 and a
//      signer is wired in — it never moves funds by default.
//   4. Retry with a valid v2 PaymentPayload in the PAYMENT-SIGNATURE
//      header: `accepted` = the escrow entry, `payload: {}`, extension
//      `info` echoed in full with `fundingTx` appended.

const URL_ = process.argv[2] ?? "http://localhost:4021/premium";
const TIMOTHEIA_API = process.env.TIMOTHEIA_API ?? "https://api.timotheia.com";

// Local policy: only fund escrow we understand, within a cap.
const POLICY = {
  providers: new Set(["timotheia"]),
  maxAmount: 10_000_000n, // 10 USDC (6 decimals)
};

// CAIP-2 -> Timotheia chain key, for the verifyUrl fallback.
const CHAIN_KEYS: Record<string, string> = {
  "eip155:8453": "base",
  "eip155:4663": "robinhood",
  "eip155:99901": "elysium",
  "eip155:5042": "arc",
};

function sameAddress(a: unknown, b: unknown): boolean {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a.toLowerCase() === b.toLowerCase()
  );
}

// Every advertised condition must be present on the agreement with every
// advertised field matching exactly — e.g. a panel threshold, an arbiter
// address, or a proof verifierId/inputCommitment. Matching on type alone
// would accept a weaker condition set (panel 1-of-n for advertised 2-of-n,
// a different arbiter). The only at-least comparison is windowSeconds,
// where a longer dispute/veto window is unambiguously stronger. A field
// the agreement read does not return is a mismatch (fail-closed), never a
// skipped check: if a provider cannot surface a field (e.g. a threshold
// that only exists in calldata), decode it or refuse to fund.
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

function conditionsMatch(advertised: any, agreement: any): boolean {
  if (!Array.isArray(advertised) || advertised.length === 0) return true;
  const actual = agreement.conditions ?? agreement.condition;
  const list = Array.isArray(actual) ? actual : actual ? [actual] : null;
  if (!list) return false;
  return advertised.every((want: any) =>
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

async function main() {
  const first = await fetch(URL_);
  if (first.status !== 402) {
    console.log(first.status, await first.text());
    return;
  }
  const challenge: any = await first.json();
  const ext = challenge?.extensions?.["escrowed-settlement"];
  if (!ext) throw new Error("server did not advertise escrowed-settlement");
  const info = ext.info;
  // The escrow offer must also be a valid v2 accepts entry, terms matching.
  const accepted = (challenge.accepts ?? []).find(
    (entry: any) => entry?.scheme === "escrowed-settlement",
  );
  if (!challenge.resource?.url || !accepted) {
    throw new Error(
      "challenge is not a valid v2 PaymentRequired with an escrow entry",
    );
  }
  if (
    accepted.network !== info.network ||
    accepted.amount !== info.amount ||
    !sameAddress(accepted.asset, info.asset) ||
    !sameAddress(accepted.payTo, info.payTo) ||
    typeof accepted.maxTimeoutSeconds !== "number"
  ) {
    throw new Error("escrow accepts entry does not match advertised info");
  }
  console.log("402 challenge, escrow offer:", info);

  // --- policy checks before funding (spec: client conformance) ---
  if (!POLICY.providers.has(info.provider)) {
    throw new Error(`unknown escrow provider: ${info.provider}`);
  }
  if (
    !/^[0-9]+$/.test(String(info.amount)) ||
    BigInt(info.amount) > POLICY.maxAmount
  ) {
    throw new Error(`amount ${info.amount} exceeds local cap or is malformed`);
  }
  if (info.expiresAt && info.expiresAt * 1000 < Date.now()) {
    throw new Error("advertised agreement already expired");
  }
  // Cross-check the agreement itself, not just the challenge. Abort if the
  // state cannot be read — funding blind is how substituted agreements win.
  const chainKey = CHAIN_KEYS[info.network];
  const verifyUrl =
    info.verifyUrl ??
    (chainKey
      ? `${TIMOTHEIA_API}/api/v1/agreements/${info.agreementId}?chain=${chainKey}`
      : undefined);
  if (!verifyUrl) {
    throw new Error(`no verifyUrl and unknown network ${info.network}; aborting`);
  }
  const agreementRes = await fetch(verifyUrl);
  if (!agreementRes.ok) {
    throw new Error(
      `cannot read agreement state (${agreementRes.status}); aborting before funding`,
    );
  }
  const agreement: any = await agreementRes.json();
  if (!sameAddress(agreement.payee ?? agreement.payTo, info.payTo)) {
    throw new Error("agreement beneficiary does not match challenge");
  }
  const amount = agreement.amountRaw ?? agreement.amount;
  if (
    typeof amount !== "string" ||
    !/^[0-9]+$/.test(amount) ||
    BigInt(amount) !== BigInt(info.amount)
  ) {
    throw new Error("agreement amount does not match challenge exactly");
  }
  if (!sameAddress(agreement.asset ?? agreement.token, info.asset)) {
    throw new Error("agreement asset does not match challenge");
  }
  if (!conditionsMatch(info.conditions, agreement)) {
    throw new Error("agreement conditions do not match advertised conditions");
  }
  const expiresAt = Number(
    agreement.expiresAt ?? agreement.expiry ?? agreement.deadline ?? NaN,
  );
  if (info.expiresAt !== undefined) {
    if (!Number.isFinite(expiresAt) || expiresAt !== info.expiresAt) {
      throw new Error("agreement expiry does not match challenge");
    }
  }
  if (Number.isFinite(expiresAt) && expiresAt * 1000 < Date.now()) {
    throw new Error("agreement already expired");
  }
  console.log("agreement state:", agreement.status ?? agreement.state);

  // --- funding ---
  // Timotheia returns the exact approve + fund transactions for the
  // client's wallet; signing/sending them is the wallet's job. Wire your
  // signer (viem/ethers) here and set FUND=1 to actually fund.
  let fundingTx: string | undefined;
  if (process.env.FUND === "1") {
    throw new Error(
      "FUND=1: plug in your wallet signer to send the provider's " +
        "approve + fund transactions, then set fundingTx to the fund tx hash",
    );
  }
  console.log(
    "dry run: would fund agreement",
    info.agreementId,
    "amount",
    info.amount,
    "to",
    info.payTo,
    "(set FUND=1 with a signer to fund for real)",
  );

  // --- retry with a valid v2 PaymentPayload + full info echo ---
  const payload = {
    x402Version: 2,
    resource: challenge.resource,
    accepted,
    payload: {},
    extensions: {
      "escrowed-settlement": {
        info: {
          ...info,
          ...(fundingTx ? { fundingTx } : {}),
        },
        schema: ext.schema,
      },
    },
  };
  const retry = await fetch(URL_, {
    headers: {
      "payment-signature": Buffer.from(JSON.stringify(payload)).toString(
        "base64",
      ),
    },
  });
  console.log("retry:", retry.status, await retry.text());
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

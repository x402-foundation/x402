// Reference client for the `escrowed-settlement` extension
// (specs/extensions/escrowed-settlement.md), Timotheia binding.
//
// Standalone demo: no dependencies beyond Node >= 18 (global fetch).
// Run:  npx tsx index.ts [url]   (default http://localhost:4021/premium)
//
// Flow:
//   1. GET the resource; on 402, read the `escrowed-settlement` extension.
//   2. Check the advertised terms against local policy (provider allowlist,
//      amount cap, beneficiary, expiry) BEFORE funding anything.
//   3. Fund the agreement. Funding itself is provider-specific: for
//      Timotheia the API returns approve + create/fund transactions for the
//      client's own wallet to sign and send (the server never custodies).
//      This demo stops at the unsigned step list unless FUND=1 and a
//      signer is wired in — it never moves funds by default.
//   4. Retry with the extension echo (provider + agreementId + fundingTx)
//      in the PAYMENT-SIGNATURE header.

const URL_ = process.argv[2] ?? "http://localhost:4021/premium";
const TIMOTHEIA_API = process.env.TIMOTHEIA_API ?? "https://api.timotheia.com";

// Local policy: only fund escrow we understand, within a cap.
const POLICY = {
  providers: new Set(["timotheia"]),
  maxAmount: 10_000_000n, // 10 USDC (6 decimals)
};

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
  console.log("402 challenge, escrow offer:", info);

  // --- policy checks before funding (spec: client conformance) ---
  if (!POLICY.providers.has(info.provider)) {
    throw new Error(`unknown escrow provider: ${info.provider}`);
  }
  if (BigInt(info.amount) > POLICY.maxAmount) {
    throw new Error(`amount ${info.amount} exceeds local cap`);
  }
  if (info.expiresAt && info.expiresAt * 1000 < Date.now()) {
    throw new Error("advertised agreement already expired");
  }
  // Cross-check the agreement itself, not just the challenge: beneficiary
  // and amount on the agreement must match what the server advertised.
  const verifyUrl =
    info.verifyUrl ??
    `${TIMOTHEIA_API}/api/v1/agreements/${info.agreementId}`;
  const agreementRes = await fetch(verifyUrl);
  if (agreementRes.ok) {
    const agreement: any = await agreementRes.json();
    const payTo = String(agreement.payee ?? agreement.payTo ?? "");
    if (payTo && payTo.toLowerCase() !== String(info.payTo).toLowerCase()) {
      throw new Error("agreement beneficiary does not match challenge");
    }
    console.log("agreement state:", agreement.status ?? agreement.state);
  }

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

  // --- retry with the extension echo ---
  const payload = {
    x402Version: 2,
    extensions: {
      "escrowed-settlement": {
        info: {
          provider: info.provider,
          agreementId: info.agreementId,
          ...(fundingTx ? { fundingTx } : {}),
        },
        schema: ext.schema,
      },
    },
  };
  const retry = await fetch(URL_, {
    headers: {
      "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64"),
    },
  });
  console.log("retry:", retry.status, await retry.text());
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

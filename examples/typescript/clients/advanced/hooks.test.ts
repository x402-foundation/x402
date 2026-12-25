import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { getDefaultAsset } from "@x402/evm";
import { baseSepolia } from "viem/chains";
import { createApprovedFetch } from "./hooks";

const network = `eip155:${baseSepolia.id}` as const;
const { asset, name, version } = getDefaultAsset(network, "USDC");
const url = "https://example.test/weather";
const body = JSON.stringify({ city: "Toronto" });
const request = () => new Request(url, { method: "POST", body });
const quote = {
  url,
  method: "POST",
  bodySha256: createHash("sha256").update(body).digest("hex"),
  network,
  asset,
  amount: "10000",
  payTo: "0x0000000000000000000000000000000000000001",
};

const challenge = (terms = quote, resource = url, extra = {}, extensions = {}) => {
  const { network, asset, amount, payTo } = terms;
  const required = {
    x402Version: 2,
    resource: { url: resource },
    accepts: [
      {
        scheme: "exact",
        network,
        asset,
        amount,
        payTo,
        maxTimeoutSeconds: 60,
        extra: { name, version, ...extra },
      },
    ],
    extensions,
  };
  return new Response(null, {
    status: 402,
    headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(required)).toString("base64") },
  });
};

const mockSigner = () => ({
  address: "0x0000000000000000000000000000000000000002" as const,
  signTypedData: async () => "0x1234" as const,
});

test("a changed payee, amount or resource aborts before signing", async t => {
  const signer = mockSigner();
  const sign = t.mock.method(signer, "signTypedData");
  for (const response of [
    challenge({ ...quote, payTo: signer.address }),
    challenge({ ...quote, amount: "10001" }),
    challenge(quote, url + "/other"),
  ]) {
    const payment = createApprovedFetch(quote, signer, async () => response);
    await assert.rejects(payment.send(request()), /Payment creation aborted/);
  }
  assert.equal(sign.mock.callCount(), 0);
});

test("a transfer method outside the quote aborts before signing", async t => {
  const signer = { ...mockSigner(), readContract: async () => 0n };
  const sign = t.mock.method(signer, "signTypedData");
  const read = t.mock.method(signer, "readContract");
  const sponsoring = { eip2612GasSponsoring: { info: { version: "1" }, schema: {} } };
  for (const assetTransferMethod of ["permit2", "unknown"]) {
    const payment = createApprovedFetch(quote, signer, async () =>
      challenge(quote, url, { assetTransferMethod }, sponsoring),
    );
    await assert.rejects(payment.send(request()), /does not match the approved quote/);
    assert.equal(payment.status(), "ready");
  }
  assert.equal(sign.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
});

test("a different request body is rejected before fetching", async () => {
  const payment = createApprovedFetch(quote, mockSigner(), async () =>
    assert.fail("unexpected fetch"),
  );
  await assert.rejects(
    payment.send(new Request(url, { method: "POST", body: "{}" })),
    /Request does not match/,
  );
});

test("losing the paid response leaves one pending payment", async t => {
  const signer = mockSigner();
  const sign = t.mock.method(signer, "signTypedData");
  let paidRequests = 0;
  const payment = createApprovedFetch(quote, signer, async input => {
    assert.ok(input instanceof Request);
    if (!input.headers.has("PAYMENT-SIGNATURE")) return challenge();
    paidRequests++;
    throw new Error("Response lost");
  });
  await assert.rejects(payment.send(request()), /Response lost/);
  assert.equal(payment.status(), "pending");
  await assert.rejects(payment.send(request()), /Approval already used/);
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(paidRequests, 1);
});

test("concurrent requests can use an approval only once", async t => {
  const signer = mockSigner();
  const sign = t.mock.method(signer, "signTypedData");
  const payment = createApprovedFetch(quote, signer, async input => {
    assert.ok(input instanceof Request);
    if (!input.headers.has("PAYMENT-SIGNATURE")) return challenge();
    const settlement = { success: true, network, transaction: "0xabcd" };
    return new Response(null, {
      headers: { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settlement)).toString("base64") },
    });
  });
  const results = await Promise.allSettled([payment.send(request()), payment.send(request())]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(payment.status(), "reported");
});

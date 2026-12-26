import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { getDefaultAsset } from "@x402/evm";
import { base, baseSepolia } from "viem/chains";
import { createApprovedFetch } from "./hooks";

const network: `eip155:${number}` = `eip155:${baseSepolia.id}`;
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

const accept = ({ network, asset, amount, payTo } = quote, extra = {}) => ({
  scheme: "exact",
  network,
  asset,
  amount,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { name, version, ...extra },
});

const respond = (accepts: ReturnType<typeof accept>[], resource = url, extensions = {}) => {
  const required = { x402Version: 2, resource: { url: resource }, accepts, extensions };
  return new Response(null, {
    status: 402,
    headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(required)).toString("base64") },
  });
};

const challenge = (terms = quote, resource = url, extra = {}, extensions = {}) =>
  respond([accept(terms, extra)], resource, extensions);

const settle = (approved = quote) => {
  const settlement = { success: true, network: approved.network, transaction: "0xabcd" };
  return new Response(null, {
    headers: { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settlement)).toString("base64") },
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

test("an approved amount above the default spend cap is paid", async t => {
  const signer = mockSigner();
  const sign = t.mock.method(signer, "signTypedData");
  const large = { ...quote, amount: "2000000" };
  const payment = createApprovedFetch(large, signer, async input => {
    assert.ok(input instanceof Request);
    return input.headers.has("PAYMENT-SIGNATURE") ? settle(large) : challenge(large);
  });
  await payment.send(request());
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(payment.status(), "reported");
});

test("the approved option is paid wherever the server lists it", async t => {
  const signer = mockSigner();
  const sign = t.mock.method(signer, "signTypedData");
  const mainnet: `eip155:${number}` = `eip155:${base.id}`;
  const others = [
    accept({ ...quote, network: mainnet, asset: getDefaultAsset(mainnet, "USDC").asset }),
    accept({ ...quote, amount: "10001" }),
    accept(quote, { assetTransferMethod: "permit2" }),
  ];
  const payment = createApprovedFetch(quote, signer, async input => {
    assert.ok(input instanceof Request);
    const paid = input.headers.get("PAYMENT-SIGNATURE");
    if (!paid) return respond([...others, accept()]);
    const { accepted } = JSON.parse(Buffer.from(paid, "base64").toString());
    assert.deepEqual(accepted, accept());
    return settle();
  });
  await payment.send(request());
  assert.equal(payment.status(), "reported");

  const unmatched = createApprovedFetch(quote, signer, async () => respond(others));
  await assert.rejects(unmatched.send(request()), /does not match the approved quote/);
  assert.equal(sign.mock.callCount(), 1);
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
    return input.headers.has("PAYMENT-SIGNATURE") ? settle() : challenge();
  });
  const results = await Promise.allSettled([payment.send(request()), payment.send(request())]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(payment.status(), "reported");
});

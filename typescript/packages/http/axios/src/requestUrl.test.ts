import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import axios, { CanceledError } from "axios";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { wrapAxiosWithPayment, x402Client, x402HTTPClient } from "./index";

describe("payment-required request URL", () => {
  let origin: string;
  const server = createServer((req, res) => {
    if (req.headers["x-test-access"]) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: req.url }));
      return;
    }
    const challenge = {
      x402Version: 2,
      resource: { url: `${origin}${req.url}` },
      accepts: [],
    };
    res.writeHead(402, {
      "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64"),
    });
    res.end();
  });

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  });

  it.each([
    ["fetch", "/v1", "/quote", "/v1/quote?city=Seoul"],
    ["fetch", "/v1", "quote", "/v1/quote?city=Seoul"],
    ["fetch", "/v1/", "/quote", "/v1/quote?city=Seoul"],
    ["fetch", "", "/quote", "/quote?city=Seoul"],
    ["http", "/v1", "/quote", "/v1/quote?city=Seoul"],
  ])("matches %s request with base %s and path %s", async (transport, basePath, path, expected) => {
    let hookUrl: string | undefined;
    const client = new x402HTTPClient(new x402Client()).onPaymentRequired(async context => {
      hookUrl = context.requestUrl;
      return { headers: { "X-Test-Access": "yes" } };
    });
    const api = wrapAxiosWithPayment(
      axios.create({
        baseURL: basePath ? `${origin}${basePath}` : undefined,
        adapter: transport,
        proxy: false,
      }),
      client,
    );
    const response = await api.get(basePath ? path : `${origin}${path}`, {
      params: { city: "Seoul" },
    });

    expect(response.data.path).toBe(expected);
    expect(hookUrl).toBe(`${origin}${response.data.path}`);
  });

  it("uses the instance's default params and custom serializer", async () => {
    let hookUrl: string | undefined;
    const client = new x402HTTPClient(new x402Client()).onPaymentRequired(async context => {
      hookUrl = context.requestUrl;
      return { headers: { "X-Test-Access": "yes" } };
    });
    const api = wrapAxiosWithPayment(
      axios.create({
        baseURL: `${origin}/v1`,
        adapter: "fetch",
        proxy: false,
        params: { tag: ["a", "b"] },
        paramsSerializer: { serialize: params => `tag=${params.tag.join(",")}` },
      }),
      client,
    );
    const response = await api.get("/quote");

    expect(response.data.path).toBe("/v1/quote?tag=a,b");
    expect(hookUrl).toBe(`${origin}${response.data.path}`);
  });
});

describe("paid retry Cookie serialization", () => {
  let origin: string;
  const seen: { cookie?: string; trace?: string }[] = [];
  const server = createServer((req, res) => {
    seen.push({
      cookie: req.headers.cookie,
      trace: req.headers["x-trace"] as string | undefined,
    });
    if (!req.headers["payment-signature"]) {
      const challenge = {
        x402Version: 2,
        resource: { url: `${origin}/paid` },
        accepts: [
          {
            scheme: "fixture",
            network: "fixture:1",
            amount: "1",
            asset: "fixture",
            payTo: "fixture",
            maxTimeoutSeconds: 60,
            extra: {},
          },
        ],
      };
      res.writeHead(402, {
        "content-type": "application/json",
        "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64"),
      });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  });

  /**
   * Builds a fixture client that accepts the loopback payment without a real scheme.
   *
   * @returns Client registered for the fixture network
   */
  function client() {
    return new x402Client().setSpendControls(false).register("fixture:1", {
      scheme: "fixture",
      createPaymentPayload: async () => ({ x402Version: 2, payload: { fixture: true } }),
    });
  }

  it("joins a Cookie array with semicolons on the paid retry", async () => {
    const api = wrapAxiosWithPayment(axios.create({ baseURL: origin, proxy: false }), client());
    const response = await api.get("/paid", {
      headers: { Cookie: ["session=demo", "locale=zh"] },
    });

    expect(response.status).toBe(200);
    expect(seen.map(hit => hit.cookie)).toEqual([
      "session=demo; locale=zh",
      "session=demo; locale=zh",
    ]);
  });

  it("keeps a string Cookie and X-Trace on both HTTP requests", async () => {
    seen.length = 0;
    const api = wrapAxiosWithPayment(axios.create({ baseURL: origin, proxy: false }), client());
    const response = await api.get("/paid", {
      headers: { Cookie: "session=string", "X-Trace": "keep-me" },
    });

    expect(response.status).toBe(200);
    expect(seen).toEqual([
      { cookie: "session=string", trace: "keep-me" },
      { cookie: "session=string", trace: "keep-me" },
    ]);
  });

  it("keeps Cookie: [] from restoring an instance default on the paid retry", async () => {
    seen.length = 0;
    const api = wrapAxiosWithPayment(
      axios.create({
        baseURL: origin,
        proxy: false,
        headers: { Cookie: "default=demo" },
      }),
      client(),
    );
    const response = await api.get("/paid", { headers: { Cookie: [] } });

    expect(response.status).toBe(200);
    expect(seen.map(hit => hit.cookie)).toEqual([undefined, undefined]);
  });
});

describe("paid retry request body", () => {
  let origin: string;
  const bodies: { paid: boolean; body: string; contentType?: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const paid = Boolean(req.headers["payment-signature"]);
      bodies.push({
        paid,
        body: Buffer.concat(chunks).toString(),
        contentType: req.headers["content-type"],
      });
      if (!paid) {
        const challenge = {
          x402Version: 2,
          resource: { url: `${origin}/upload` },
          accepts: [
            {
              scheme: "fixture",
              network: "fixture:1",
              amount: "1",
              asset: "fixture",
              payTo: "fixture",
              maxTimeoutSeconds: 60,
              extra: {},
            },
          ],
        };
        res.writeHead(402, {
          "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64"),
        });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  });

  it("sends a stream body again on the paid retry", async () => {
    const client = new x402Client().setSpendControls(false).register("fixture:1", {
      scheme: "fixture",
      createPaymentPayload: async () => ({ x402Version: 2, payload: { fixture: true } }),
    });
    const api = wrapAxiosWithPayment(axios.create({ baseURL: origin, proxy: false }), client);
    const response = await api.post(
      "/upload",
      Readable.from([Buffer.from("hello "), Buffer.from("world")]),
    );

    expect(response.status).toBe(200);
    expect(bodies.map(({ paid, body }) => ({ paid, body }))).toEqual([
      { paid: false, body: "hello world" },
      { paid: true, body: "hello world" },
    ]);
  });

  it("keeps a form-data body's multipart headers when the caller sets none", async () => {
    bodies.length = 0;
    const boundary = "x402-test-boundary";
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}--\r\n`;
    // Same shape Axios detects for the npm form-data package: a stream with append,
    // toString "[object FormData]" and getHeaders.
    const form = Object.assign(Readable.from([Buffer.from(multipart)]), {
      append: () => undefined,
      toString: () => "[object FormData]",
      getHeaders: () => ({ "content-type": `multipart/form-data; boundary=${boundary}` }),
    });
    const client = new x402Client().setSpendControls(false).register("fixture:1", {
      scheme: "fixture",
      createPaymentPayload: async () => ({ x402Version: 2, payload: { fixture: true } }),
    });
    const api = wrapAxiosWithPayment(axios.create({ baseURL: origin, proxy: false }), client);
    const response = await api.post("/upload", form);

    const contentType = `multipart/form-data; boundary=${boundary}`;
    expect(response.status).toBe(200);
    expect(bodies).toEqual([
      { paid: false, body: multipart, contentType },
      { paid: true, body: multipart, contentType },
    ]);
  });
});

describe("stream request body buffering limits", () => {
  let origin: string;
  let lastHeaders: Record<string, string | string[] | undefined> = {};
  const server = createServer((req, res) => {
    lastHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, length: Buffer.concat(chunks).length }));
    });
  });

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  });

  /**
   * Builds a client with no schemes; these cases reject while buffering, before any payment.
   *
   * @returns A bare x402 client
   */
  function noPaymentClient() {
    return new x402Client();
  }

  it("rejects an oversized stream body incrementally instead of buffering all of it", async () => {
    let emitted = 0;
    const body = new Readable({
      read() {
        emitted += 1;
        this.push(Buffer.alloc(4, 0x61));
      },
    });
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false, maxBodyLength: 5 }),
      noPaymentClient(),
    );

    await expect(api.post("/upload", body)).rejects.toMatchObject({ code: "ERR_BAD_REQUEST" });
    expect(emitted).toBeLessThanOrEqual(3);
  });

  it("rejects a stream destroyed without an error instead of hanging", async () => {
    const body = new Readable({
      read() {
        this.destroy();
      },
    });
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false }),
      noPaymentClient(),
    );

    await expect(api.post("/upload", body)).rejects.toBeInstanceOf(CanceledError);
  });

  it("aborts buffering when the request signal fires", async () => {
    const controller = new AbortController();
    const body = new Readable({ read() {} });
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false }),
      noPaymentClient(),
    );
    const pending = api.post("/upload", body, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toBeInstanceOf(CanceledError);
  });

  it("honors formDataHeaderPolicy content-only when copying form headers", async () => {
    lastHeaders = {};
    const boundary = "x402-policy-boundary";
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="n"\r\n\r\nv\r\n--${boundary}--\r\n`;
    const form = Object.assign(Readable.from([Buffer.from(multipart)]), {
      append: () => undefined,
      toString: () => "[object FormData]",
      getHeaders: () => ({
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "x-form-extra": "should-not-be-copied",
      }),
    });
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false, formDataHeaderPolicy: "content-only" }),
      noPaymentClient(),
    );

    const response = await api.post("/upload", form);

    expect(response.status).toBe(200);
    expect(lastHeaders["content-type"]).toBe(`multipart/form-data; boundary=${boundary}`);
    expect(lastHeaders["x-form-extra"]).toBeUndefined();
  });

  it("rejects immediately when the request signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const body = new Readable({ read() {} });
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false }),
      noPaymentClient(),
    );

    await expect(api.post("/upload", body, { signal: controller.signal })).rejects.toBeInstanceOf(
      CanceledError,
    );
  });

  it("aborts buffering when the cancel token fires", async () => {
    const source = axios.CancelToken.source();
    const body = new Readable({ read() {} });
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false }),
      noPaymentClient(),
    );
    const pending = api.post("/upload", body, { cancelToken: source.token });
    setTimeout(() => source.cancel("stop"), 10);

    await expect(pending).rejects.toBeInstanceOf(CanceledError);
  });

  it("rejects a stream-like body that has pipe but no event interface", async () => {
    const body = { pipe: () => undefined };
    const api = wrapAxiosWithPayment(
      axios.create({ baseURL: origin, proxy: false }),
      noPaymentClient(),
    );

    await expect(api.post("/upload", body)).rejects.toMatchObject({ code: "ERR_NOT_SUPPORT" });
  });
});

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as rootBarrel from "../../src/index";
import * as clearingRoot from "../../src/clearing";
import * as clearingClient from "../../src/clearing/client";
import * as clearingServer from "../../src/clearing/server";

describe("@x402/base barrels", () => {
  it("exports clearing symbols without re-exporting @x402/evm", () => {
    expect("ExactEvmScheme" in rootBarrel).toBe(false);
    expect("toClientEvmSigner" in rootBarrel).toBe(false);
    expect(rootBarrel.ClearingEvmScheme).toBe(clearingRoot.ClearingEvmScheme);
    expect(rootBarrel.ClearingEvmServerScheme).toBe(clearingServer.ClearingEvmScheme);
    expect(rootBarrel.PaymentInFlightError).toBe(clearingClient.PaymentInFlightError);
    expect(rootBarrel.ClearingOperatorError).toBe(clearingClient.ClearingOperatorError);
    expect(rootBarrel.fetchClearingDeployment).toBe(clearingClient.fetchClearingDeployment);
    expect(rootBarrel.fetchClearingDeployment).toBe(clearingServer.fetchClearingDeployment);
    expect(rootBarrel.CLEARING_SCHEME).toBe("clearing");
    expect(rootBarrel.CLEARING_CANONICAL_OPERATOR_URLS["eip155:84532"]).toBe(
      "https://sepolia.micropayments.base.org",
    );
  });

  it("exports clearing client and server barrels", () => {
    expect(clearingClient.ClearingEvmScheme).toBeDefined();
    expect(clearingClient.fetchClearingDeployment).toBeDefined();
    expect(clearingClient.PaymentInFlightError).toBeDefined();
    expect(clearingClient.ClearingOperatorError).toBeDefined();
    expect(clearingClient.CLEARING_SCHEME).toBe("clearing");
    expect(clearingClient.CLEARING_CANONICAL_OPERATOR_URLS).toBe(
      rootBarrel.CLEARING_CANONICAL_OPERATOR_URLS,
    );
    expect(clearingServer.ClearingEvmScheme).toBeDefined();
    expect(clearingServer.fetchClearingDeployment).toBeDefined();
    expect(clearingServer.ClearingOperatorError).toBeDefined();
    expect(clearingServer.CLEARING_SCHEME).toBe("clearing");
    expect(clearingServer.CLEARING_CANONICAL_OPERATOR_URLS).toBe(
      rootBarrel.CLEARING_CANONICAL_OPERATOR_URLS,
    );
  });

  it("shares error classes across built CommonJS entry points", () => {
    const pkgRoot = resolve(import.meta.dirname, "../..");
    const cjsRootPath = resolve(pkgRoot, "dist/cjs/index.js");
    const cjsClientPath = resolve(pkgRoot, "dist/cjs/clearing/client/index.js");
    const cjsServerPath = resolve(pkgRoot, "dist/cjs/clearing/server/index.js");
    expect(existsSync(cjsRootPath)).toBe(true);
    expect(existsSync(cjsClientPath)).toBe(true);
    expect(existsSync(cjsServerPath)).toBe(true);

    const req = createRequire(import.meta.url);
    const cjsRoot = req(cjsRootPath) as typeof rootBarrel;
    const cjsClient = req(cjsClientPath) as typeof clearingClient;
    const cjsServer = req(cjsServerPath) as typeof clearingServer;

    expect(new cjsClient.PaymentInFlightError()).toBeInstanceOf(cjsRoot.PaymentInFlightError);
    expect(new cjsClient.ClearingOperatorError("busy", "retry")).toBeInstanceOf(
      cjsRoot.ClearingOperatorError,
    );
    expect(new cjsServer.ClearingOperatorError("busy", "retry")).toBeInstanceOf(
      cjsRoot.ClearingOperatorError,
    );
    expect(cjsClient.PaymentInFlightError).toBe(cjsRoot.PaymentInFlightError);
    expect(cjsClient.ClearingOperatorError).toBe(cjsRoot.ClearingOperatorError);
    expect(cjsServer.fetchClearingDeployment).toBe(cjsRoot.fetchClearingDeployment);
  });
});

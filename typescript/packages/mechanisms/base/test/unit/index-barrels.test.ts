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
    expect(rootBarrel.CLEARING_CANONICAL_DEPLOYMENTS["eip155:84532"]).toMatchObject({
      network: "eip155:84532",
      operatorUrl: "https://sepolia.micropayments.base.org",
      epochSeconds: 60,
    });
    expect(rootBarrel.getClearingAccount).toBe(clearingClient.getClearingAccount);
    expect(rootBarrel.depositClearing).toBe(clearingClient.depositClearing);
    expect(rootBarrel.withdrawClearing).toBe(clearingClient.withdrawClearing);
    expect(rootBarrel.buildWithdrawalTypedData).toBe(clearingClient.buildWithdrawalTypedData);
    expect(rootBarrel.parseClearingLedgerAmount).toBe(clearingClient.parseClearingLedgerAmount);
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
    expect(clearingClient.CLEARING_CANONICAL_DEPLOYMENTS).toBe(
      rootBarrel.CLEARING_CANONICAL_DEPLOYMENTS,
    );
    expect(clearingClient.getClearingAccount).toBeDefined();
    expect(clearingClient.depositClearing).toBeDefined();
    expect(clearingClient.withdrawClearing).toBeDefined();
    expect(clearingServer.ClearingEvmScheme).toBeDefined();
    expect(clearingServer.fetchClearingDeployment).toBeDefined();
    expect(clearingServer.ClearingOperatorError).toBeDefined();
    expect(clearingServer.CLEARING_SCHEME).toBe("clearing");
    expect(clearingServer.CLEARING_CANONICAL_OPERATOR_URLS).toBe(
      rootBarrel.CLEARING_CANONICAL_OPERATOR_URLS,
    );
    expect(clearingServer.CLEARING_CANONICAL_DEPLOYMENTS).toBe(
      rootBarrel.CLEARING_CANONICAL_DEPLOYMENTS,
    );
  });

  it("loads built CommonJS entry points", () => {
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

    const inFlight = new cjsClient.PaymentInFlightError(1500);
    expect(inFlight).toBeInstanceOf(Error);
    expect(inFlight.name).toBe("PaymentInFlightError");
    expect(inFlight.message).toBe("clearing client: a payment is in flight");
    expect(inFlight.retryAfterMs).toBe(1500);

    const clientOperator = new cjsClient.ClearingOperatorError("busy", "retry");
    expect(clientOperator).toBeInstanceOf(Error);
    expect(clientOperator.name).toBe("ClearingOperatorError");
    expect(clientOperator.code).toBe("busy");
    expect(clientOperator.message).toBe("retry");

    const serverOperator = new cjsServer.ClearingOperatorError("busy", "retry");
    expect(serverOperator).toBeInstanceOf(Error);
    expect(serverOperator.code).toBe("busy");

    const rootInFlight = new cjsRoot.PaymentInFlightError();
    expect(rootInFlight).toBeInstanceOf(Error);
    expect(rootInFlight.name).toBe("PaymentInFlightError");
    expect(rootInFlight.retryAfterMs).toBe(0);
    expect(cjsRoot.CLEARING_SCHEME).toBe("clearing");
    expect(cjsClient.CLEARING_SCHEME).toBe("clearing");
    expect(cjsServer.CLEARING_SCHEME).toBe("clearing");
    expect(cjsRoot.fetchClearingDeployment).toEqual(expect.any(Function));
    expect(cjsClient.fetchClearingDeployment).toEqual(expect.any(Function));
    expect(cjsServer.fetchClearingDeployment).toEqual(expect.any(Function));
    expect(cjsRoot.CLEARING_CANONICAL_DEPLOYMENTS["eip155:84532"]?.network).toBe("eip155:84532");
    expect(cjsClient.CLEARING_CANONICAL_DEPLOYMENTS["eip155:84532"]?.network).toBe("eip155:84532");
    expect(cjsServer.CLEARING_CANONICAL_DEPLOYMENTS["eip155:84532"]?.network).toBe("eip155:84532");
    expect(cjsClient.depositClearing).toEqual(expect.any(Function));
    expect(cjsClient.withdrawClearing).toEqual(expect.any(Function));
    expect(cjsClient.getClearingAccount).toEqual(expect.any(Function));
  });
});

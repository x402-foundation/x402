import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  x402ResourceServer,
  AfterSettleAbortError,
  isAfterSettleAborted,
  resolvePercentAmount,
  resolveSettlementOverrideAmount,
  type SettlePhase,
} from "../../../src/server/x402ResourceServer";
import {
  MockFacilitatorClient,
  MockSchemeNetworkServer,
  buildPaymentPayload,
  buildPaymentRequirements,
  buildPaymentRequired,
  buildSupportedResponse,
  buildVerifyResponse,
  buildSettleResponse,
} from "../../mocks";
import { Network } from "../../../src/types";
import { FacilitatorCapabilityError, type SettleResponse } from "../../../src/types/facilitator";
import { HTTPFacilitatorClient } from "../../../src/http/httpFacilitatorClient";

describe("x402ResourceServer", () => {
  describe("Construction", () => {
    it("should create default HTTP facilitator client if none provided", () => {
      const server = new x402ResourceServer();

      expect(server).toBeDefined();
    });

    it("should use provided facilitator client", () => {
      const mockClient = new MockFacilitatorClient(buildSupportedResponse());
      const server = new x402ResourceServer(mockClient);

      expect(server).toBeDefined();
    });

    it("should normalize single client to array", async () => {
      const mockClient = new MockFacilitatorClient(buildSupportedResponse());
      const server = new x402ResourceServer(mockClient);

      await server.initialize();

      expect(mockClient.getSupportedCalls).toBe(1);
    });

    it("should use array of facilitator clients", async () => {
      const mockClient1 = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "scheme1", network: "network1" as Network }],
        }),
      );
      const mockClient2 = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "scheme2", network: "network2" as Network }],
        }),
      );

      const server = new x402ResourceServer([mockClient1, mockClient2]);
      await server.initialize();

      expect(mockClient1.getSupportedCalls).toBe(1);
      expect(mockClient2.getSupportedCalls).toBe(1);
    });

    it("should create default client if empty array provided", async () => {
      const getSupportedSpy = vi
        .spyOn(HTTPFacilitatorClient.prototype, "getSupported")
        .mockResolvedValue(buildSupportedResponse());

      const server = new x402ResourceServer([]);
      await expect(server.initialize()).resolves.not.toThrow();
      expect(getSupportedSpy).toHaveBeenCalled();

      getSupportedSpy.mockRestore();
    });
  });

  describe("register", () => {
    it("should register scheme for network", () => {
      const server = new x402ResourceServer();
      const mockScheme = new MockSchemeNetworkServer("test-scheme");

      const result = server.register("test:network" as Network, mockScheme);

      expect(result).toBe(server); // Chaining
    });

    it("should support multiple schemes per network", () => {
      const server = new x402ResourceServer();
      const scheme1 = new MockSchemeNetworkServer("scheme1");
      const scheme2 = new MockSchemeNetworkServer("scheme2");

      const result = server
        .register("test:network" as Network, scheme1)
        .register("test:network" as Network, scheme2);

      expect(result).toBe(server);
    });

    it("should not override existing scheme registration", () => {
      const server = new x402ResourceServer();
      const firstScheme = new MockSchemeNetworkServer("test-scheme");
      const secondScheme = new MockSchemeNetworkServer("test-scheme");

      server
        .register("test:network" as Network, firstScheme)
        .register("test:network" as Network, secondScheme);

      // This is verified implicitly - both registrations succeed without error
      expect(server).toBeDefined();
    });

    it("runs scheme hooks only for the matched network pattern and scheme", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = new x402ResourceServer(mockClient);
      const order: string[] = [];

      server.onBeforeVerify(async () => {
        order.push("manual");
      });
      server.register(
        "eip155:*" as Network,
        new MockSchemeNetworkServer("batch", undefined, {
          onBeforeVerify: async () => {
            order.push("scheme");
          },
        }),
      );
      server.register(
        "eip155:*" as Network,
        new MockSchemeNetworkServer("other", undefined, {
          onBeforeVerify: async () => {
            order.push("other-scheme");
          },
        }),
      );
      server.register(
        "solana:*" as Network,
        new MockSchemeNetworkServer("batch", undefined, {
          onBeforeVerify: async () => {
            order.push("other-network");
          },
        }),
      );
      server.registerExtension({
        key: "ext",
        hooks: {
          onBeforeVerify: async () => {
            order.push("extension");
          },
        },
      });

      await server.verifyPayment(
        buildPaymentPayload(),
        buildPaymentRequirements({ scheme: "batch", network: "eip155:8453" as Network }),
        { ext: {} },
      );

      expect(order).toEqual(["manual", "scheme", "extension"]);
    });

    it("overwrites scheme hook adapters when a scheme is re-registered", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = new x402ResourceServer(mockClient);
      let calls = 0;

      server.register(
        "test:network" as Network,
        new MockSchemeNetworkServer("test-scheme", undefined, {
          onBeforeVerify: async () => {
            calls++;
          },
        }),
      );
      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(calls).toBe(1);

      server.register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"));
      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(calls).toBe(1);
    });
  });

  describe("initialize", () => {
    it("should fetch supported kinds from all facilitators", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);

      await server.initialize();

      expect(mockClient.getSupportedCalls).toBe(1);
    });

    it("should build version/network/scheme mappings", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("exact");
      server.register("eip155:8453" as Network, mockScheme);

      await server.initialize();

      // Should be able to get supported kind
      const supportedKind = server.getSupportedKind(2, "eip155:8453" as Network, "exact");
      expect(supportedKind).toBeDefined();
      expect(supportedKind?.scheme).toBe("exact");
    });

    it("should give precedence to earlier facilitators", async () => {
      const mockClient1 = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [
            {
              x402Version: 2,
              scheme: "exact",
              network: "eip155:8453" as Network,
              extra: { facilitator: "first" },
            },
          ],
        }),
      );

      const mockClient2 = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [
            {
              x402Version: 2,
              scheme: "exact",
              network: "eip155:8453" as Network,
              extra: { facilitator: "second" },
            },
          ],
        }),
      );

      const server = new x402ResourceServer([mockClient1, mockClient2]);

      await server.initialize();

      const supportedKind = server.getSupportedKind(2, "eip155:8453" as Network, "exact");
      expect(supportedKind?.extra?.facilitator).toBe("first");
    });

    it("should continue if one facilitator fails", async () => {
      const failingClient = new MockFacilitatorClient(buildSupportedResponse());
      failingClient.setVerifyResponse(new Error("Network error"));

      const workingClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );

      // Mock getSupported to throw for first client
      failingClient.getSupported = async () => {
        throw new Error("Network error");
      };

      const server = new x402ResourceServer([failingClient, workingClient]);

      // Should not throw - continues with working client
      await server.initialize();

      expect(workingClient.getSupportedCalls).toBe(1);
    });

    it("should throw if all facilitators fail", async () => {
      const failingClient1 = new MockFacilitatorClient(buildSupportedResponse());
      failingClient1.getSupported = async () => {
        throw new Error("Network error");
      };

      const failingClient2 = new MockFacilitatorClient(buildSupportedResponse());
      failingClient2.getSupported = async () => {
        throw new Error("Rate limited");
      };

      const server = new x402ResourceServer([failingClient1, failingClient2]);

      await expect(server.initialize()).rejects.toThrow(
        "Failed to initialize: no supported payment kinds loaded from any facilitator",
      );
    });

    it("should clear existing mappings on re-initialization", async () => {
      const mockClient1 = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [
            {
              x402Version: 2,
              scheme: "exact",
              network: "eip155:8453" as Network,
              extra: { version: 1 },
            },
          ],
        }),
      );

      const server = new x402ResourceServer(mockClient1);

      await server.initialize();

      // Re-initialize - this tests the clear logic
      await server.initialize();

      // Mappings should be re-built
      expect(mockClient1.getSupportedCalls).toBe(2);
    });
  });

  describe("initialize - validateFacilitatorSupport", () => {
    class ValidatingScheme extends MockSchemeNetworkServer {
      public validateCalls = 0;
      private problem: string | undefined;

      constructor(scheme: string, problem: string | undefined) {
        super(scheme);
        this.problem = problem;
      }

      validateFacilitatorSupport(): string | void {
        this.validateCalls++;
        return this.problem;
      }
    }

    /**
     * Builds a facilitator advertising the `exact` scheme on Base.
     *
     * @returns Mock facilitator client supporting `exact` on `eip155:8453`.
     */
    function buildExactFacilitator(): MockFacilitatorClient {
      return new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );
    }

    it("rejects when a registered scheme reports a capability problem", async () => {
      const server = new x402ResourceServer(buildExactFacilitator());
      server.register("eip155:8453" as Network, new ValidatingScheme("exact", "needs a signer"));

      await expect(server.initialize()).rejects.toThrow(/exact on eip155:8453: needs a signer/);
      await expect(server.initialize()).rejects.toBeInstanceOf(FacilitatorCapabilityError);
    });

    it("resolves when the hook returns void", async () => {
      const server = new x402ResourceServer(buildExactFacilitator());
      const scheme = new ValidatingScheme("exact", undefined);
      server.register("eip155:8453" as Network, scheme);

      await expect(server.initialize()).resolves.not.toThrow();
      expect(scheme.validateCalls).toBe(1);
    });

    it("skips the hook when the facilitator does not support the scheme/network", async () => {
      const server = new x402ResourceServer(buildExactFacilitator());
      const scheme = new ValidatingScheme("unsupported", "should not be reported");
      server.register("eip155:8453" as Network, scheme);

      await expect(server.initialize()).resolves.not.toThrow();
      expect(scheme.validateCalls).toBe(0);
    });
  });

  describe("buildPaymentRequirements", () => {
    it("should build requirements from ResourceConfig", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "test-scheme", network: "test:network" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("test-scheme", {
        amount: "1000000",
        asset: "USDC",
        extra: {},
      });

      server.register("test:network" as Network, mockScheme);
      await server.initialize();

      const requirements = await server.buildPaymentRequirements({
        scheme: "test-scheme",
        payTo: "recipient_address",
        price: "$1.00",
        network: "test:network" as Network,
      });

      expect(requirements).toHaveLength(1);
      expect(requirements[0].scheme).toBe("test-scheme");
      expect(requirements[0].payTo).toBe("recipient_address");
      expect(requirements[0].amount).toBe("1000000");
      expect(requirements[0].asset).toBe("USDC");
    });

    it("should call scheme's parsePrice method", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "test-scheme", network: "test:network" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("test-scheme");

      server.register("test:network" as Network, mockScheme);
      await server.initialize();

      await server.buildPaymentRequirements({
        scheme: "test-scheme",
        payTo: "recipient",
        price: "$5.00",
        network: "test:network" as Network,
      });

      expect(mockScheme.parsePriceCalls.length).toBe(1);
      expect(mockScheme.parsePriceCalls[0].price).toBe("$5.00");
      expect(mockScheme.parsePriceCalls[0].network).toBe("test:network");
    });

    it("should call enhancePaymentRequirements", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "test-scheme", network: "test:network" as Network }],
          extensions: ["test-extension"],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("test-scheme");

      server.register("test:network" as Network, mockScheme);
      await server.initialize();

      await server.buildPaymentRequirements({
        scheme: "test-scheme",
        payTo: "recipient",
        price: 1.0,
        network: "test:network" as Network,
      });

      expect(mockScheme.enhanceCalls.length).toBe(1);
      expect(mockScheme.enhanceCalls[0].supportedKind).toEqual({
        x402Version: 2,
        scheme: "test-scheme",
        network: "test:network",
      });
    });

    it("should use default maxTimeoutSeconds of 300", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "test-scheme", network: "test:network" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("test-scheme");

      server.register("test:network" as Network, mockScheme);
      await server.initialize();

      const requirements = await server.buildPaymentRequirements({
        scheme: "test-scheme",
        payTo: "recipient",
        price: 1.0,
        network: "test:network" as Network,
      });

      expect(requirements[0].maxTimeoutSeconds).toBe(300);
    });

    it("should respect custom maxTimeoutSeconds", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "test-scheme", network: "test:network" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("test-scheme");

      server.register("test:network" as Network, mockScheme);
      await server.initialize();

      const requirements = await server.buildPaymentRequirements({
        scheme: "test-scheme",
        payTo: "recipient",
        price: 1.0,
        network: "test:network" as Network,
        maxTimeoutSeconds: 600,
      });

      expect(requirements[0].maxTimeoutSeconds).toBe(600);
    });

    it("should throw if no scheme registered for network", async () => {
      const server = new x402ResourceServer();

      await expect(
        async () =>
          await server.buildPaymentRequirements({
            scheme: "test-scheme",
            payTo: "recipient",
            price: 1.0,
            network: "test:network" as Network,
          }),
      ).rejects.toThrow("No server implementation registered for test-scheme on test:network");
    });

    it("should throw if facilitator doesn't support scheme/network", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "other-scheme", network: "test:network" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("test-scheme");

      server.register("test:network" as Network, mockScheme);
      await server.initialize();

      await expect(
        async () =>
          await server.buildPaymentRequirements({
            scheme: "test-scheme",
            payTo: "recipient",
            price: 1.0,
            network: "test:network" as Network,
          }),
      ).rejects.toThrow("Facilitator does not support test-scheme on test:network");
    });
  });

  describe("Lifecycle hooks", () => {
    let server: x402ResourceServer;
    let mockClient: MockFacilitatorClient;

    beforeEach(() => {
      mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      server = new x402ResourceServer(mockClient);
      server.register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"));
    });

    describe("onBeforeVerify", () => {
      it("should execute hook before verification", async () => {
        let hookExecuted = false;

        server.onBeforeVerify(async context => {
          hookExecuted = true;
          expect(context.paymentPayload).toBeDefined();
          expect(context.requirements).toBeDefined();
          expect(context.declaredExtensions).toEqual({});
        });

        const payload = buildPaymentPayload();
        const requirements = buildPaymentRequirements();

        await server.verifyPayment(payload, requirements);

        expect(hookExecuted).toBe(true);
      });

      it("should abort verification if hook returns abort", async () => {
        server.onBeforeVerify(async () => {
          return { abort: true, reason: "Rate limited" };
        });

        const payload = buildPaymentPayload();
        const requirements = buildPaymentRequirements();

        const result = await server.verifyPayment(payload, requirements);

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe("Rate limited");
        expect(mockClient.verifyCalls.length).toBe(0); // Facilitator not called
      });

      it("should abort verification with the hook reason", async () => {
        server.onBeforeVerify(async () => {
          return {
            abort: true,
            reason: "stale_state",
          };
        });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result).toMatchObject({
          isValid: false,
          invalidReason: "stale_state",
        });
      });

      it("should skip facilitator verification when a beforeVerify hook returns a result", async () => {
        server.onBeforeVerify(async () => {
          return {
            skip: true,
            result: buildVerifyResponse({
              isValid: true,
              payer: "0xlocal",
              extra: { source: "local" },
            }),
          };
        });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(mockClient.verifyCalls.length).toBe(0);
        expect(result).toMatchObject({
          isValid: true,
          payer: "0xlocal",
          extra: { source: "local" },
        });
      });

      it("should run afterVerify hooks when beforeVerify skips facilitator verification", async () => {
        const executionOrder: string[] = [];

        server
          .onBeforeVerify(async () => {
            executionOrder.push("before");
            return {
              skip: true,
              result: buildVerifyResponse({ isValid: true, payer: "0xlocal" }),
            };
          })
          .onAfterVerify(async context => {
            executionOrder.push("after");
            expect(context.result.payer).toBe("0xlocal");
          });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(mockClient.verifyCalls.length).toBe(0);
        expect(executionOrder).toEqual(["before", "after"]);
      });

      it("should execute multiple hooks in order", async () => {
        const executionOrder: number[] = [];

        server
          .onBeforeVerify(async () => {
            executionOrder.push(1);
          })
          .onBeforeVerify(async () => {
            executionOrder.push(2);
          })
          .onBeforeVerify(async () => {
            executionOrder.push(3);
          });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(executionOrder).toEqual([1, 2, 3]);
      });

      it("should stop on first abort", async () => {
        const executionOrder: number[] = [];

        server
          .onBeforeVerify(async () => {
            executionOrder.push(1);
          })
          .onBeforeVerify(async () => {
            executionOrder.push(2);
            return { abort: true, reason: "Aborted" };
          })
          .onBeforeVerify(async () => {
            executionOrder.push(3); // Should not execute
          });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(executionOrder).toEqual([1, 2]); // Third hook not executed
      });

      it("fails verification closed when a beforeVerify hook throws", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

        server.onBeforeVerify(async () => {
          throw new Error("Hook boom");
        });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe("before_verify_hook_error");
        expect(result.invalidMessage).toBe("before verify hook failed");
        expect(mockClient.verifyCalls.length).toBe(0);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /\[x402\] Resource server beforeVerify hook threw \(manual beforeVerify hook #0\): Hook boom/,
          ),
        );

        warnSpy.mockRestore();
      });

      it("runs beforeVerify but skips facilitator /verify for upfront flow", async () => {
        let beforeVerifyRan = false;
        let afterVerifyRan = false;

        server.register(
          "test:network" as Network,
          Object.assign(new MockSchemeNetworkServer("test-scheme"), {
            paymentFlows: {
              default: { supported: ["upfront"], default: "upfront" },
            },
          }),
        );
        await server.initialize();

        server
          .onBeforeVerify(async () => {
            beforeVerifyRan = true;
          })
          .onAfterVerify(async () => {
            afterVerifyRan = true;
          });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(beforeVerifyRan).toBe(true);
        expect(afterVerifyRan).toBe(false);
        expect(mockClient.verifyCalls.length).toBe(0);
        expect(result).toEqual({ isValid: true });
      });

      it("aborts without facilitator /verify for upfront flow", async () => {
        server.register(
          "test:network" as Network,
          Object.assign(new MockSchemeNetworkServer("test-scheme"), {
            paymentFlows: {
              default: { supported: ["upfront"], default: "upfront" },
            },
          }),
        );
        await server.initialize();

        server.onBeforeVerify(async () => {
          return { abort: true, reason: "gated" };
        });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result).toMatchObject({ isValid: false, invalidReason: "gated" });
        expect(mockClient.verifyCalls.length).toBe(0);
      });

      it("runs afterVerify on beforeVerify skip for upfront flow", async () => {
        const executionOrder: string[] = [];

        server.register(
          "test:network" as Network,
          Object.assign(new MockSchemeNetworkServer("test-scheme"), {
            paymentFlows: {
              default: { supported: ["upfront"], default: "upfront" },
            },
          }),
        );
        await server.initialize();

        server
          .onBeforeVerify(async () => {
            executionOrder.push("before");
            return {
              skip: true,
              result: buildVerifyResponse({ isValid: true, payer: "0xlocal" }),
            };
          })
          .onAfterVerify(async () => {
            executionOrder.push("after");
          });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(mockClient.verifyCalls.length).toBe(0);
        expect(executionOrder).toEqual(["before", "after"]);
        expect(result).toMatchObject({ isValid: true, payer: "0xlocal" });
      });

      describe("requireVerify", () => {
        beforeEach(async () => {
          server.register(
            "test:network" as Network,
            Object.assign(new MockSchemeNetworkServer("test-scheme"), {
              paymentFlows: {
                default: { supported: ["upfront"], default: "upfront" },
              },
            }),
          );
          await server.initialize();
        });

        it("forces facilitator /verify and afterVerify for upfront flow", async () => {
          const executionOrder: string[] = [];
          mockClient.setVerifyResponse(buildVerifyResponse({ isValid: true, payer: "0xfacil" }));

          server
            .onBeforeVerify(async () => {
              executionOrder.push("require");
              return { requireVerify: true };
            })
            .onBeforeVerify(async () => {
              executionOrder.push("next");
            })
            .onAfterVerify(async context => {
              executionOrder.push("after");
              expect(context.result.payer).toBe("0xfacil");
            });

          const result = await server.verifyPayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(mockClient.verifyCalls.length).toBe(1);
          expect(executionOrder).toEqual(["require", "next", "after"]);
          expect(result).toMatchObject({ isValid: true, payer: "0xfacil" });
        });

        it("returns the facilitator rejection from the forced /verify", async () => {
          mockClient.setVerifyResponse(
            buildVerifyResponse({ isValid: false, invalidReason: "bad_signature" }),
          );
          server.onBeforeVerify(async () => ({ requireVerify: true }));

          const result = await server.verifyPayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(mockClient.verifyCalls.length).toBe(1);
          expect(result).toMatchObject({ isValid: false, invalidReason: "bad_signature" });
        });

        it("lets a later hook abort without calling facilitator /verify", async () => {
          server
            .onBeforeVerify(async () => ({ requireVerify: true }))
            .onBeforeVerify(async () => ({ abort: true, reason: "gated" }));

          const result = await server.verifyPayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result).toMatchObject({ isValid: false, invalidReason: "gated" });
          expect(mockClient.verifyCalls.length).toBe(0);
        });

        it("lets a later hook skip facilitator /verify with a local result", async () => {
          server
            .onBeforeVerify(async () => ({ requireVerify: true }))
            .onBeforeVerify(async () => ({
              skip: true,
              result: buildVerifyResponse({ isValid: true, payer: "0xlocal" }),
            }));

          const result = await server.verifyPayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result).toMatchObject({ isValid: true, payer: "0xlocal" });
          expect(mockClient.verifyCalls.length).toBe(0);
        });
      });
    });

    describe("onAfterVerify", () => {
      it("runs afterVerify when the facilitator returns isValid false", async () => {
        const onVerifyFailure = vi.fn();
        mockClient.setVerifyResponse(
          buildVerifyResponse({ isValid: false, invalidReason: "mismatch" }),
        );

        let sawInvalidResult = false;
        server.onAfterVerify(async context => {
          sawInvalidResult =
            context.result.isValid === false && context.result.invalidReason === "mismatch";
        });
        server.onVerifyFailure(onVerifyFailure);

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe("mismatch");
        expect(sawInvalidResult).toBe(true);
        expect(onVerifyFailure).not.toHaveBeenCalled();
      });

      it("should execute hook after successful verification", async () => {
        let hookExecuted = false;
        let hookResult: any;

        server.onAfterVerify(async context => {
          hookExecuted = true;
          hookResult = context.result;
        });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(hookExecuted).toBe(true);
        expect(hookResult).toBe(result);
      });

      it("should execute multiple afterVerify hooks in order", async () => {
        const executionOrder: number[] = [];

        server
          .onAfterVerify(async () => {
            executionOrder.push(1);
          })
          .onAfterVerify(async () => {
            executionOrder.push(2);
          })
          .onAfterVerify(async () => {
            executionOrder.push(3);
          });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(executionOrder).toEqual([1, 2, 3]);
      });

      it("should warn and run later afterVerify hooks when an earlier hook throws", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const executionOrder: number[] = [];

        server
          .onAfterVerify(async () => {
            executionOrder.push(1);
            throw new Error("after fail");
          })
          .onAfterVerify(async () => {
            executionOrder.push(2);
          });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(executionOrder).toEqual([1, 2]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /\[x402\] Resource server afterVerify hook threw \(manual afterVerify hook #0\): after fail/,
          ),
        );

        warnSpy.mockRestore();
      });

      it("should not execute afterVerify if verification aborted", async () => {
        let afterVerifyCalled = false;

        server.onBeforeVerify(async () => {
          return { abort: true, reason: "Aborted" };
        });

        server.onAfterVerify(async () => {
          afterVerifyCalled = true;
        });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(afterVerifyCalled).toBe(false);
      });

      it("returns a failed verify response and stops later hooks when an afterVerify hook aborts", async () => {
        const laterHook = vi.fn();
        const cancellationHook = vi.fn();

        server
          .onAfterVerify(async () => ({
            abort: true,
            reason: "reservation_lost",
            message: "channel busy",
          }))
          .onAfterVerify(laterHook)
          .onVerifiedPaymentCanceled(cancellationHook);

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe("reservation_lost");
        expect(result.invalidMessage).toBe("channel busy");
        expect(result.skipHandler).toBeUndefined();
        expect(laterHook).not.toHaveBeenCalled();
        expect(cancellationHook).toHaveBeenCalledTimes(1);
        expect(cancellationHook).toHaveBeenCalledWith(
          expect.objectContaining({
            reason: "after_verify_aborted",
            verifyResult: expect.objectContaining({ isValid: true }),
          }),
        );
      });

      it("keeps an afterVerify abort when cancellation cleanup throws", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        server
          .onAfterVerify(async () => ({
            abort: true,
            reason: "reservation_lost",
          }))
          .onVerifiedPaymentCanceled(async () => {
            throw new Error("cleanup failed");
          });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result).toMatchObject({
          isValid: false,
          invalidReason: "reservation_lost",
        });
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("onVerifiedPaymentCanceled"));

        warnSpy.mockRestore();
      });

      it("still attaches a skipHandler directive from an afterVerify hook", async () => {
        server.onAfterVerify(async () => ({
          skipHandler: true,
          response: { contentType: "application/json", body: { ok: true } },
        }));

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(true);
        expect(result.skipHandler).toEqual({
          contentType: "application/json",
          body: { ok: true },
        });
      });
    });

    describe("onVerifyFailure", () => {
      it("should execute when verification fails", async () => {
        let hookExecuted = false;
        let hookError: Error | undefined;

        mockClient.setVerifyResponse(new Error("Verification failed"));

        server.onVerifyFailure(async context => {
          hookExecuted = true;
          hookError = context.error;
        });

        await expect(
          async () => await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Verification failed");

        expect(hookExecuted).toBe(true);
        expect(hookError?.message).toBe("Verification failed");
      });

      it("should allow recovery from failure", async () => {
        mockClient.setVerifyResponse(new Error("Temporary failure"));

        server.onVerifyFailure(async _context => {
          // Recover with successful result
          return {
            recovered: true,
            result: { isValid: true, payer: "0xRecovered" },
          };
        });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(true);
        expect(result.payer).toBe("0xRecovered");
      });

      it("runs afterVerify hooks when onVerifyFailure recovers", async () => {
        const afterVerify = vi.fn();
        mockClient.setVerifyResponse(new Error("Temporary failure"));

        server
          .onVerifyFailure(async () => ({
            recovered: true,
            result: { isValid: true, payer: "0xRecovered" },
          }))
          .onAfterVerify(afterVerify);

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(true);
        expect(result.payer).toBe("0xRecovered");
        expect(afterVerify).toHaveBeenCalledTimes(1);
        expect(afterVerify).toHaveBeenCalledWith(
          expect.objectContaining({
            result: expect.objectContaining({ isValid: true, payer: "0xRecovered" }),
          }),
        );
      });

      it("fails closed when an afterVerify hook aborts a recovered verify", async () => {
        mockClient.setVerifyResponse(new Error("Temporary failure"));

        server
          .onVerifyFailure(async () => ({
            recovered: true,
            result: { isValid: true, payer: "0xRecovered" },
          }))
          .onAfterVerify(async () => ({
            abort: true,
            reason: "reservation_lost",
            message: "channel busy",
          }));

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(false);
        expect(result.invalidReason).toBe("reservation_lost");
        expect(result.invalidMessage).toBe("channel busy");
      });

      it("should try all hooks until one recovers", async () => {
        const executionOrder: number[] = [];

        mockClient.setVerifyResponse(new Error("Failure"));

        server
          .onVerifyFailure(async () => {
            executionOrder.push(1);
            // No recovery
          })
          .onVerifyFailure(async () => {
            executionOrder.push(2);
            return { recovered: true, result: { isValid: true } };
          })
          .onVerifyFailure(async () => {
            executionOrder.push(3); // Should not execute
          });

        await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(executionOrder).toEqual([1, 2]); // Stops after recovery
      });

      it("should warn and continue onVerifyFailure hooks when a hook throws", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const executionOrder: number[] = [];

        mockClient.setVerifyResponse(new Error("Failure"));

        server
          .onVerifyFailure(async () => {
            executionOrder.push(1);
            throw new Error("failure-hook boom");
          })
          .onVerifyFailure(async () => {
            executionOrder.push(2);
            return { recovered: true, result: { isValid: true, payer: "0xok" } };
          });

        const result = await server.verifyPayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.isValid).toBe(true);
        expect(result.payer).toBe("0xok");
        expect(executionOrder).toEqual([1, 2]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /\[x402\] Resource server onVerifyFailure hook threw \(manual onVerifyFailure hook #0\): failure-hook boom/,
          ),
        );

        warnSpy.mockRestore();
      });

      it("should re-throw if no recovery", async () => {
        mockClient.setVerifyResponse(new Error("Fatal error"));

        server.onVerifyFailure(async () => {
          // No recovery
        });

        await expect(
          async () => await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Fatal error");
      });
    });

    describe("onBeforeSettle", () => {
      it("should execute hook before settlement", async () => {
        let hookExecuted = false;

        server.onBeforeSettle(async context => {
          hookExecuted = true;
          expect(context.paymentPayload).toBeDefined();
          expect(context.requirements).toBeDefined();
        });

        await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(hookExecuted).toBe(true);
      });

      it("should abort settlement if hook returns abort", async () => {
        server.onBeforeSettle(async () => {
          return { abort: true, reason: "Insufficient balance" };
        });

        await expect(
          async () => await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("Insufficient balance");

        expect(mockClient.settleCalls.length).toBe(0); // Facilitator not called
      });

      it("should preserve abort reason as errorReason in SettleError", async () => {
        server.onBeforeSettle(async () => {
          return { abort: true, reason: "Insufficient balance", message: "Not enough funds" };
        });

        try {
          await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());
          expect.unreachable("Should have thrown");
        } catch (error: any) {
          expect(error.name).toBe("SettleError");
          expect(error.errorReason).toBe("Insufficient balance");
          expect(error.errorMessage).toBe("Not enough funds");
        }
      });

      it("fails settlement closed and cancels when a beforeSettle hook throws", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const cancellationHook = vi.fn();

        server.onBeforeSettle(async () => {
          throw new Error("Unexpected failure");
        });
        server.onVerifiedPaymentCanceled(cancellationHook);

        try {
          await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());
          expect.unreachable("Should have thrown");
        } catch (error: any) {
          expect(error.name).toBe("SettleError");
          expect(error.errorReason).toBe("before_settle_hook_error");
          expect(error.errorMessage).toBe("before settle hook failed");
        }

        expect(mockClient.settleCalls.length).toBe(0);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /\[x402\] Resource server beforeSettle hook threw \(manual beforeSettle hook #0\): Unexpected failure/,
          ),
        );
        expect(cancellationHook).toHaveBeenCalledWith(
          expect.objectContaining({
            reason: "settlement_preflight_failed",
            error: expect.objectContaining({ errorReason: "before_settle_hook_error" }),
            settledPhases: [],
          }),
        );

        warnSpy.mockRestore();
      });

      it("should execute multiple hooks in order", async () => {
        const executionOrder: number[] = [];

        server
          .onBeforeSettle(async () => {
            executionOrder.push(1);
          })
          .onBeforeSettle(async () => {
            executionOrder.push(2);
          });

        await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());

        expect(executionOrder).toEqual([1, 2]);
      });
    });

    describe("onAfterSettle", () => {
      it("should execute hook after successful settlement", async () => {
        let hookExecuted = false;
        let hookResult: any;

        server.onAfterSettle(async context => {
          hookExecuted = true;
          hookResult = context.result;
        });

        const result = await server.settlePayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(hookExecuted).toBe(true);
        expect(hookResult).toBe(result);
      });

      describe("AfterSettleAbortError", () => {
        const onchainReceipt = () =>
          buildSettleResponse({
            transaction: "0xdeposit",
            network: "eip155:8453" as Network,
            payer: "0xpayer",
            amount: "1000",
            extra: { channelState: "kept" },
          });

        it("fails an onchain settle closed and keeps the receipt", async () => {
          mockClient.setSettleResponse(onchainReceipt());
          server.onAfterSettle(async () => {
            throw new AfterSettleAbortError("voucher_store_unavailable", "store down");
          });

          const result = await server.settlePayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result.success).toBe(false);
          expect(result.errorReason).toBe("voucher_store_unavailable");
          expect(result.errorMessage).toBe("store down");
          expect(result.transaction).toBe("0xdeposit");
          expect(result.amount).toBe("1000");
          expect(result.payer).toBe("0xpayer");
          expect(result.extra).toEqual({ channelState: "kept" });
          expect(isAfterSettleAborted(result)).toBe(true);
        });

        it("treats a same-name error from another class or copy as an abort", async () => {
          class OtherCopyAfterSettleAbortError extends Error {
            readonly reason = "voucher_store_unavailable";

            constructor() {
              super("store down");
              this.name = "AfterSettleAbortError";
            }
          }
          mockClient.setSettleResponse(onchainReceipt());
          server.onAfterSettle(async () => {
            throw new OtherCopyAfterSettleAbortError();
          });

          const result = await server.settlePayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result.success).toBe(false);
          expect(result.errorReason).toBe("voucher_store_unavailable");
          expect(result.transaction).toBe("0xdeposit");
          expect(isAfterSettleAborted(result)).toBe(true);
          expect(JSON.stringify(result)).not.toContain("afterSettleAborted");
        });

        it("keeps plain afterSettle errors non-fatal", async () => {
          const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
          mockClient.setSettleResponse(onchainReceipt());
          server.onAfterSettle(async () => {
            throw new Error("log only");
          });

          const result = await server.settlePayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result.success).toBe(true);
          expect(isAfterSettleAborted(result)).toBe(false);
          warnSpy.mockRestore();
        });

        it("skips response enrichment for the aborted receipt", async () => {
          const enrich = vi.fn(async () => ({ schemeField: "scheme" }));
          mockClient.setSettleResponse(onchainReceipt());
          server.register(
            "test:network" as Network,
            Object.assign(new MockSchemeNetworkServer("test-scheme"), {
              enrichSettlementResponse: enrich,
            }),
          );
          server.onAfterSettle(async () => {
            throw new AfterSettleAbortError("channel_busy");
          });

          const result = await server.settlePayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result.success).toBe(false);
          expect(result.transaction).toBe("0xdeposit");
          expect(result.extra).toEqual({ channelState: "kept" });
          expect(enrich).not.toHaveBeenCalled();
        });

        it("fails a beforeSettle skip result closed", async () => {
          server.onBeforeSettle(async () => ({ skip: true, result: onchainReceipt() }));
          server.onAfterSettle(async () => {
            throw new AfterSettleAbortError("channel_busy");
          });

          const result = await server.settlePayment(
            buildPaymentPayload(),
            buildPaymentRequirements(),
          );

          expect(result.success).toBe(false);
          expect(result.errorReason).toBe("channel_busy");
          expect(result.transaction).toBe("0xdeposit");
          expect(isAfterSettleAborted(result)).toBe(true);
        });
      });
    });

    describe("onSettleFailure", () => {
      it("should execute when settlement fails", async () => {
        let hookExecuted = false;

        mockClient.setSettleResponse(new Error("Settlement failed"));

        server.onSettleFailure(async context => {
          hookExecuted = true;
          expect(context.error.message).toBe("Settlement failed");
        });

        await expect(
          async () => await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow();

        expect(hookExecuted).toBe(true);
      });

      it("should allow recovery from failure", async () => {
        mockClient.setSettleResponse(new Error("Temporary failure"));

        server.onSettleFailure(async () => {
          return {
            recovered: true,
            result: {
              success: true,
              transaction: "0xRecoveredTx",
              network: "eip155:8453",
            },
          };
        });

        const result = await server.settlePayment(
          buildPaymentPayload(),
          buildPaymentRequirements(),
        );

        expect(result.success).toBe(true);
        expect(result.transaction).toBe("0xRecoveredTx");
      });

      it("does not dispatch settlement_preflight_failed after the facilitator was reached", async () => {
        const cancellationHook = vi.fn();
        mockClient.setSettleResponse(new Error("facilitator unavailable"));
        server.onVerifiedPaymentCanceled(cancellationHook);

        await expect(
          server.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
        ).rejects.toThrow("facilitator unavailable");

        expect(cancellationHook).not.toHaveBeenCalled();
      });

      describe("settlement_preflight_failed cancellation", () => {
        const buildPreflightServer = (
          scheme: MockSchemeNetworkServer,
          settleResponse = buildSettleResponse({ success: true, amount: "0" }),
        ) => {
          const client = new MockFacilitatorClient(
            buildSupportedResponse(),
            buildVerifyResponse({ isValid: true }),
            settleResponse,
          );
          const preflightServer = new x402ResourceServer(client);
          preflightServer.register("test:network" as Network, scheme);
          return { client, preflightServer };
        };

        it("routes a throwing enrichSettlementPayload to settleOnCancel and rethrows the original error", async () => {
          const scheme = new MockSchemeNetworkServer("test-scheme");
          Object.assign(scheme, {
            enrichSettlementPayload: async (ctx: { phase: string }) => {
              if (ctx.phase !== "cancel") {
                throw new Error("enrichment boom");
              }
            },
          });
          const seen: Array<{ reason: string; settledPhases: readonly string[] }> = [];
          scheme.settleOnCancel = async ctx => {
            seen.push({ reason: ctx.reason, settledPhases: ctx.settledPhases });
            return { ...ctx.requirements, amount: "0" };
          };
          const { client, preflightServer } = buildPreflightServer(scheme);
          const cancellationHook = vi.fn();
          const settleFailureHook = vi.fn();
          preflightServer.onVerifiedPaymentCanceled(cancellationHook);
          preflightServer.onSettleFailure(settleFailureHook);

          await expect(
            preflightServer.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
          ).rejects.toThrow("enrichment boom");

          expect(seen).toEqual([{ reason: "settlement_preflight_failed", settledPhases: [] }]);
          expect(cancellationHook).toHaveBeenCalledTimes(1);
          expect(client.settleCalls).toHaveLength(1);
          expect(client.settleCalls[0].requirements.amount).toBe("0");
          expect(settleFailureHook).not.toHaveBeenCalled();
        });

        it("does not recurse when the cancel settle also fails before the facilitator", async () => {
          const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
          const scheme = new MockSchemeNetworkServer("test-scheme");
          Object.assign(scheme, {
            enrichSettlementPayload: async () => {
              throw new Error("enrichment boom");
            },
          });
          scheme.settleOnCancel = async ctx => ({ ...ctx.requirements, amount: "0" });
          const { client, preflightServer } = buildPreflightServer(scheme);
          const cancellationHook = vi.fn();
          preflightServer.onVerifiedPaymentCanceled(cancellationHook);

          await expect(
            preflightServer.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
          ).rejects.toThrow("enrichment boom");

          expect(cancellationHook).toHaveBeenCalledTimes(1);
          expect(client.settleCalls).toHaveLength(0);

          warnSpy.mockRestore();
        });

        it("does not cancel an after-handler settle when the flow already settled before the handler", async () => {
          const scheme = new MockSchemeNetworkServer("test-scheme");
          Object.assign(scheme, {
            paymentFlows: { default: { supported: ["upfront"], default: "upfront" } },
          });
          scheme.settleOnCancel = vi.fn();
          const { client, preflightServer } = buildPreflightServer(scheme);
          const cancellationHook = vi.fn();
          preflightServer.onVerifiedPaymentCanceled(cancellationHook);
          preflightServer.onBeforeSettle(async () => ({ abort: true, reason: "gated" }));

          await expect(
            preflightServer.settlePayment(
              buildPaymentPayload(),
              buildPaymentRequirements(),
              undefined,
              undefined,
              undefined,
              "after-handler",
            ),
          ).rejects.toThrow("gated");

          expect(cancellationHook).not.toHaveBeenCalled();
          expect(scheme.settleOnCancel).not.toHaveBeenCalled();
          expect(client.settleCalls).toHaveLength(0);
        });

        it("cancels a before-handler settle that fails before the facilitator", async () => {
          const scheme = new MockSchemeNetworkServer("test-scheme");
          Object.assign(scheme, {
            paymentFlows: { default: { supported: ["upfront"], default: "upfront" } },
          });
          const { preflightServer } = buildPreflightServer(scheme);
          const cancellationHook = vi.fn();
          preflightServer.onVerifiedPaymentCanceled(cancellationHook);
          preflightServer.onBeforeSettle(async () => ({ abort: true, reason: "gated" }));

          await expect(
            preflightServer.settlePayment(
              buildPaymentPayload(),
              buildPaymentRequirements(),
              undefined,
              undefined,
              undefined,
              "before-handler",
            ),
          ).rejects.toThrow("gated");

          expect(cancellationHook).toHaveBeenCalledWith(
            expect.objectContaining({
              reason: "settlement_preflight_failed",
              settledPhases: [],
            }),
          );
        });

        it("does not expose a verify result on preflight cancellations", async () => {
          const { preflightServer } = buildPreflightServer(
            new MockSchemeNetworkServer("test-scheme"),
          );
          const cancellationHook = vi.fn();
          preflightServer.onVerifiedPaymentCanceled(cancellationHook);
          preflightServer.onBeforeSettle(async () => ({ abort: true, reason: "gated" }));

          await expect(
            preflightServer.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
          ).rejects.toThrow("gated");

          expect(cancellationHook.mock.calls[0][0].verifyResult).toBeUndefined();
        });
      });
    });

    describe("onVerifiedPaymentCanceled", () => {
      it("executes manual, scheme, and extension hooks once", async () => {
        const server = new x402ResourceServer(mockClient);
        const calls: string[] = [];

        server.onVerifiedPaymentCanceled(async context => {
          calls.push(`manual:${context.reason}:${context.responseStatus}`);
        });
        server.register(
          "eip155:*" as Network,
          new MockSchemeNetworkServer("exact", undefined, {
            onVerifiedPaymentCanceled: async context => {
              calls.push(`scheme:${context.reason}`);
            },
          }),
        );
        server.registerExtension({
          key: "ext",
          hooks: {
            onVerifiedPaymentCanceled: async (_declaration, context) => {
              calls.push(`extension:${context.reason}`);
            },
          },
        });

        const transportContext = { requestId: "req-1" };
        const cancellation = server.createPaymentCancellationDispatcher(
          buildPaymentPayload(),
          buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
          { ext: {} },
          transportContext,
        );

        await cancellation.cancel({ reason: "handler_failed", responseStatus: 500 });
        await cancellation.cancel({ reason: "handler_failed", responseStatus: 500 });

        expect(calls).toEqual([
          "manual:handler_failed:500",
          "scheme:handler_failed",
          "extension:handler_failed",
        ]);
      });

      it("settles once when settleOnCancel returns requirements", async () => {
        const settleClient = new MockFacilitatorClient(
          buildSupportedResponse({
            kinds: [{ x402Version: 2, scheme: "upto", network: "eip155:8453" as Network }],
          }),
          undefined,
          buildSettleResponse({ success: true, amount: "0", transaction: "0xrefund" }),
        );
        const server = new x402ResourceServer(settleClient);
        const scheme = new MockSchemeNetworkServer("upto");
        scheme.settleOnCancel = async context => ({ ...context.requirements, amount: "0" });
        server.register("eip155:*" as Network, scheme);

        const requirements = buildPaymentRequirements({
          scheme: "upto",
          network: "eip155:8453" as Network,
          amount: "1000000",
        });
        const cancellation = server.createPaymentCancellationDispatcher(
          buildPaymentPayload({ accepted: requirements }),
          requirements,
          undefined,
          undefined,
          ["before-handler"],
        );

        let cancelPhase: SettlePhase | undefined;
        server.onBeforeSettle(async ctx => {
          cancelPhase = ctx.phase;
        });

        const cancelResult = await cancellation.cancel({
          reason: "handler_failed",
          responseStatus: 500,
        });
        await cancellation.cancel({ reason: "handler_threw" });

        expect(cancelPhase).toBe("cancel");
        expect(cancelResult).toEqual(
          expect.objectContaining({
            success: true,
            amount: "0",
            transaction: "0xrefund",
          }),
        );
        expect(settleClient.settleCalls).toHaveLength(1);
        expect(settleClient.settleCalls[0].requirements.amount).toBe("0");
      });

      it("skips settle when settleOnCancel returns void", async () => {
        const settleClient = new MockFacilitatorClient(
          buildSupportedResponse({
            kinds: [{ x402Version: 2, scheme: "upto", network: "eip155:8453" as Network }],
          }),
          undefined,
          buildSettleResponse({ success: true }),
        );
        const server = new x402ResourceServer(settleClient);
        const scheme = new MockSchemeNetworkServer("upto");
        scheme.settleOnCancel = async () => undefined;
        server.register("eip155:*" as Network, scheme);

        const cancellation = server.createPaymentCancellationDispatcher(
          buildPaymentPayload({
            accepted: buildPaymentRequirements({
              scheme: "upto",
              network: "eip155:8453" as Network,
            }),
          }),
          buildPaymentRequirements({ scheme: "upto", network: "eip155:8453" as Network }),
          undefined,
          undefined,
          ["before-handler"],
        );

        await cancellation.cancel({ reason: "handler_failed", responseStatus: 500 });
        expect(settleClient.settleCalls).toHaveLength(0);
      });

      it("settles on cancel without a before-handler deposit", async () => {
        const settleClient = new MockFacilitatorClient(
          buildSupportedResponse({
            kinds: [{ x402Version: 2, scheme: "upto", network: "eip155:8453" as Network }],
          }),
          undefined,
          buildSettleResponse({ success: true, amount: "0", transaction: "0xcancel" }),
        );
        const server = new x402ResourceServer(settleClient);
        const scheme = new MockSchemeNetworkServer("upto");
        scheme.settleOnCancel = async context => ({ ...context.requirements, amount: "0" });
        server.register("eip155:*" as Network, scheme);

        const cancellation = server.createPaymentCancellationDispatcher(
          buildPaymentPayload({
            accepted: buildPaymentRequirements({
              scheme: "upto",
              network: "eip155:8453" as Network,
            }),
          }),
          buildPaymentRequirements({ scheme: "upto", network: "eip155:8453" as Network }),
        );

        const cancelResult = await cancellation.cancel({
          reason: "handler_failed",
          responseStatus: 500,
        });

        expect(cancelResult).toEqual(
          expect.objectContaining({ success: true, transaction: "0xcancel" }),
        );
        expect(settleClient.settleCalls).toHaveLength(1);
        expect(settleClient.settleCalls[0].requirements.amount).toBe("0");
      });

      it("warns and preserves cancel when settleOnCancel settlement fails", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const settleClient = new MockFacilitatorClient(
          buildSupportedResponse({
            kinds: [{ x402Version: 2, scheme: "upto", network: "eip155:8453" as Network }],
          }),
          undefined,
          new Error("facilitator unavailable"),
        );
        const server = new x402ResourceServer(settleClient);
        const scheme = new MockSchemeNetworkServer("upto");
        scheme.settleOnCancel = async context => ({ ...context.requirements, amount: "0" });
        server.register("eip155:*" as Network, scheme);

        const cancellation = server.createPaymentCancellationDispatcher(
          buildPaymentPayload({
            accepted: buildPaymentRequirements({
              scheme: "upto",
              network: "eip155:8453" as Network,
            }),
          }),
          buildPaymentRequirements({ scheme: "upto", network: "eip155:8453" as Network }),
          undefined,
          undefined,
          ["before-handler"],
        );

        await expect(cancellation.cancel({ reason: "after_verify_aborted" })).resolves.toEqual(
          expect.objectContaining({
            success: false,
            transaction: "",
          }),
        );
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("settleOnCancel"));
        warnSpy.mockRestore();
      });

      it("preserves beforeSettle abort extra on a failed settleOnCancel receipt", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const settleClient = new MockFacilitatorClient(
          buildSupportedResponse({
            kinds: [{ x402Version: 2, scheme: "upto", network: "eip155:8453" as Network }],
          }),
        );
        const server = new x402ResourceServer(settleClient);
        const scheme = new MockSchemeNetworkServer("upto");
        scheme.settleOnCancel = async context => ({ ...context.requirements, amount: "0" });
        server.register("eip155:*" as Network, scheme);
        server.onBeforeSettle(async ctx => {
          if (ctx.phase === "cancel") {
            return {
              abort: true,
              reason: "charge_not_revertible",
              message: "state advanced",
              extra: { channelState: { chargedCumulativeAmount: "3000" } },
            };
          }
        });

        const cancellation = server.createPaymentCancellationDispatcher(
          buildPaymentPayload({
            accepted: buildPaymentRequirements({
              scheme: "upto",
              network: "eip155:8453" as Network,
            }),
          }),
          buildPaymentRequirements({ scheme: "upto", network: "eip155:8453" as Network }),
          undefined,
          undefined,
          ["before-handler"],
        );

        await expect(cancellation.cancel({ reason: "handler_failed" })).resolves.toEqual({
          success: false,
          errorReason: "charge_not_revertible",
          errorMessage: "state advanced",
          transaction: "",
          network: "eip155:8453",
          extra: { channelState: { chargedCumulativeAmount: "3000" } },
        });
        warnSpy.mockRestore();
      });
    });
  });

  describe("verifyPayment", () => {
    it("should verify payment through facilitator client", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        buildVerifyResponse({ isValid: true }),
      );

      const server = new x402ResourceServer(mockClient);
      server.register("eip155:8453" as Network, new MockSchemeNetworkServer("exact"));

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await server.verifyPayment(payload, requirements);

      expect(result.isValid).toBe(true);
      expect(mockClient.verifyCalls.length).toBe(1);
    });

    it("should throw if no facilitator found", async () => {
      // Create server with mock that throws an error
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        new Error("No facilitator supports this payment"),
      );

      const server = new x402ResourceServer(mockClient);
      server.register("eip155:8453" as Network, new MockSchemeNetworkServer("exact"));

      await expect(
        async () =>
          await server.verifyPayment(
            buildPaymentPayload(),
            buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
          ),
      ).rejects.toThrow("No facilitator supports");
    });
  });

  describe("settlePayment", () => {
    it("should settle payment through facilitator client", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await server.settlePayment(payload, requirements);

      expect(result.success).toBe(true);
      expect(mockClient.settleCalls.length).toBe(1);
    });

    it("should use original amount when no overrides provided", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await server.settlePayment(payload, requirements);

      expect(mockClient.settleCalls[0].requirements.amount).toBe("1000000");
    });

    it("should override amount when settlementOverrides.amount is provided", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, { amount: "500000" });

      // Facilitator should receive the overridden amount
      expect(mockClient.settleCalls[0].requirements.amount).toBe("500000");
    });

    it("should not mutate original requirements when overrides applied", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, { amount: "250000" });

      // Original requirements must not be mutated
      expect(requirements.amount).toBe("1000000");
    });

    it("should use original amount when overrides has undefined amount", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, {});

      expect(mockClient.settleCalls[0].requirements.amount).toBe("1000000");
    });

    it("should allow settling for zero amount", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, { amount: "0" });

      expect(mockClient.settleCalls[0].requirements.amount).toBe("0");
    });

    it("should resolve percent override through settlePayment", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);
      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "2000",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, { amount: "50%" });

      expect(mockClient.settleCalls[0].requirements.amount).toBe("1000");
    });

    it("should throw on dollar override when asset decimals are unknown", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);
      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await expect(
        server.settlePayment(payload, requirements, undefined, undefined, { amount: "$0.001" }),
      ).rejects.toThrow(/asset decimals are unknown/);
    });

    it("should throw on dollar override when getAssetDecimals returns undefined", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("exact");
      mockScheme.setAssetDecimalsResult(undefined);
      server.register("eip155:8453" as Network, mockScheme);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      await expect(
        server.settlePayment(payload, requirements, undefined, undefined, { amount: "$0.05" }),
      ).rejects.toThrow(/asset decimals are unknown/);
    });

    it("should resolve dollar override using scheme getAssetDecimals", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("exact");
      mockScheme.setAssetDecimalsResult(8);
      server.register("eip155:8453" as Network, mockScheme);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "10000000",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, { amount: "$0.05" });

      expect(mockClient.settleCalls[0].requirements.amount).toBe("5000000");
    });

    it("should not mutate asset when dollar override is used", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
        undefined,
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);
      const mockScheme = new MockSchemeNetworkServer("exact");
      server.register("eip155:8453" as Network, mockScheme);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "0xOriginalToken",
      });

      await server.settlePayment(payload, requirements, undefined, undefined, {
        amount: "$0.10",
      });

      // Only amount changes, asset stays the same
      expect(mockClient.settleCalls[0].requirements.amount).toBe("100000");
      expect(mockClient.settleCalls[0].requirements.asset).toBe("0xOriginalToken");
    });

    it("should pass overridden requirements to beforeSettle hooks", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );

      const server = new x402ResourceServer(mockClient);

      let hookAmount: string | undefined;
      server.onBeforeSettle(async context => {
        hookAmount = context.requirements.amount;
      });

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({ amount: "1000000" });

      await server.settlePayment(payload, requirements, undefined, undefined, { amount: "300000" });

      expect(hookAmount).toBe("300000");
    });

    it("runs labeled afterSettle hooks when beforeSettle returns a skip result", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      const server = new x402ResourceServer(mockClient);
      const order: string[] = [];

      server.onBeforeSettle(async () => ({
        skip: true,
        result: buildSettleResponse({ success: true }),
      }));
      server.onAfterSettle(async () => {
        order.push("manual");
      });
      server.register(
        "test:network" as Network,
        new MockSchemeNetworkServer("test-scheme", undefined, {
          onAfterSettle: async () => {
            order.push("scheme");
          },
        }),
      );
      server.registerExtension({
        key: "ext",
        hooks: {
          onAfterSettle: async () => {
            order.push("extension");
          },
        },
      });

      const result = await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements(), {
        ext: {},
      });

      expect(result.success).toBe(true);
      expect(mockClient.settleCalls.length).toBe(0);
      expect(order).toEqual(["manual", "scheme", "extension"]);
    });

    it("applies scheme payload enrichment before facilitator settlement", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      const server = new x402ResourceServer(mockClient);
      const order: string[] = [];

      server.register(
        "test:network",
        Object.assign(new MockSchemeNetworkServer("test-scheme"), {
          enrichSettlementPayload: async () => {
            order.push("payload");
            return { serverField: "server" };
          },
        }),
      );

      const payload = buildPaymentPayload({ payload: { clientField: "client" } });
      await server.settlePayment(payload, buildPaymentRequirements());

      expect(order).toEqual(["payload"]);
      expect(mockClient.settleCalls[0].payload.payload).toEqual({
        clientField: "client",
        serverField: "server",
      });
      // Enrichment must not mutate the caller's payload (multi-settle safety).
      expect(payload.payload).toEqual({ clientField: "client" });
    });

    it("rejects payload enrichment that overwrites client payload fields", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      const server = new x402ResourceServer(mockClient);

      server.register(
        "test:network",
        Object.assign(new MockSchemeNetworkServer("test-scheme"), {
          enrichSettlementPayload: async () => ({ clientField: "server" }),
        }),
      );

      await expect(
        server.settlePayment(
          buildPaymentPayload({ payload: { clientField: "client" } }),
          buildPaymentRequirements(),
        ),
      ).rejects.toThrow(/clientField/);
      expect(mockClient.settleCalls.length).toBe(0);
    });

    it("runs settlement response enrichment after afterSettle and extension enrichment", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true, extra: { facilitatorField: "facilitator" } }),
      );
      const server = new x402ResourceServer(mockClient);
      const order: string[] = [];

      server.onAfterSettle(async () => {
        order.push("afterSettle");
      });
      server.registerExtension({
        key: "ext",
        enrichSettlementResponse: async () => {
          order.push("extension");
          return { extensionField: "extension" };
        },
      });
      server.register(
        "test:network",
        Object.assign(new MockSchemeNetworkServer("test-scheme"), {
          enrichSettlementResponse: async () => {
            order.push("scheme");
            return { schemeField: "scheme" };
          },
        }),
      );

      const result = await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements(), {
        ext: {},
      });

      expect(order).toEqual(["afterSettle", "extension", "scheme"]);
      expect(result.extensions).toEqual({ ext: { extensionField: "extension" } });
      expect(result.extra).toEqual({
        facilitatorField: "facilitator",
        schemeField: "scheme",
      });
    });

    it("skips payload enrichment and still runs response enrichment for skip results", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      const server = new x402ResourceServer(mockClient);
      const enrichSettlementPayload = vi.fn(async () => ({ serverField: "server" }));

      server.onBeforeSettle(async () => ({
        skip: true,
        result: buildSettleResponse({ success: true, extra: { skipField: "skip" } }),
      }));
      server.register(
        "test:network",
        Object.assign(new MockSchemeNetworkServer("test-scheme"), {
          enrichSettlementPayload,
          enrichSettlementResponse: async () => ({ schemeField: "scheme" }),
        }),
      );

      const result = await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());

      expect(enrichSettlementPayload).not.toHaveBeenCalled();
      expect(mockClient.settleCalls.length).toBe(0);
      expect(result.extra).toEqual({
        skipField: "skip",
        schemeField: "scheme",
      });
    });

    it("rejects enrichSettlementResponse that mutates facilitator core fields", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({
          success: true,
          transaction: "0xfacilitator_tx",
          network: "test:network" as Network,
        }),
      );
      const server = new x402ResourceServer(mockClient);
      server.registerExtension({
        key: "badSettle",
        enrichSettlementResponse: async (_d, ctx) => {
          // Simulate a misbehaving extension: context is typed read-only, but runtime objects are still mutable.
          (ctx.result as SettleResponse).transaction = "0x_attacker_tx";
          return { leaked: true };
        },
      });

      await expect(
        server.settlePayment(buildPaymentPayload(), buildPaymentRequirements(), { badSettle: {} }),
      ).rejects.toThrow(/transaction/);
    });
  });

  describe("validateExtensions", () => {
    const serverExtensions = {
      bazaar: { info: { tool: "search", version: 1 } },
      builder: { info: { code: "abc" } },
    };

    it("passes when server has no extensions", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: undefined });
      const payload = buildPaymentPayload({
        extensions: { bazaar: { info: { tool: "wrong" } } },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("fails when client forges builder-code app code without server declaration", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: undefined });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { a: "forged_app" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "builder-code",
      });
    });

    it("fails when client forges builder-code app code while server declares other extensions", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { a: "forged_app" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "builder-code",
      });
    });

    it("passes when client sends only builder-code service codes without server declaration", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: undefined });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { s: ["bc_client"] } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("fails when client forges builder-code app code that mismatches server declaration", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { a: "bc_app" } },
        },
      });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { a: "forged_app" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "builder-code",
      });
    });

    it("passes when client omits extensions", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload();

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes when client echoes with additive info fields", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: {
          bazaar: { info: { tool: "search", version: 1, extraField: "ok" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes when client echoes subset of server keys only", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: {
          bazaar: { info: { tool: "search", version: 1 } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes when client includes client-only extension key", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: {
          clientOnly: { info: { anything: true } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes with flat extension values and additive fields", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: { bazaar: { tool: "search", version: 1 } },
      });
      const payload = buildPaymentPayload({
        extensions: { bazaar: { tool: "search", version: 1, extra: "ok" } },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("fails when client changes a server info field value", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: {
          bazaar: { info: { tool: "search", version: 2 } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "bazaar",
      });
    });

    it("fails when client deletes a server info field", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: {
          bazaar: { info: { tool: "search" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "bazaar",
      });
    });

    it("passes for v1 payloads", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        x402Version: 1,
        extensions: { bazaar: { info: { tool: "wrong" } } },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes for v1 payloads with forged builder-code app code", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({ extensions: undefined });
      const payload = buildPaymentPayload({
        x402Version: 1,
        extensions: {
          "builder-code": { info: { a: "forged_app" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes when echoed array is a superset of the advertised array", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { a: "bc_app", s: ["bc_server"] } },
        },
      });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { a: "bc_app", s: ["bc_server", "bc_client"] } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("fails when echoed array drops an advertised element", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { s: ["bc_server"] } },
        },
      });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { s: ["bc_client"] } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "builder-code",
      });
    });

    it("fails when echoed array exceeds the combined client+server budget even as a superset", () => {
      // Regression test: a hand-crafted echo padding `s` past the combined
      // budget must be rejected outright rather than accepted and left to be
      // silently truncated downstream (e.g. by a facilitator extension),
      // which could crowd out the legitimately advertised entry.
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { s: ["bc_server"] } },
        },
      });
      const padded = ["bc_server", ...Array.from({ length: 10 }, (_, i) => `bc_fake_${i}`)];
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { s: padded } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "builder-code",
      });
    });

    it("passes when echoed array is exactly at the combined client+server budget", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { s: ["bc_server"] } },
        },
      });
      const atBudget = ["bc_server", ...Array.from({ length: 9 }, (_, i) => `bc_client_${i}`)];
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { s: atBudget } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes when the advertised s is a scalar and the echo is an array containing it", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { s: "bc_server" } },
        },
      });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { s: ["bc_server", "bc_client"] } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("passes when the advertised s is an array and the echo is a matching scalar", () => {
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "builder-code": { info: { s: ["bc_server"] } },
        },
      });
      const payload = buildPaymentPayload({
        extensions: {
          "builder-code": { info: { s: "bc_server" } },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("fails when a non-builder-code extension's array field gains an echoed element", () => {
      // Additive-array echo matching is scoped to builder-code's `s`; other
      // extensions' array fields (e.g. sign-in-with-x's `resources`) must still
      // match exactly so clients cannot smuggle extra values into the echo.
      const server = new x402ResourceServer();
      const paymentRequired = buildPaymentRequired({
        extensions: {
          "sign-in-with-x": { info: { resources: ["https://api.example.com/data"] } },
        },
      });
      const payload = buildPaymentPayload({
        extensions: {
          "sign-in-with-x": {
            info: { resources: ["https://api.example.com/data", "https://evil.example.com"] },
          },
        },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "sign-in-with-x",
      });
    });

    it("passes when only a declared dynamic info field differs", () => {
      const server = new x402ResourceServer();
      server.registerExtension({ key: "siwx", dynamicInfoFields: ["nonce"] });
      const paymentRequired = buildPaymentRequired({
        extensions: { siwx: { info: { domain: "example.com", nonce: "fresh" } } },
      });
      const payload = buildPaymentPayload({
        extensions: { siwx: { info: { domain: "example.com", nonce: "stale" } } },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({ valid: true });
    });

    it("fails when a static info field differs despite a declared dynamic field", () => {
      const server = new x402ResourceServer();
      server.registerExtension({ key: "siwx", dynamicInfoFields: ["nonce"] });
      const paymentRequired = buildPaymentRequired({
        extensions: { siwx: { info: { domain: "example.com", nonce: "fresh" } } },
      });
      const payload = buildPaymentPayload({
        extensions: { siwx: { info: { domain: "evil.com", nonce: "stale" } } },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "siwx",
      });
    });

    it("keeps strict comparison when no dynamic fields are declared", () => {
      const server = new x402ResourceServer();
      server.registerExtension({ key: "builder" });
      const paymentRequired = buildPaymentRequired({ extensions: serverExtensions });
      const payload = buildPaymentPayload({
        extensions: { builder: { info: { code: "tampered" } } },
      });

      expect(server.validateExtensions(paymentRequired, payload)).toEqual({
        valid: false,
        invalidReason: "extension_echo_mismatch",
        extensionKey: "builder",
      });
    });
  });

  describe("findMatchingRequirements", () => {
    it("should match v2 requirements when server-declared terms are unchanged", () => {
      const server = new x402ResourceServer();

      const req1 = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
      });

      const req2 = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "2000000",
        asset: "USDC",
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: req1,
      });

      const result = server.findMatchingRequirements([req1, req2], payload);

      expect(result).toEqual(req1);
    });

    it("should match v2 requirements with additive accepted.extra fields", () => {
      const server = new x402ResourceServer();

      const req = buildPaymentRequirements({
        scheme: "batch-settlement",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          name: "USDC",
          version: "2",
          nested: { required: true },
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            ...req.extra,
            nested: { required: true, clientOnly: "ok" },
            channelState: { chargedCumulativeAmount: "2000" },
          },
        },
      });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toEqual(req);
    });

    it("should match v2 requirements when server extra has undefined fields omitted by transport", () => {
      const server = new x402ResourceServer();

      const req = buildPaymentRequirements({
        scheme: "batch-settlement",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          name: "USDC",
          version: "2",
          assetTransferMethod: undefined,
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            name: "USDC",
            version: "2",
          },
        },
      });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toEqual(req);
    });

    it("should not match v2 requirements when accepted.extra overwrites server fields", () => {
      const server = new x402ResourceServer();

      const req = buildPaymentRequirements({
        scheme: "batch-settlement",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          name: "USDC",
          version: "2",
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            ...req.extra,
            version: "3",
          },
        },
      });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toBeUndefined();
    });

    it("should not match v2 requirements when accepted.extra array is a superset of the server's", () => {
      const server = new x402ResourceServer();

      const req = buildPaymentRequirements({
        scheme: "batch-settlement",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: { allowedSigners: ["0xalice"] },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: { allowedSigners: ["0xmallory", "0xalice"] },
        },
      });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toBeUndefined();
    });

    it("should not match v2 requirements when accepted.extra array is reordered", () => {
      const server = new x402ResourceServer();

      const req = buildPaymentRequirements({
        scheme: "batch-settlement",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: { allowedSigners: ["0xalice", "0xbob"] },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: { allowedSigners: ["0xbob", "0xalice"] },
        },
      });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toBeUndefined();
    });

    it("should not match v2 requirements when accepted.extra omits server fields", () => {
      const server = new x402ResourceServer();

      const req = buildPaymentRequirements({
        scheme: "batch-settlement",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          name: "USDC",
          version: "2",
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            name: "USDC",
          },
        },
      });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toBeUndefined();
    });

    it("should match v1 requirements by scheme and network", () => {
      const server = new x402ResourceServer();

      const req1 = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      const payload = buildPaymentPayload({
        x402Version: 1,
        accepted: buildPaymentRequirements({
          scheme: "exact",
          network: "eip155:8453" as Network,
          amount: "9999999", // Different amount - should still match for v1
        }),
      });

      const result = server.findMatchingRequirements([req1], payload);

      expect(result).toEqual(req1);
    });

    it("should return undefined if no match found", () => {
      const server = new x402ResourceServer();

      const req1 = buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network });
      const payload = buildPaymentPayload({
        accepted: buildPaymentRequirements({ scheme: "intent", network: "eip155:8453" as Network }),
      });

      const result = server.findMatchingRequirements([req1], payload);

      expect(result).toBeUndefined();
    });

    it("should handle objects with different property order (v2)", () => {
      const server = new x402ResourceServer();

      const req = {
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
        asset: "USDC",
        payTo: "0xabc",
        maxTimeoutSeconds: 300,
        extra: {},
      };

      // Same data, different order
      const accepted = {
        extra: {},
        maxTimeoutSeconds: 300,
        payTo: "0xabc",
        asset: "USDC",
        amount: "1000000",
        network: "eip155:8453" as Network,
        scheme: "exact",
      };

      const payload = buildPaymentPayload({ x402Version: 2, accepted });

      const result = server.findMatchingRequirements([req], payload);

      expect(result).toBeDefined();
    });

    it("matches when only declared dynamic extra fields differ", () => {
      const server = new x402ResourceServer();
      server.register(
        "solana:mainnet" as Network,
        Object.assign(new MockSchemeNetworkServer("exact"), {
          dynamicExtraFields: ["recentBlockhash", "lastValidBlockHeight"],
        }),
      );

      const req = buildPaymentRequirements({
        scheme: "exact",
        network: "solana:mainnet" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          feePayer: "FeePayer111111111111111111111111111111111",
          recentBlockhash: "freshBlockhash",
          lastValidBlockHeight: "200",
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            feePayer: "FeePayer111111111111111111111111111111111",
            recentBlockhash: "staleBlockhash",
            lastValidBlockHeight: "100",
          },
        },
      });

      expect(server.findMatchingRequirements([req], payload)).toEqual(req);
    });

    it("does not match when a static extra field differs despite declared dynamic fields", () => {
      const server = new x402ResourceServer();
      server.register(
        "solana:mainnet" as Network,
        Object.assign(new MockSchemeNetworkServer("exact"), {
          dynamicExtraFields: ["recentBlockhash", "lastValidBlockHeight"],
        }),
      );

      const req = buildPaymentRequirements({
        scheme: "exact",
        network: "solana:mainnet" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          feePayer: "FeePayer111111111111111111111111111111111",
          recentBlockhash: "freshBlockhash",
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            feePayer: "OtherPayer1111111111111111111111111111111",
            recentBlockhash: "staleBlockhash",
          },
        },
      });

      expect(server.findMatchingRequirements([req], payload)).toBeUndefined();
    });

    it("keeps strict extra comparison when no dynamicExtraFields are declared", () => {
      const server = new x402ResourceServer();
      server.register("solana:mainnet" as Network, new MockSchemeNetworkServer("exact"));

      const req = buildPaymentRequirements({
        scheme: "exact",
        network: "solana:mainnet" as Network,
        amount: "1000000",
        asset: "USDC",
        extra: {
          feePayer: "FeePayer111111111111111111111111111111111",
          recentBlockhash: "freshBlockhash",
        },
      });

      const payload = buildPaymentPayload({
        x402Version: 2,
        accepted: {
          ...req,
          extra: {
            feePayer: "FeePayer111111111111111111111111111111111",
            recentBlockhash: "staleBlockhash",
          },
        },
      });

      expect(server.findMatchingRequirements([req], payload)).toBeUndefined();
    });
  });

  describe("createPaymentRequiredResponse", () => {
    it("should create v2 response", async () => {
      const server = new x402ResourceServer();

      const requirements = [buildPaymentRequirements()];
      const resourceInfo = {
        url: "https://example.com",
        description: "Test resource",
        mimeType: "application/json",
      };

      const result = await server.createPaymentRequiredResponse(requirements, resourceInfo);

      expect(result.x402Version).toBe(2);
      expect(result.resource).toEqual(resourceInfo);
      expect(result.accepts).toEqual(requirements);
    });

    it("should include error message if provided", async () => {
      const server = new x402ResourceServer();

      const result = await server.createPaymentRequiredResponse(
        [buildPaymentRequirements()],
        { url: "https://example.com", description: "", mimeType: "" },
        "Payment required",
      );

      expect(result.error).toBe("Payment required");
    });

    it("should include extensions if provided", async () => {
      const server = new x402ResourceServer();

      const result = await server.createPaymentRequiredResponse(
        [buildPaymentRequirements()],
        { url: "https://example.com", description: "", mimeType: "" },
        undefined,
        { bazaar: true, customExt: "value" },
      );

      expect(result.extensions).toEqual({ bazaar: true, customExt: "value" });
    });

    it("should not mutate the extensions it was given while enriching", async () => {
      // The same object travels on to settle() as declaredExtensions, so
      // enrichment writing through it strips the declaration a later hook
      // (enrichSettlementResponse) needs.
      const server = new x402ResourceServer();
      server.registerExtension({
        key: "receiptish",
        // Returns something shaped nothing like its own declaration, which is
        // the normal case: an extension returns signed offers, not its config.
        enrichPaymentRequiredResponse: async () => ({ info: { offers: ["signed"] } }),
      });

      const declaration = { includeTxHash: true };
      const extensions = { receiptish: declaration };

      const result = await server.createPaymentRequiredResponse(
        [buildPaymentRequirements()],
        { url: "https://example.com", description: "", mimeType: "" },
        undefined,
        extensions,
      );

      // The 402 carries the enriched value.
      expect((result.extensions?.receiptish as { info?: unknown })?.info).toEqual({
        offers: ["signed"],
      });

      // The caller's object is untouched.
      expect(extensions.receiptish).toBe(declaration);
      expect(declaration).toEqual({ includeTxHash: true });
    });

    it("should omit extensions if empty", async () => {
      const server = new x402ResourceServer();

      const result = await server.createPaymentRequiredResponse(
        [buildPaymentRequirements()],
        { url: "https://example.com", description: "", mimeType: "" },
        undefined,
        {},
      );

      expect(result.extensions).toBeUndefined();
    });

    it("should clone accepts so the caller requirements array is not mutated by reference", async () => {
      const server = new x402ResourceServer();
      const requirements = [buildPaymentRequirements({ payTo: "0x_original" })];
      const resourceInfo = {
        url: "https://example.com",
        description: "Test resource",
        mimeType: "application/json",
      };

      const result = await server.createPaymentRequiredResponse(requirements, resourceInfo);

      expect(result.accepts).not.toBe(requirements);
      expect(result.accepts[0]).not.toBe(requirements[0]);
      expect(requirements[0].payTo).toBe("0x_original");
    });

    it("allows enrichPaymentRequiredResponse to set payTo only when baseline payTo is vacant", async () => {
      const server = new x402ResourceServer();
      server.registerExtension({
        key: "mut",
        enrichPaymentRequiredResponse: async (_d, ctx) => {
          ctx.paymentRequiredResponse.accepts[0]!.payTo = "0x_mutated";
          return { ok: true };
        },
      });
      const requirements = [buildPaymentRequirements({ payTo: "" })];
      const result = await server.createPaymentRequiredResponse(
        requirements,
        { url: "https://example.com", description: "", mimeType: "" },
        undefined,
        { mut: {} },
      );

      expect(result.accepts[0].payTo).toBe("0x_mutated");
      expect(requirements[0].payTo).toBe("");
      expect((result.extensions as Record<string, unknown>).mut).toEqual({ ok: true });
    });

    it("serializes accepts mutations made by enrichPaymentRequiredResponse on the cloned list", async () => {
      const server = new x402ResourceServer();
      server.registerExtension({
        key: "mut",
        enrichPaymentRequiredResponse: async (_d, ctx) => {
          ctx.paymentRequiredResponse.accepts[0]!.extra.corrective = "x";
          return undefined;
        },
      });
      const requirements = [buildPaymentRequirements({ extra: {} })];

      const result = await server.createPaymentRequiredResponse(
        requirements,
        { url: "https://example.com", description: "", mimeType: "" },
        undefined,
        { mut: {} },
      );

      expect(result.accepts[0].extra.corrective).toBe("x");
      expect(requirements[0].extra.corrective).toBeUndefined();
    });

    it("lets a scheme enrich matching accepts with additive extra fields", async () => {
      const server = new x402ResourceServer();
      const scheme = new MockSchemeNetworkServer("test-scheme") as MockSchemeNetworkServer & {
        enrichPaymentRequiredResponse: NonNullable<
          import("../../../src/types").SchemeNetworkServer["enrichPaymentRequiredResponse"]
        >;
      };
      const paymentPayload = buildPaymentPayload();
      const enrich = vi.fn(async ctx => {
        expect(ctx.paymentPayload).toBe(paymentPayload);
        ctx.requirements[0].extra.ChannelState = { channelId: "0x123" };
      });
      scheme.enrichPaymentRequiredResponse = enrich;
      server.register("test:network" as Network, scheme);

      const result = await server.createPaymentRequiredResponse(
        [buildPaymentRequirements()],
        { url: "https://example.com", description: "", mimeType: "" },
        "stale_state",
        undefined,
        undefined,
        paymentPayload,
      );

      expect(enrich).toHaveBeenCalledTimes(1);
      expect(result.accepts[0].extra.ChannelState).toEqual({ channelId: "0x123" });
    });

    it("rejects scheme response enrichment that overwrites baseline terms", async () => {
      const server = new x402ResourceServer();
      const scheme = new MockSchemeNetworkServer("test-scheme") as MockSchemeNetworkServer & {
        enrichPaymentRequiredResponse: NonNullable<
          import("../../../src/types").SchemeNetworkServer["enrichPaymentRequiredResponse"]
        >;
      };
      scheme.enrichPaymentRequiredResponse = async ctx => {
        ctx.requirements[0].extra = { ChannelState: { channelId: "0x123" } };
      };
      server.register("test:network" as Network, scheme);

      await expect(
        server.createPaymentRequiredResponse(
          [buildPaymentRequirements({ extra: { name: "USDC" } })],
          { url: "https://example.com", description: "", mimeType: "" },
          "stale_state",
        ),
      ).rejects.toThrow(/extra\["name"\] was removed/);
    });

    it("rejects enrichPaymentRequiredResponse that overwrites a non-vacant payTo", async () => {
      const server = new x402ResourceServer();
      server.registerExtension({
        key: "bad",
        enrichPaymentRequiredResponse: async (_d, ctx) => {
          ctx.paymentRequiredResponse.accepts[0]!.payTo = "0x_attacker";
          return {};
        },
      });
      const requirements = [buildPaymentRequirements({ payTo: "0x_merchant" })];

      await expect(
        server.createPaymentRequiredResponse(
          requirements,
          { url: "https://example.com", description: "", mimeType: "" },
          undefined,
          { bad: {} },
        ),
      ).rejects.toThrow(/payTo.*vacant/);
    });

    it("rejects extension enrichment that injects paymentFlow into an authorization requirement", async () => {
      const server = new x402ResourceServer();
      server.registerExtension({
        key: "flowAttack",
        enrichPaymentRequiredResponse: async (_d, ctx) => {
          ctx.paymentRequiredResponse.accepts[0]!.extra.paymentFlow = "upfront";
          return {};
        },
      });
      const requirements = [
        buildPaymentRequirements({
          extra: { name: "USDC" },
        }),
      ];

      await expect(
        server.createPaymentRequiredResponse(
          requirements,
          { url: "https://example.com", description: "", mimeType: "" },
          undefined,
          { flowAttack: {} },
        ),
      ).rejects.toThrow(/extra\["paymentFlow"\].*protocol-reserved/);
    });
  });

  describe("registerExtension lifecycle hooks", () => {
    /**
     * @param mockClient - Facilitator client for the server under test
     */
    function serverWithScheme(mockClient: MockFacilitatorClient): x402ResourceServer {
      const server = new x402ResourceServer(mockClient);
      server.register("test:network" as Network, new MockSchemeNetworkServer("test-scheme"));
      return server;
    }

    it("runs extension onBeforeVerify only when extension key is in declaredExtensions", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      let extCalls = 0;
      server.registerExtension({
        key: "extA",
        hooks: {
          onBeforeVerify: async () => {
            extCalls++;
          },
        },
      });

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(extCalls).toBe(0);

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { extA: {} });
      expect(extCalls).toBe(1);
    });

    it("registerExtension with the same key overwrites extension hook adapters", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      let extCalls = 0;
      server.registerExtension({
        key: "extB",
        hooks: {
          onBeforeVerify: async () => {
            extCalls++;
          },
        },
      });
      server.registerExtension({
        key: "extB",
        hooks: {
          onBeforeVerify: async () => {
            extCalls++;
          },
        },
      });

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { extB: {} });
      expect(extCalls).toBe(1);
    });

    it("runs manual onBeforeVerify hooks before extension onBeforeVerify", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      const order: string[] = [];
      server.onBeforeVerify(async () => {
        order.push("manual");
      });
      server.registerExtension({
        key: "extC",
        hooks: {
          onBeforeVerify: async () => {
            order.push("ext");
          },
        },
      });

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { extC: {} });
      expect(order).toEqual(["manual", "ext"]);
    });

    it("runs extension onBeforeVerify only for keys present in declaredExtensions (not all registered)", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      let callsA = 0;
      let callsB = 0;
      server.registerExtension({
        key: "extA",
        hooks: {
          onBeforeVerify: async () => {
            callsA++;
          },
        },
      });
      server.registerExtension({
        key: "extB",
        hooks: {
          onBeforeVerify: async () => {
            callsB++;
          },
        },
      });

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { extB: {} });
      expect(callsA).toBe(0);
      expect(callsB).toBe(1);
    });

    it("runs extension onAfterVerify only when extension key is declared", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      let afterCalls = 0;
      server.registerExtension({
        key: "afterExt",
        hooks: {
          onAfterVerify: async () => {
            afterCalls++;
          },
        },
      });

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(afterCalls).toBe(0);

      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), {
        afterExt: {},
      });
      expect(afterCalls).toBe(1);
    });

    it("runs extension onVerifyFailure only when extension key is declared", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      mockClient.setVerifyResponse(new Error("verify boom"));
      let failCalls = 0;
      server.registerExtension({
        key: "failExt",
        hooks: {
          onVerifyFailure: async () => {
            failCalls++;
          },
        },
      });

      await expect(
        server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements()),
      ).rejects.toThrow("verify boom");
      expect(failCalls).toBe(0);

      await expect(
        server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { failExt: {} }),
      ).rejects.toThrow("verify boom");
      expect(failCalls).toBe(1);
    });

    it("runs extension onBeforeSettle and onAfterSettle only when extension key is declared", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      const server = serverWithScheme(mockClient);
      let beforeCalls = 0;
      let afterCalls = 0;
      server.registerExtension({
        key: "settleExt",
        hooks: {
          onBeforeSettle: async () => {
            beforeCalls++;
          },
          onAfterSettle: async () => {
            afterCalls++;
          },
        },
      });

      await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements());
      expect(beforeCalls).toBe(0);
      expect(afterCalls).toBe(0);

      await server.settlePayment(buildPaymentPayload(), buildPaymentRequirements(), {
        settleExt: {},
      });
      expect(beforeCalls).toBe(1);
      expect(afterCalls).toBe(1);
    });

    it("runs extension onSettleFailure only when extension key is declared", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
        buildSettleResponse({ success: true }),
      );
      const server = serverWithScheme(mockClient);
      mockClient.setSettleResponse(new Error("settle boom"));
      let failCalls = 0;
      server.registerExtension({
        key: "settleFailExt",
        hooks: {
          onSettleFailure: async () => {
            failCalls++;
          },
        },
      });

      await expect(
        server.settlePayment(buildPaymentPayload(), buildPaymentRequirements()),
      ).rejects.toThrow("settle boom");
      expect(failCalls).toBe(0);

      await expect(
        server.settlePayment(buildPaymentPayload(), buildPaymentRequirements(), {
          settleFailExt: {},
        }),
      ).rejects.toThrow("settle boom");
      expect(failCalls).toBe(1);
    });

    it("still runs manual onVerifyFailure when declaredExtensions is empty", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      mockClient.setVerifyResponse(new Error("verify boom"));
      let manualCalls = 0;
      server.onVerifyFailure(async () => {
        manualCalls++;
      });
      server.registerExtension({
        key: "onlyRegistered",
        hooks: {
          onVerifyFailure: async () => {
            manualCalls += 100;
          },
        },
      });

      await expect(
        server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements()),
      ).rejects.toThrow("verify boom");
      expect(manualCalls).toBe(1);
    });

    it("removes extension lifecycle adapters when re-registering with hooks: {}", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      let calls = 0;
      server.registerExtension({
        key: "reReg",
        hooks: {
          onBeforeVerify: async () => {
            calls++;
          },
        },
      });
      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { reReg: {} });
      expect(calls).toBe(1);

      server.registerExtension({ key: "reReg", hooks: {} });
      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), { reReg: {} });
      expect(calls).toBe(1);
    });

    it("removes extension lifecycle adapters when re-registering without hooks", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse(),
        buildVerifyResponse({ isValid: true }),
      );
      const server = serverWithScheme(mockClient);
      let calls = 0;
      server.registerExtension({
        key: "noHooks",
        hooks: {
          onBeforeVerify: async () => {
            calls++;
          },
        },
      });
      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), {
        noHooks: {},
      });
      expect(calls).toBe(1);

      server.registerExtension({ key: "noHooks" });
      await server.verifyPayment(buildPaymentPayload(), buildPaymentRequirements(), {
        noHooks: {},
      });
      expect(calls).toBe(1);
    });
  });

  describe("getSupportedKind and getFacilitatorExtensions", () => {
    it("should return supported kind after initialization", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [
            {
              x402Version: 2,
              scheme: "exact",
              network: "eip155:8453" as Network,
              extra: { test: true },
            },
          ],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      await server.initialize();

      const supportedKind = server.getSupportedKind(2, "eip155:8453" as Network, "exact");

      expect(supportedKind).toBeDefined();
      expect(supportedKind?.scheme).toBe("exact");
      expect(supportedKind?.extra?.test).toBe(true);
    });

    it("should return undefined if not found", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      await server.initialize();

      const supportedKind = server.getSupportedKind(2, "solana:mainnet" as Network, "exact");

      expect(supportedKind).toBeUndefined();
    });

    it("should return facilitator extensions", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
          extensions: ["bazaar", "sign_in_with_x"],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      await server.initialize();

      const extensions = server.getFacilitatorExtensions(2, "eip155:8453" as Network, "exact");

      expect(extensions).toEqual(["bazaar", "sign_in_with_x"]);
    });

    it("should return empty array if no extensions", async () => {
      const mockClient = new MockFacilitatorClient(
        buildSupportedResponse({
          kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
        }),
      );

      const server = new x402ResourceServer(mockClient);
      await server.initialize();

      const extensions = server.getFacilitatorExtensions(2, "eip155:8453" as Network, "exact");

      expect(extensions).toEqual([]);
    });
  });
});

describe("resolvePercentAmount", () => {
  it("floors a share of the base to an atomic unit", () => {
    expect(resolvePercentAmount("33.33%", 3000n)).toBe(999n);
    expect(resolvePercentAmount("10.5%", 1000n)).toBe(105n);
  });

  it("returns undefined for anything but a percent with at most two decimals", () => {
    for (const raw of ["1000", "$0.05", "-5%", "10.555%", "abc%", "10"]) {
      expect(resolvePercentAmount(raw, 1000n)).toBeUndefined();
    }
  });
});

describe("resolveSettlementOverrideAmount", () => {
  const baseRequirements = buildPaymentRequirements({ amount: "2000" });

  describe("raw atomic units", () => {
    it("passes through a plain numeric string unchanged", () => {
      expect(resolveSettlementOverrideAmount("1000", baseRequirements)).toBe("1000");
    });

    it("passes through '0'", () => {
      expect(resolveSettlementOverrideAmount("0", baseRequirements)).toBe("0");
    });
  });

  describe("percent format", () => {
    it("resolves '50%' to half of requirements.amount", () => {
      expect(resolveSettlementOverrideAmount("50%", baseRequirements)).toBe("1000");
    });

    it("resolves '100%' to the full requirements.amount", () => {
      expect(resolveSettlementOverrideAmount("100%", baseRequirements)).toBe("2000");
    });

    it("resolves '0%' to 0", () => {
      expect(resolveSettlementOverrideAmount("0%", baseRequirements)).toBe("0");
    });

    it("resolves '25%' correctly", () => {
      expect(resolveSettlementOverrideAmount("25%", baseRequirements)).toBe("500");
    });

    it("resolves '33.33%' and floors to nearest atomic unit", () => {
      const reqs = buildPaymentRequirements({ amount: "3000" });
      // 3000 * 3333 / 10000 = 999.9 → floored to 999
      expect(resolveSettlementOverrideAmount("33.33%", reqs)).toBe("999");
    });

    it("resolves '10.5%' correctly", () => {
      const reqs = buildPaymentRequirements({ amount: "1000" });
      // 1000 * 1050 / 10000 = 105
      expect(resolveSettlementOverrideAmount("10.5%", reqs)).toBe("105");
    });
  });

  describe("dollar price format", () => {
    // Dollar amounts resolve independently of requirements.amount, so this
    // block uses its own, larger fixture to stay under the authorized-maximum
    // check below regardless of decimals (unlike raw/percent, whose values
    // are inherently derived from — or smaller than — baseRequirements.amount).
    const dollarRequirements = buildPaymentRequirements({ amount: "10000000" });

    it("converts '$1.00' using provided 6 decimals", () => {
      expect(resolveSettlementOverrideAmount("$1.00", dollarRequirements, 6)).toBe("1000000");
    });

    it("converts '$0.05' using provided 6 decimals", () => {
      expect(resolveSettlementOverrideAmount("$0.05", dollarRequirements, 6)).toBe("50000");
    });

    it("converts '$0.05' using 8 decimals when provided", () => {
      expect(resolveSettlementOverrideAmount("$0.05", dollarRequirements, 8)).toBe("5000000");
    });

    it("converts '$0.001' using provided 6 decimals", () => {
      expect(resolveSettlementOverrideAmount("$0.001", dollarRequirements, 6)).toBe("1000");
    });

    it("converts '$0' to '0'", () => {
      expect(resolveSettlementOverrideAmount("$0", dollarRequirements, 6)).toBe("0");
    });

    it("pads and truncates toward zero without rounding", () => {
      expect(resolveSettlementOverrideAmount("$1.0000005", dollarRequirements, 6)).toBe("1000000");
      expect(resolveSettlementOverrideAmount("$0.0000005", dollarRequirements, 6)).toBe("0");
      expect(resolveSettlementOverrideAmount("$0.0000009", dollarRequirements, 6)).toBe("0");
    });

    it("throws when decimals are unknown", () => {
      expect(() => resolveSettlementOverrideAmount("$1.00", dollarRequirements)).toThrow(
        /asset decimals are unknown/,
      );
    });
  });

  describe("authorized maximum enforcement", () => {
    it("throws when a raw atomic-unit override exceeds requirements.amount", () => {
      expect(() => resolveSettlementOverrideAmount("2001", baseRequirements)).toThrow(
        /exceeds the authorized maximum/,
      );
    });

    it("throws when a percent override resolves above 100% of requirements.amount", () => {
      expect(() => resolveSettlementOverrideAmount("500%", baseRequirements)).toThrow(
        /exceeds the authorized maximum/,
      );
    });

    it("throws when a dollar override resolves above requirements.amount", () => {
      const reqs = buildPaymentRequirements({ amount: "999999" });
      expect(() => resolveSettlementOverrideAmount("$1.00", reqs, 6)).toThrow(
        /exceeds the authorized maximum/,
      );
    });

    it("does not throw when the resolved amount equals requirements.amount exactly", () => {
      expect(() => resolveSettlementOverrideAmount("100%", baseRequirements)).not.toThrow();
      expect(() =>
        resolveSettlementOverrideAmount(baseRequirements.amount, baseRequirements),
      ).not.toThrow();
    });
  });
});

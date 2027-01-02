/**
 * Tests for the Authorization Evidence Extension
 */
import { describe, it, expect } from "vitest";
import {
  AUTHORIZATION_EVIDENCE,
  AUTHORIZATION_EVIDENCE_PROFILE,
  AuthorizationEvidenceClientExtension,
  buildEvidenceVerifierRequest,
  createAuthorizationEvidenceResourceServerExtension,
  createCommandVerifier,
  defaultExtractPaymentBinding,
  createInMemoryNonceStore,
  decideAuthorizationEvidence,
  declareAuthorizationEvidenceExtension,
  denialReason,
  mintChallengeNonce,
  runEvcVerifier,
  validateChallengeNonce,
} from "../src/authorization-evidence";
import type {
  AuthorizationEvidenceServerOptions,
  AuthorizationEvidenceVerifier,
  EvcDecision,
  EvcNonceEntry,
  PaymentRequirementLike,
} from "../src/authorization-evidence";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";

const CLIENT_ACCEPTED: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "25000000",
  payTo: "api.merchant.example",
  maxTimeoutSeconds: 60,
  extra: {},
};

const CLIENT_PAYLOAD: PaymentPayload = {
  x402Version: 2,
  accepted: CLIENT_ACCEPTED,
  payload: {},
};

const CLIENT_PAYMENT_REQUIRED: PaymentRequired = {
  x402Version: 2,
  resource: { url: "https://api.merchant.example/api/report" },
  accepts: [CLIENT_ACCEPTED],
};

const REQUIREMENT: PaymentRequirementLike = {
  network: "base-sepolia",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "25000000",
  payTo: "api.merchant.example",
};

/**
 * Build a stub verifier returning a fixed decision.
 *
 * @param decision - The decision every verify call returns
 * @returns A verifier usable in server options
 */
function stubVerifier(decision: EvcDecision): AuthorizationEvidenceVerifier {
  return { verify: async () => decision };
}

/**
 * Build server options around a stub verifier with a pinned clock.
 *
 * @param decision - The stub verifier's fixed decision
 * @returns Options for decideAuthorizationEvidence and the server factory
 */
function stubOptions(decision: EvcDecision): AuthorizationEvidenceServerOptions {
  return {
    audience: "api.merchant.example",
    verifier: stubVerifier(decision),
    now: () => 1_000_000,
  };
}

/**
 * Build a verifier command that prints one fixed stdout and exits 0.
 *
 * @param stdout - The exact stdout the verifier writes
 * @returns argv for runEvcVerifier
 */
function scriptedVerifier(stdout: string): string[] {
  return ["node", "-e", `process.stdout.write(${JSON.stringify(stdout)})`];
}

/**
 * Build a verifier command that leaves a descendant holding its stdout pipe
 * open for `holdMs`, the shape a wrapper such as `sh -c` or `npx` can produce.
 *
 * @param stdout - Bytes the verifier itself writes before idling
 * @param holdMs - How long the verifier and its descendant stay alive
 * @param escapeGroup - Put the descendant in its own process group, out of a group kill's reach
 * @returns argv for runEvcVerifier
 */
function pipeHoldingVerifier(stdout: string, holdMs: number, escapeGroup = false): string[] {
  const script = [
    `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, ${holdMs})"], { stdio: "inherit", detached: ${escapeGroup} });`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `setTimeout(() => {}, ${holdMs});`,
  ].join("");
  return ["node", "-e", script];
}

describe("Authorization Evidence Extension", () => {
  describe("constants", () => {
    it("should expose the extension key", () => {
      expect(AUTHORIZATION_EVIDENCE).toBe("authorization-evidence");
      expect(AUTHORIZATION_EVIDENCE_PROFILE).toBe("authorization-evidence/0");
    });
  });

  describe("declareAuthorizationEvidenceExtension", () => {
    it("should return a keyed { info, schema } declaration", () => {
      const declared = declareAuthorizationEvidenceExtension();
      const declaration = declared[AUTHORIZATION_EVIDENCE];
      expect(declaration.info.profile).toBe(AUTHORIZATION_EVIDENCE_PROFILE);
      expect(declaration.schema).toBeDefined();
    });

    it("should reject a non-positive challenge lifetime", () => {
      expect(() => declareAuthorizationEvidenceExtension({ challengeTtlSeconds: 0 })).toThrow(
        /challengeTtlSeconds/,
      );
    });
  });

  describe("createAuthorizationEvidenceResourceServerExtension", () => {
    it("should expose the key and dynamic challenge fields", () => {
      const extension = createAuthorizationEvidenceResourceServerExtension(
        stubOptions({ decision: "allow" }),
      );
      expect(extension.key).toBe(AUTHORIZATION_EVIDENCE);
      expect(extension.dynamicInfoFields).toEqual(["nonce", "expiresAt"]);
      expect(extension.hooks?.onBeforeVerify).toBeTypeOf("function");
    });

    it("should reject an empty audience", () => {
      expect(() =>
        createAuthorizationEvidenceResourceServerExtension({
          audience: "",
          verifier: stubVerifier({ decision: "allow" }),
        }),
      ).toThrow(/audience/);
    });

    it("should mint a fresh signed challenge per PaymentRequired response", async () => {
      const extension = createAuthorizationEvidenceResourceServerExtension(
        stubOptions({ decision: "allow" }),
      );
      const declaration = declareAuthorizationEvidenceExtension()[AUTHORIZATION_EVIDENCE];
      const first = (await extension.enrichPaymentRequiredResponse!(declaration, {} as never)) as {
        info: { nonce: string; expiresAt: number };
      };
      const second = (await extension.enrichPaymentRequiredResponse!(declaration, {} as never)) as {
        info: { nonce: string; expiresAt: number };
      };
      expect(first.info.nonce).not.toBe(second.info.nonce);
      expect(first.info.expiresAt).toBe(1_000_000 + 300);
    });
  });

  describe("challenge nonces", () => {
    it("should round-trip a minted nonce", () => {
      const nonce = mintChallengeNonce("secret", 2_000_000);
      const challenge = validateChallengeNonce("secret", nonce, 1_000_000);
      expect(challenge).toEqual({ nonce, expiresAt: 2_000_000 });
    });

    it("should reject a tampered expiry", () => {
      const nonce = mintChallengeNonce("secret", 2_000_000);
      const tampered = nonce.replace(".2000000.", ".9000000.");
      expect(validateChallengeNonce("secret", tampered, 1_000_000)).toBeUndefined();
    });

    it.each([
      ["an uppercase MAC", (mac: string) => mac.toUpperCase()],
      ["a MAC with trailing non-hex bytes", (mac: string) => `${mac}zz`],
      ["a MAC with trailing hex bytes", (mac: string) => `${mac}00`],
    ])("should reject a re-encoding of a valid challenge: %s", (_label, mutate) => {
      const nonce = mintChallengeNonce("secret", 2_000_000);
      const parts = nonce.split(".");
      const variant = [parts[0], parts[1], parts[2], mutate(parts[3])].join(".");
      expect(variant).not.toBe(nonce);
      expect(validateChallengeNonce("secret", variant, 1_000_000)).toBeUndefined();
    });

    it("should reject a stale challenge", () => {
      const nonce = mintChallengeNonce("secret", 2_000_000);
      expect(validateChallengeNonce("secret", nonce, 2_000_001)).toBeUndefined();
    });
  });

  describe("decideAuthorizationEvidence", () => {
    it("should allow when host checks and the verifier both pass", async () => {
      const options = stubOptions({ decision: "allow" });
      const decision = await decideAuthorizationEvidence(
        "evidence",
        REQUIREMENT,
        { nonce: "n1", expiresAt: 1_000_100 },
        "/api/report",
        options,
        createInMemoryNonceStore(() => 1_000_000),
      );
      expect(decision).toEqual({ decision: "allow" });
    });

    it("should deny request_mismatch before the verifier when the payee is not covered", async () => {
      const options = stubOptions({ decision: "allow" });
      const decision = await decideAuthorizationEvidence(
        "evidence",
        { ...REQUIREMENT, payTo: "api.other.example" },
        { nonce: "n1", expiresAt: 1_000_100 },
        "/api/report",
        options,
        createInMemoryNonceStore(() => 1_000_000),
      );
      expect(decision).toEqual({ decision: "deny", code: "request_mismatch" });
    });

    it("should deny nonce_replayed on challenge reuse", async () => {
      const options = stubOptions({ decision: "allow" });
      const store = createInMemoryNonceStore(() => 1_000_000);
      const challenge = { nonce: "n1", expiresAt: 1_000_100 };
      await decideAuthorizationEvidence(
        "evidence",
        REQUIREMENT,
        challenge,
        "/api/report",
        options,
        store,
      );
      const replay = await decideAuthorizationEvidence(
        "evidence",
        REQUIREMENT,
        challenge,
        "/api/report",
        options,
        store,
      );
      expect(replay).toEqual({ decision: "deny", code: "nonce_replayed" });
    });

    it("should relay a verifier deny code unchanged", async () => {
      const options = stubOptions({ decision: "deny", code: "scope_exceeded" });
      const decision = await decideAuthorizationEvidence(
        "evidence",
        REQUIREMENT,
        { nonce: "n1", expiresAt: 1_000_100 },
        "/api/report",
        options,
        createInMemoryNonceStore(() => 1_000_000),
      );
      expect(decision).toEqual({ decision: "deny", code: "scope_exceeded" });
    });
  });

  describe("buildEvidenceVerifierRequest", () => {
    it("should carry the x402 context as an envelope extension member", () => {
      const request = buildEvidenceVerifierRequest(
        "bundle-bytes",
        REQUIREMENT,
        { nonce: "n1", expiresAt: 1_000_100 },
        "/api/report",
        stubOptions({ decision: "allow" }),
      ) as Record<string, unknown>;
      expect(request.version).toBe(1);
      expect(request.bundle).toBe("bundle-bytes");
      expect(request.x402_evc).toMatchObject({
        payee: REQUIREMENT.payTo,
        nonce: "n1",
        amount: REQUIREMENT.amount,
      });
      expect((request.request as { granted_capabilities: string[] }).granted_capabilities).toEqual([
        "mpp:financial:small",
      ]);
    });
  });

  describe("buildEvidenceVerifierRequest resource", () => {
    it.each([
      ["undefined", undefined],
      ["an empty string", ""],
    ])("should omit x402_evc.resource for %s", (_label, resource) => {
      const request = buildEvidenceVerifierRequest(
        "bundle-bytes",
        REQUIREMENT,
        { nonce: "n1", expiresAt: 1_000_100 },
        resource,
        stubOptions({ decision: "allow" }),
      ) as { x402_evc: Record<string, unknown> };
      expect("resource" in request.x402_evc).toBe(false);
    });
  });

  describe("runEvcVerifier", () => {
    it("should relay a schema-valid deny", async () => {
      const decision = await runEvcVerifier("{}", {
        command: scriptedVerifier(
          JSON.stringify({ verdict: "deny", code: "expired", message: "stale" }),
        ),
      });
      expect(decision).toEqual({ decision: "deny", code: "expired" });
    });

    it("should fail closed on an out-of-registry deny code", async () => {
      const decision = await runEvcVerifier("{}", {
        command: scriptedVerifier(
          JSON.stringify({ verdict: "deny", code: "made_up_code", message: "x" }),
        ),
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "schema_invalid" });
    });

    it("should fail closed on a multi-object stdout stream", async () => {
      const decision = await runEvcVerifier("{}", {
        command: scriptedVerifier('{"verdict":"allow"}{"verdict":"allow"}'),
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "multiple_objects" });
    });

    it("should enforce the stdout bound and fail closed", async () => {
      const decision = await runEvcVerifier("{}", {
        command: scriptedVerifier("x".repeat(2048)),
        maxStdoutBytes: 1024,
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "oversize_stdout" });
    });

    it("should fail closed when kind is not a string", async () => {
      const decision = await runEvcVerifier("{}", {
        command: scriptedVerifier(JSON.stringify({ verdict: "allow", kind: ["classical"] })),
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "schema_invalid" });
    });

    it("should settle the timeout even when a descendant holds stdout open", async () => {
      const started = Date.now();
      const decision = await runEvcVerifier("{}", {
        command: pipeHoldingVerifier("", 4000),
        timeoutMs: 300,
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "timeout" });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("should settle the timeout when the descendant is outside the verifier's process group", async () => {
      const started = Date.now();
      const decision = await runEvcVerifier("{}", {
        command: pipeHoldingVerifier("", 2500, true),
        timeoutMs: 300,
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "timeout" });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("should settle the stdout bound even when a descendant holds stdout open", async () => {
      const started = Date.now();
      const decision = await runEvcVerifier("{}", {
        command: pipeHoldingVerifier("x".repeat(2048), 4000),
        maxStdoutBytes: 1024,
      });
      expect(decision).toEqual({ decision: "deny", failureClass: "oversize_stdout" });
      expect(Date.now() - started).toBeLessThan(2000);
    });
  });

  describe("denialReason", () => {
    it("should render relayed codes and failure classes distinctly", () => {
      expect(denialReason({ decision: "deny", code: "expired" })).toBe(
        "authorization_evidence_denied: expired",
      );
      expect(denialReason({ decision: "deny", failureClass: "timeout" })).toBe(
        "authorization_evidence_denied: verifier_timeout",
      );
    });
  });

  describe("AuthorizationEvidenceClientExtension", () => {
    it("should echo advertised info and attach the evidence", async () => {
      const extension = new AuthorizationEvidenceClientExtension(async () => "presentation");
      const enriched = await extension.enrichPaymentPayload(
        { ...CLIENT_PAYLOAD, extensions: {} },
        {
          ...CLIENT_PAYMENT_REQUIRED,
          extensions: {
            [AUTHORIZATION_EVIDENCE]: {
              info: { profile: AUTHORIZATION_EVIDENCE_PROFILE, nonce: "n1", expiresAt: 5 },
            },
          },
        },
      );
      expect(enriched.extensions?.[AUTHORIZATION_EVIDENCE]).toEqual({
        info: {
          profile: AUTHORIZATION_EVIDENCE_PROFILE,
          nonce: "n1",
          expiresAt: 5,
          evidence: "presentation",
        },
      });
    });

    it("should leave routes without the extension untouched", async () => {
      const extension = new AuthorizationEvidenceClientExtension(async () => "presentation");
      const payload: PaymentPayload = { ...CLIENT_PAYLOAD, extensions: {} };
      const enriched = await extension.enrichPaymentPayload(payload, CLIENT_PAYMENT_REQUIRED);
      expect(enriched).toBe(payload);
    });
  });

  describe("fail-closed hook wrapper", () => {
    it("should abort instead of throwing when the verifier itself throws", async () => {
      const extension = createAuthorizationEvidenceResourceServerExtension({
        audience: "api.merchant.example",
        verifier: {
          verify: async () => {
            throw new Error("adapter exploded");
          },
        },
        now: () => 1_000_000,
        challengeSecret: "secret",
      });
      const nonce = mintChallengeNonce("secret", 1_000_100);
      const context = {
        paymentPayload: {
          x402Version: 2,
          resource: { url: "https://api.merchant.example/api/report" },
          extensions: {
            [AUTHORIZATION_EVIDENCE]: { info: { nonce, evidence: "presentation" } },
          },
        },
        requirements: REQUIREMENT,
        declaredExtensions: {},
      };
      const result = await extension.hooks!.onBeforeVerify!({}, context as never);
      expect(result).toEqual({
        skip: true,
        result: {
          isValid: false,
          invalidReason: "authorization_evidence_denied: internal_error",
        },
      });
    });
  });

  describe("gate runs once per payment across beforeVerify and afterVerify", () => {
    /**
     * Build an extension over a counting allow verifier plus one payment context.
     *
     * @returns The hooks, a fresh context, and the verifier call counter
     */
    function harness(): {
      hooks: NonNullable<
        ReturnType<typeof createAuthorizationEvidenceResourceServerExtension>["hooks"]
      >;
      context: {
        paymentPayload: object;
        requirements: PaymentRequirementLike;
        declaredExtensions: Record<string, unknown>;
      };
      calls: () => number;
    } {
      let calls = 0;
      const extension = createAuthorizationEvidenceResourceServerExtension({
        audience: "api.merchant.example",
        verifier: {
          verify: async () => {
            calls++;
            return { decision: "allow" };
          },
        },
        now: () => 1_000_000,
        challengeSecret: "secret",
      });
      const nonce = mintChallengeNonce("secret", 1_000_100);
      const context = {
        paymentPayload: {
          x402Version: 2,
          extensions: {
            [AUTHORIZATION_EVIDENCE]: { info: { nonce, evidence: "presentation" } },
          },
        },
        requirements: { ...REQUIREMENT },
        declaredExtensions: {},
      };
      return { hooks: extension.hooks!, context, calls: () => calls };
    }
    const VALID = { isValid: true, payer: "payer" };
    const REPLAYED = { abort: true, reason: "authorization_evidence_denied: nonce_replayed" };

    it("should not gate again in afterVerify after beforeVerify allowed", async () => {
      const { hooks, context, calls } = harness();
      expect(await hooks.onBeforeVerify!({}, context as never)).toBeUndefined();
      expect(
        await hooks.onAfterVerify!({}, { ...context, result: VALID } as never),
      ).toBeUndefined();
      expect(calls()).toBe(1);
    });

    it("should gate in afterVerify when beforeVerify never ran", async () => {
      const { hooks, context, calls } = harness();
      expect(
        await hooks.onAfterVerify!({}, { ...context, result: VALID } as never),
      ).toBeUndefined();
      expect(calls()).toBe(1);
    });

    it("should keep the allow when the verification is recovered after a failure", async () => {
      const { hooks, context, calls } = harness();
      await hooks.onBeforeVerify!({}, context as never);
      // Core hands failure hooks a spread copy, then runs afterVerify from
      // the original context once another hook recovers a valid result.
      const failureContext = { ...context, error: new Error("facilitator down") };
      expect(failureContext).not.toBe(context);
      expect(
        await hooks.onAfterVerify!({}, { ...context, result: VALID } as never),
      ).toBeUndefined();
      expect(calls()).toBe(1);
    });

    it("should gate a later verification of the same payload and requirements objects", async () => {
      const { hooks, context } = harness();
      // First verification: allowed, and afterVerify never runs (an upfront
      // or escrow payment flow returns before facilitator verification).
      expect(await hooks.onBeforeVerify!({}, context as never)).toBeUndefined();
      // Second verification of the very same objects, reached through a skip:
      // core builds a new context, so the earlier allow must not carry over.
      const second = {
        paymentPayload: context.paymentPayload,
        requirements: context.requirements,
        declaredExtensions: context.declaredExtensions,
        result: VALID,
      };
      expect(await hooks.onAfterVerify!({}, second as never)).toEqual(REPLAYED);
    });

    it("should gate afterVerify when beforeVerify denied the same objects earlier", async () => {
      const { hooks, context } = harness();
      const bare = { ...context, paymentPayload: { x402Version: 2 } };
      expect(await hooks.onBeforeVerify!({}, bare as never)).toEqual({
        skip: true,
        result: { isValid: false, invalidReason: "authorization_evidence_required" },
      });
      const second = {
        paymentPayload: bare.paymentPayload,
        requirements: bare.requirements,
        declaredExtensions: bare.declaredExtensions,
        result: VALID,
      };
      expect(await hooks.onAfterVerify!({}, second as never)).toEqual({
        abort: true,
        reason: "authorization_evidence_required",
      });
    });

    it("should not gate an invalid result in afterVerify", async () => {
      const { hooks, context, calls } = harness();
      expect(
        await hooks.onAfterVerify!({}, { ...context, result: { isValid: false } } as never),
      ).toBeUndefined();
      expect(calls()).toBe(0);
    });
  });

  describe("x402_evc.resource", () => {
    /**
     * Run the hook once against a payload and capture the verifier request.
     *
     * @param resource - The payload's `resource` member, or undefined to omit it
     * @returns The `x402_evc` member the verifier received
     */
    async function evcContextFor(resource: unknown): Promise<Record<string, unknown>> {
      let seen: unknown;
      const extension = createAuthorizationEvidenceResourceServerExtension({
        audience: "api.merchant.example",
        verifier: {
          verify: async request => {
            seen = request;
            return { decision: "allow" };
          },
        },
        now: () => 1_000_000,
        challengeSecret: "secret",
      });
      const nonce = mintChallengeNonce("secret", 1_000_100);
      const context = {
        paymentPayload: {
          x402Version: 2,
          ...(resource !== undefined ? { resource } : {}),
          extensions: {
            [AUTHORIZATION_EVIDENCE]: { info: { nonce, evidence: "presentation" } },
          },
        },
        requirements: REQUIREMENT,
        declaredExtensions: {},
      };
      const result = await extension.hooks!.onBeforeVerify!({}, context as never);
      expect(result).toBeUndefined();
      return (seen as { x402_evc: Record<string, unknown> }).x402_evc;
    }

    it("should carry the v2 ResourceInfo url", async () => {
      const evc = await evcContextFor({
        url: "https://api.merchant.example/api/report",
        description: "Report",
        mimeType: "application/json",
      });
      expect(evc.resource).toBe("https://api.merchant.example/api/report");
    });

    it.each([
      ["an absent resource", undefined],
      ["a resource without a url", { description: "Report" }],
      ["an empty url", { url: "" }],
      ["a non-string url", { url: 42 }],
      ["a bare string resource", "/api/report"],
    ])("should omit the member for %s", async (_label, resource) => {
      const evc = await evcContextFor(resource);
      expect("resource" in evc).toBe(false);
    });
  });

  describe("createCommandVerifier", () => {
    it("should reject an empty command", () => {
      expect(() => createCommandVerifier({ command: [] })).toThrow(/verifier command/);
    });

    const HOST_MODE_ALLOW = JSON.stringify({
      verdict: "allow",
      consume_nonces: [
        { issuer_key: "issuer-a", nonce: "n-1", retain_until: 1_000_100 },
        { issuer_key: "issuer-b", nonce: "n-2", retain_until: 1_000_900 },
      ],
    });

    it("should allow a host-nonce-mode verdict once the callback reserves the nonces", async () => {
      const seen: EvcNonceEntry[][] = [];
      const verifier = createCommandVerifier({
        command: scriptedVerifier(HOST_MODE_ALLOW),
        reserveNonces: entries => {
          seen.push(entries);
          return true;
        },
      });
      expect(await verifier.verify({})).toEqual({ decision: "allow" });
      expect(seen).toEqual([
        [
          { issuer_key: "issuer-a", nonce: "n-1", retain_until: 1_000_100 },
          { issuer_key: "issuer-b", nonce: "n-2", retain_until: 1_000_900 },
        ],
      ]);
    });

    it("should deny replay when a host-nonce-mode verdict arrives with no callback", async () => {
      const verifier = createCommandVerifier({ command: scriptedVerifier(HOST_MODE_ALLOW) });
      expect(await verifier.verify({})).toEqual({ decision: "deny", failureClass: "replay" });
    });

    it("should deny replay when the callback reports a nonce as already seen", async () => {
      const verifier = createCommandVerifier({
        command: scriptedVerifier(HOST_MODE_ALLOW),
        reserveNonces: async () => false,
      });
      expect(await verifier.verify({})).toEqual({ decision: "deny", failureClass: "replay" });
    });

    it("should deny replay when the callback throws", async () => {
      const verifier = createCommandVerifier({
        command: scriptedVerifier(HOST_MODE_ALLOW),
        reserveNonces: async () => {
          throw new Error("store unavailable");
        },
      });
      expect(await verifier.verify({})).toEqual({ decision: "deny", failureClass: "replay" });
    });

    it("should not apply the verifier timeout to a reservation that outlasts it", async () => {
      const verifier = createCommandVerifier({
        command: scriptedVerifier(HOST_MODE_ALLOW),
        timeoutMs: 1500,
        reserveNonces: () => new Promise(resolve => setTimeout(() => resolve(true), 2000)),
      });
      expect(await verifier.verify({})).toEqual({ decision: "allow" });
    });

    it("should honor reserveNonces when runEvcVerifier is called directly", async () => {
      const decision = await runEvcVerifier(
        {},
        { command: scriptedVerifier(HOST_MODE_ALLOW), reserveNonces: () => true },
      );
      expect(decision).toEqual({ decision: "allow" });
    });

    it("should not call the callback for a verdict without consume_nonces", async () => {
      let called = false;
      const verifier = createCommandVerifier({
        command: scriptedVerifier(JSON.stringify({ verdict: "allow" })),
        reserveNonces: () => {
          called = true;
          return true;
        },
      });
      expect(await verifier.verify({})).toEqual({ decision: "allow" });
      expect(called).toBe(false);
    });
  });
});

describe("payment binding inputs (§19-style carriage)", () => {
  const baseRequirement = {
    network: "base-sepolia",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    amount: "10000",
    payTo: "0xPayee",
  };
  const challenge = { nonce: "v0.9999999999.aa.bb", expiresAt: 9999999999 };

  it("extracts scheme from accepted.scheme, the authorization nonce slot, and payment-identifier id", () => {
    const out = defaultExtractPaymentBinding({
      accepted: { scheme: "exact" },
      payload: { authorization: { nonce: "0xdeadbeef" } },
      extensions: { "payment-identifier": { info: { id: "pay_123" } } },
    });
    expect(out).toEqual({ scheme: "exact", binding_slot: "0xdeadbeef", payment_id: "pay_123" });
  });

  it("ignores a stray top-level scheme (v2 carries it on accepted)", () => {
    const out = defaultExtractPaymentBinding({
      scheme: "not-the-real-one",
      accepted: { scheme: "exact" },
      payload: { authorization: { nonce: "0xdeadbeef" } },
    });
    expect(out).toEqual({ scheme: "exact", binding_slot: "0xdeadbeef" });
    const topOnly = defaultExtractPaymentBinding({
      scheme: "top-level-only",
      payload: { authorization: { nonce: "0xdeadbeef" } },
    });
    expect(topOnly).toEqual({ binding_slot: "0xdeadbeef" });
  });

  it("returns undefined when the payload carries no binding inputs", () => {
    expect(defaultExtractPaymentBinding({})).toBeUndefined();
    expect(defaultExtractPaymentBinding(null)).toBeUndefined();
    expect(defaultExtractPaymentBinding("nope")).toBeUndefined();
  });

  it("ignores non-string and empty binding fields instead of carrying them", () => {
    const out = defaultExtractPaymentBinding({
      accepted: { scheme: 42 },
      payload: { authorization: { nonce: "" } },
      extensions: { "payment-identifier": { info: { id: { nested: true } } } },
    });
    expect(out).toBeUndefined();
  });

  it("includes x402_evc.payment only when inputs exist", () => {
    const options: AuthorizationEvidenceServerOptions = {
      audience: "api.merchant.example",
      verifier: { verify: async () => ({ decision: "allow" }) },
    };
    const withPayment = buildEvidenceVerifierRequest(
      "evidence",
      baseRequirement,
      challenge,
      "https://r.example/x",
      options,
      { scheme: "exact", binding_slot: "0xdeadbeef" },
    ) as { x402_evc: Record<string, unknown> };
    expect(withPayment.x402_evc.payment).toEqual({ scheme: "exact", binding_slot: "0xdeadbeef" });

    const without = buildEvidenceVerifierRequest(
      "evidence",
      baseRequirement,
      challenge,
      "https://r.example/x",
      options,
    ) as { x402_evc: Record<string, unknown> };
    expect("payment" in without.x402_evc).toBe(false);
  });
});

describe("§19 authority-binding fixture cross-check (pinned, from x402#3220)", () => {
  // Pinned deterministic fixture supplied by the authority-extension author
  // (Model A / §7): B = SHA-256("x402-mandate-binding/1\n" || UTF8(mandateDigest
  // + "\n" + paymentId)), where mandateDigest carries its "sha256:" prefix.
  // This extension does NOT derive the binding; the derivation here exists
  // only to prove the fixture is internally consistent and that the carriage
  // layer transports each scheme's slot value verbatim.
  const MANDATE_DIGEST = "sha256:445fed871d7c43d2b775e68124103c77646fc0f096fb42c9ea3d9f00c960ca05";
  const PAYMENT_ID = "pay-001";
  const RAW_B = "5aa71c23c84e6763bdb31a473f1981fd37ccf93945205b77eb84e0c271c1e74b";
  const SLOT_EIP3009 = `0x${RAW_B}`;
  const SLOT_PERMIT2 =
    "41003414045902520435980278564259620301945597019592807630744813971199613855563";
  const SLOT_XRPL = RAW_B.toUpperCase();

  it("re-derives the pinned binding value from the §7 formula", async () => {
    const { createHash } = await import("node:crypto");
    const preimage = Buffer.concat([
      Buffer.from("x402-mandate-binding/1\n", "utf8"),
      Buffer.from(`${MANDATE_DIGEST}\n${PAYMENT_ID}`, "utf8"),
    ]);
    const b = createHash("sha256").update(preimage).digest("hex");
    expect(b).toBe(RAW_B);
    expect(BigInt(`0x${b}`).toString(10)).toBe(SLOT_PERMIT2);
    expect(b.toUpperCase()).toBe(SLOT_XRPL);
  });

  it.each([
    ["eip3009-style scheme slot", SLOT_EIP3009],
    ["permit2-style decimal slot", SLOT_PERMIT2],
    ["xrpl-style uppercase slot", SLOT_XRPL],
  ])("carries the %s verbatim into x402_evc.payment", (_label, slot) => {
    const extracted = defaultExtractPaymentBinding({
      accepted: { scheme: "exact" },
      payload: { authorization: { nonce: slot } },
      extensions: { "payment-identifier": { info: { id: PAYMENT_ID } } },
    });
    expect(extracted).toEqual({ scheme: "exact", binding_slot: slot, payment_id: PAYMENT_ID });
    const request = buildEvidenceVerifierRequest(
      "opaque-evidence",
      { network: "base-sepolia", asset: "0xAsset", amount: "10000", payTo: "0xPayee" },
      { nonce: "v0.9999999999.aa.bb", expiresAt: 9999999999 },
      "https://r.example/x",
      {
        audience: "api.merchant.example",
        verifier: { verify: async () => ({ decision: "allow" }) },
      },
      extracted,
    ) as { x402_evc: { payment?: { binding_slot?: string; payment_id?: string } } };
    expect(request.x402_evc.payment?.binding_slot).toBe(slot);
    expect(request.x402_evc.payment?.payment_id).toBe(PAYMENT_ID);
  });
});

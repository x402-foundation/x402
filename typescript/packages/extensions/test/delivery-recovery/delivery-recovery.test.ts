import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import {
  buildPaymentPayload,
  computeRequestBinding,
  evaluateRecordedRun,
  loadVectorPack,
  prefixedSha256,
  runAdapter,
  runReferenceSimulation,
  validateVectorPack,
  type DeclaredProfileSelection,
  type DeliveryRecoveryAdapter,
  type RecordedRunObservations,
  type V602ProfileId,
  type V605ProfileId,
  type V606ProfileId,
} from "./evaluator";
import {
  PAYMENT_IDENTIFIER,
  extractPaymentIdentifier,
  validatePaymentIdentifier,
} from "../../src/payment-identifier";

const HERE = dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = resolve(HERE, "vectors.json");
const CLI_PATH = resolve(HERE, "cli.ts");

const DEFAULT_DECLARED: DeclaredProfileSelection = {
  v602: "strict-conflict",
  v605: "conflict-409-dual-timing",
  v606: "opaque-404",
  bindOptionalProfileFields: true,
};

/**
 * Clones recorded observations for isolated negative-control mutations.
 *
 * @param obs - Recorded baseline observations.
 * @returns Deep copy of `obs`.
 */
function cloneObservations(obs: RecordedRunObservations): RecordedRunObservations {
  return structuredClone(obs);
}

describe("Payment-Identifier Delivery Recovery Conformance Vectors (V6-01 to V6-06)", () => {
  const pack = loadVectorPack(VECTORS_PATH);

  describe("Fixture Validation & x402 v2 Payload Fidelity (A1-A2, B1-B5)", () => {
    it("preserves identical serialized PaymentPayload on V6-01 retries and isolates V6-02 fresh authorization", () => {
      expect(validateVectorPack(pack)).toEqual([]);

      const v601 = pack.cases["V6-01"];
      const initialPayload = buildPaymentPayload(v601.initial);
      expect(validatePaymentIdentifier(initialPayload.extensions?.[PAYMENT_IDENTIFIER]).valid).toBe(
        true,
      );
      expect(extractPaymentIdentifier(initialPayload)).toBe(v601.initial.paymentId);
      expect(v601.retries).toHaveLength(2);
      for (const retry of v601.retries) {
        expect(isDeepStrictEqual(initialPayload, buildPaymentPayload(retry))).toBe(true);
      }

      const v602 = pack.cases["V6-02"];
      const origPayload = structuredClone(buildPaymentPayload(v602.initial));
      const freshPayload = structuredClone(buildPaymentPayload(v602.freshAuthEntitled));
      expect(origPayload.payload.authorizationDigest).not.toBe(
        freshPayload.payload.authorizationDigest,
      );
      freshPayload.payload.authorizationDigest = origPayload.payload.authorizationDigest;
      expect(isDeepStrictEqual(origPayload, freshPayload)).toBe(true);
    });

    it("rejects missing retries, missing mutations, multi-field mutations, missing probes, and missing stale digest", () => {
      const noRetries = structuredClone(pack);
      noRetries.cases["V6-01"].retries = [];
      expect(validateVectorPack(noRetries).length).toBeGreaterThan(0);

      const noMutations = structuredClone(pack);
      noMutations.cases["V6-04"].mutations = [];
      expect(validateVectorPack(noMutations).length).toBeGreaterThan(0);

      const multiField = structuredClone(pack);
      const amt = multiField.cases["V6-04"].mutations.find(m => m.mutatedField === "amount")!;
      amt.binding.path = "/different-path";
      expect(validateVectorPack(multiField).some(e => e.includes("must change only amount"))).toBe(
        true,
      );

      const noProbes = structuredClone(pack);
      noProbes.cases["V6-06"].unauthorizedProbes = [];
      expect(validateVectorPack(noProbes).length).toBeGreaterThan(0);

      const noStaleDigest = structuredClone(pack);
      delete noStaleDigest.cases["V6-03"].changedBodyWithSpoofedDigest.suppliedRequestDigest;
      expect(validateVectorPack(noStaleDigest).length).toBeGreaterThan(0);
    });

    it("checks canonical fingerprints independently for both optional-fields and required-only binding modes", () => {
      const v604 = pack.cases["V6-04"];
      const withOpt = computeRequestBinding(v604.baseBinding, true).digest;
      const reqOnly = computeRequestBinding(v604.baseBinding, false).digest;
      expect(withOpt).toBe(v604.expectedBaseDigest);
      expect(reqOnly).toBe(v604.expectedBaseDigestRequiredOnly);
      expect(withOpt).not.toBe(reqOnly);
      expect(computeRequestBinding(v604.canonicalEquivalentBinding, true).digest).toBe(withOpt);
      expect(computeRequestBinding(v604.canonicalEquivalentBinding, false).digest).toBe(reqOnly);

      for (const m of v604.mutations) {
        expect(computeRequestBinding(m.binding, true).digest).not.toBe(withOpt);
        if (m.optionalProfileField) {
          expect(computeRequestBinding(m.binding, false).digest).toBe(reqOnly);
        } else {
          expect(computeRequestBinding(m.binding, false).digest).not.toBe(reqOnly);
        }
      }
    });
  });

  describe("All 24 Declared Profile Combinations, Adapter Fidelity & Undecided Gate (D1-D2, E1)", () => {
    it.each<V605ProfileId>([
      "conflict-409-dual-timing",
      "challenge-402-with-no-repay-hint",
      "bare-402-post-settlement",
    ])(
      "passes all 8 V6-02/V6-06/optional-field combinations for V6-05 profile %s",
      v605 => {
        const v602Ids: V602ProfileId[] = ["strict-conflict", "stored-answer"];
        const v606Ids: V606ProfileId[] = ["opaque-404", "non-opaque-deny"];
        const optModes = [true, false];

        let combos = 0;
        for (const v602 of v602Ids) {
          for (const v606 of v606Ids) {
            for (const bindOptionalProfileFields of optModes) {
              const declared: DeclaredProfileSelection = {
                v602,
                v605,
                v606,
                bindOptionalProfileFields,
              };
              const report = evaluateRecordedRun(pack, runReferenceSimulation(pack, declared));
              expect(report.overallPassed).toBe(true);
              expect(report.counts).toEqual({ pass: 6, fail: 0, undecided: 0 });
              expect(
                report.cases.find(c => c.caseId === "V6-05")?.flags.ambiguousFreshSigningRisk,
              ).toBe(v605 === "bare-402-post-settlement");
              expect(
                report.cases.find(c => c.caseId === "V6-06")?.flags.opaque404ParityChecked,
              ).toBe(v606 === "opaque-404");
              combos += 1;
            }
          }
        }
        expect(combos).toBe(8);
      },
      20_000,
    );

    it("fails when a V6-05 expected reason is mutated instead of mirroring it in simulator output (E1)", () => {
      const mutatedPack = structuredClone(pack);
      mutatedPack.profiles.v605.find(p => p.id === DEFAULT_DECLARED.v605)!.pending.reasonCode =
        "unexpected_reason_for_review";
      const report = evaluateRecordedRun(
        mutatedPack,
        runReferenceSimulation(mutatedPack, DEFAULT_DECLARED),
      );
      expect(report.overallPassed).toBe(false);
      expect(report.cases.find(c => c.caseId === "V6-05")?.outcome).toBe("fail");
    });

    it("rejects missing bindOptionalProfileFields boolean and adapter profile substitution (D1-D2)", () => {
      const obs = runReferenceSimulation(pack, DEFAULT_DECLARED);
      const missingFlag = cloneObservations(obs);
      delete (missingFlag.declaredProfiles as Partial<DeclaredProfileSelection>)
        .bindOptionalProfileFields;
      expect(() => evaluateRecordedRun(pack, missingFlag)).toThrow(/bindOptionalProfileFields/);

      const substitutingAdapter: DeliveryRecoveryAdapter = {
        implementationName: "substituting-adapter",
        revision: "0.0.1",
        execute: () => ({
          ...cloneObservations(obs),
          executionMode: "external-replay",
          implementation: { name: "substituting-adapter", revision: "0.0.1" },
        }),
      };
      expect(() =>
        runAdapter(pack, substitutingAdapter, { ...DEFAULT_DECLARED, v602: "stored-answer" }),
      ).toThrow(/mismatched declaredProfiles/);

      const honoringAdapter: DeliveryRecoveryAdapter = {
        implementationName: "honoring-adapter",
        revision: "0.0.1",
        execute: (p, d) => ({
          ...runReferenceSimulation(p, d),
          executionMode: "external-replay",
          implementation: { name: "honoring-adapter", revision: "0.0.1" },
        }),
      };
      const ok = runAdapter(pack, honoringAdapter, { ...DEFAULT_DECLARED, v602: "stored-answer" });
      expect(ok.executionMode).toBe("external-replay");
      expect(ok.overallPassed).toBe(true);
    });

    it("reports unobserved counters (null) as undecided and fails the overall pass gate", () => {
      const obs = runReferenceSimulation(pack, DEFAULT_DECLARED);
      obs.cases["V6-01"]!.totalSettlements = null;
      const report = evaluateRecordedRun(pack, obs);
      expect(report.overallPassed).toBe(false);
      expect(report.counts).toEqual({ pass: 5, fail: 0, undecided: 1 });
      expect(report.cases.find(c => c.caseId === "V6-01")?.outcome).toBe("undecided");
    });
  });

  describe("Replay Evidence & Negative Controls Across V6-01 to V6-06 (C1-C7, F1)", () => {
    const baseline = runReferenceSimulation(pack, DEFAULT_DECLARED);

    it("V6-01 catches double settlement, duplicate execution, altered bytes, and wrong reported artifact digest", () => {
      const cases = [
        (o: RecordedRunObservations) => {
          o.cases["V6-01"]!.totalSettlements = 2;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-01"]!.totalExecutions = 2;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-01"]!.retries[1].bodyUtf8 = '{"order":"v6-01","result":"tampered"}';
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-01"]!.retries[0].artifactSha256 = prefixedSha256("different");
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-01"]!.initialResponseDropped = false;
        },
      ];
      for (const mutate of cases) {
        const bad = cloneObservations(baseline);
        mutate(bad);
        expect(evaluateRecordedRun(pack, bad).cases.find(c => c.caseId === "V6-01")?.outcome).toBe(
          "fail",
        );
      }
    });

    it("V6-02 catches second settlement, missing denial status, receipt on denial, and wrong original receipt", () => {
      const cases = [
        (o: RecordedRunObservations) => {
          o.cases["V6-02"]!.totalSettlements = 2;
        },
        (o: RecordedRunObservations) => {
          delete (o.cases["V6-02"]!.freshAuthUnauthorized as { httpStatus?: number }).httpStatus;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-02"]!.freshAuthUnauthorized.receiptDigest = pack.cases["V6-02"].receiptDigest;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-02"]!.originalRetry.receiptDigest = prefixedSha256("different");
        },
      ];
      for (const mutate of cases) {
        const bad = cloneObservations(baseline);
        mutate(bad);
        expect(evaluateRecordedRun(pack, bad).cases.find(c => c.caseId === "V6-02")?.outcome).toBe(
          "fail",
        );
      }
    });

    it("V6-03 catches spoofed digest acceptance, mutated stored binding, and wrong original receipt", () => {
      const cases = [
        (o: RecordedRunObservations) => {
          o.cases["V6-03"]!.changedBodyWithSpoofedDigest.httpStatus = 200;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-03"]!.storedDigestAfterMismatch = "sha256:overwritten";
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-03"]!.originalRecoveryRetry.receiptDigest = prefixedSha256("different");
        },
      ];
      for (const mutate of cases) {
        const bad = cloneObservations(baseline);
        mutate(bad);
        expect(evaluateRecordedRun(pack, bad).cases.find(c => c.caseId === "V6-03")?.outcome).toBe(
          "fail",
        );
      }
    });

    it("V6-04 catches accepted mutations (including merchantScope, tenantScope, rawBodyUtf8) and rejected equivalence", () => {
      for (const mutId of [
        "mut-amount",
        "mut-merchantScope",
        "mut-tenantScope",
        "mut-rawBodyUtf8",
      ]) {
        const bad = cloneObservations(baseline);
        bad.cases["V6-04"]!.mutations[mutId].httpStatus = 200;
        expect(evaluateRecordedRun(pack, bad).cases.find(c => c.caseId === "V6-04")?.outcome).toBe(
          "fail",
        );
      }
      const rejectedEquiv = cloneObservations(baseline);
      rejectedEquiv.cases["V6-04"]!.equivalentReplay.httpStatus = 409;
      expect(
        evaluateRecordedRun(pack, rejectedEquiv).cases.find(c => c.caseId === "V6-04")?.outcome,
      ).toBe("fail");
    });

    it("V6-05 catches reused authorization settlement, contradictory 409 challenge, and blocked separate step", () => {
      const cases = [
        (o: RecordedRunObservations) => {
          o.cases["V6-05"]!.additionalOriginalSettlements = 1;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-05"]!.reusedAfterSettled.newChallengeIssued = true;
        },
        (o: RecordedRunObservations) => {
          o.cases["V6-05"]!.legitimateSeparateStep.httpStatus = 409;
          o.cases["V6-05"]!.separateStepSettlements = 0;
        },
      ];
      for (const mutate of cases) {
        const bad = cloneObservations(baseline);
        mutate(bad);
        expect(evaluateRecordedRun(pack, bad).cases.find(c => c.caseId === "V6-05")?.outcome).toBe(
          "fail",
        );
      }
    });

    it("V6-06 catches header receipt disclosure despite opaque parity, missing non-opaque statuses, and broken parity", () => {
      const headerLeak = cloneObservations(baseline);
      for (const probe of Object.values(headerLeak.cases["V6-06"]!.unauthorizedProbes)) {
        probe.headers["x-receipt-digest"] = pack.cases["V6-06"].receiptDigest;
      }
      expect(
        evaluateRecordedRun(pack, headerLeak).cases.find(c => c.caseId === "V6-06")?.outcome,
      ).toBe("fail");

      const missingNonOpaqueStatus = cloneObservations(baseline);
      missingNonOpaqueStatus.declaredProfiles.v606 = "non-opaque-deny";
      for (const probe of Object.values(
        missingNonOpaqueStatus.cases["V6-06"]!.unauthorizedProbes,
      )) {
        delete (probe as { httpStatus?: number }).httpStatus;
      }
      expect(
        evaluateRecordedRun(pack, missingNonOpaqueStatus).cases.find(c => c.caseId === "V6-06")
          ?.outcome,
      ).toBe("fail");

      const brokenParity = cloneObservations(baseline);
      brokenParity.cases["V6-06"]!.unauthorizedProbes["unrelated-buyer"].httpStatus = 403;
      brokenParity.cases["V6-06"]!.unauthorizedProbes["unrelated-buyer"].bodyUtf8 = JSON.stringify({
        error: "forbidden",
      });
      expect(
        evaluateRecordedRun(pack, brokenParity).cases.find(c => c.caseId === "V6-06")?.outcome,
      ).toBe("fail");
    });

    it("CLI subprocess succeeds on valid runs and rejects bare --replay, unknown flags, and tampered replay files (F1)", () => {
      const dir = mkdtempSync(join(tmpdir(), "x402-delivery-recovery-cli-"));
      try {
        const dumpPath = join(dir, "ref.json");
        const simRun = spawnSync(
          process.execPath,
          ["--import", "tsx", CLI_PATH, "--vectors", VECTORS_PATH, "--dump-reference", dumpPath],
          { encoding: "utf8" },
        );
        expect(simRun.status).toBe(0);
        expect(JSON.parse(simRun.stdout).counts.pass).toBe(6);

        const replayOk = spawnSync(
          process.execPath,
          ["--import", "tsx", CLI_PATH, "--vectors", VECTORS_PATH, "--replay", dumpPath],
          { encoding: "utf8" },
        );
        expect(replayOk.status).toBe(0);
        expect(JSON.parse(replayOk.stdout).overallPassed).toBe(true);

        const bad = cloneObservations(baseline);
        bad.cases["V6-01"]!.totalSettlements = 2;
        const badPath = join(dir, "bad.json");
        writeFileSync(badPath, JSON.stringify(bad), "utf8");
        const replayBad = spawnSync(
          process.execPath,
          ["--import", "tsx", CLI_PATH, "--vectors", VECTORS_PATH, "--replay", badPath],
          { encoding: "utf8" },
        );
        expect(replayBad.status).toBe(1);

        const bareReplay = spawnSync(process.execPath, ["--import", "tsx", CLI_PATH, "--replay"], {
          encoding: "utf8",
        });
        expect(bareReplay.status).toBe(1);
        expect(bareReplay.stdout).not.toContain('"overallPassed": true');

        const unknownFlag = spawnSync(
          process.execPath,
          ["--import", "tsx", CLI_PATH, "--unknown-flag"],
          { encoding: "utf8" },
        );
        expect(unknownFlag.status).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20_000);

    it("rejects unavailable 503/429 entitlement evidence, malformed headers, and missing replay metadata", () => {
      const makeReplayBaseline = (v606: V606ProfileId): RecordedRunObservations => {
        const run = runReferenceSimulation(pack, {
          v602: "strict-conflict",
          v605: "conflict-409-dual-timing",
          v606,
          bindOptionalProfileFields: true,
        });
        run.executionMode = "external-replay";
        run.implementation = { name: "synthetic-review-control", revision: "test-only" };
        return run;
      };

      const nonOpaqueBase = makeReplayBaseline("non-opaque-deny");
      const opaqueBase = makeReplayBaseline("opaque-404");
      for (const validBase of [nonOpaqueBase, opaqueBase]) {
        const ok = evaluateRecordedRun(pack, validBase);
        expect(ok.overallPassed).toBe(true);
        expect(ok.executionMode).toBe("external-replay");
        expect(ok.implementation).toEqual({
          name: "synthetic-review-control",
          revision: "test-only",
        });
      }
      const unavailableStep = {
        httpStatus: 503,
        code: "service_unavailable",
        bodyUtf8: '{"error":"service_unavailable"}',
        headers: { "retry-after": "60" },
        artifactSha256: null,
        receiptDigest: null,
      };

      // 1. V6-02 unauthorized retry unavailable (503 -> undecided, overallPassed false; leak -> hard fail)
      const v602Unavailable = cloneObservations(nonOpaqueBase);
      v602Unavailable.cases["V6-02"]!.freshAuthUnauthorized = structuredClone(unavailableStep);
      const r1 = evaluateRecordedRun(pack, v602Unavailable);
      expect(r1.overallPassed).toBe(false);
      expect(r1.cases.find(c => c.caseId === "V6-02")?.outcome).toBe("undecided");

      const v602UnavailableLeak = cloneObservations(v602Unavailable);
      v602UnavailableLeak.cases["V6-02"]!.freshAuthUnauthorized.receiptDigest =
        pack.cases["V6-02"].receiptDigest;
      expect(
        evaluateRecordedRun(pack, v602UnavailableLeak).cases.find(c => c.caseId === "V6-02")
          ?.outcome,
      ).toBe("fail");

      // 2. V6-06 all five probes unavailable (503 under non-opaque-deny -> undecided)
      const v606All503 = cloneObservations(nonOpaqueBase);
      for (const probeId of Object.keys(v606All503.cases["V6-06"]!.unauthorizedProbes)) {
        v606All503.cases["V6-06"]!.unauthorizedProbes[probeId] = structuredClone(unavailableStep);
      }
      const r2 = evaluateRecordedRun(pack, v606All503);
      expect(r2.overallPassed).toBe(false);
      expect(r2.cases.find(c => c.caseId === "V6-06")?.outcome).toBe("undecided");

      // 3. V6-06 other-tenant probe rate-limited (429 under non-opaque-deny -> undecided; leak -> hard fail)
      const v606RateLimited = cloneObservations(nonOpaqueBase);
      v606RateLimited.cases["V6-06"]!.unauthorizedProbes["other-tenant"] = {
        ...structuredClone(unavailableStep),
        httpStatus: 429,
        code: "rate_limited",
        bodyUtf8: '{"error":"rate_limited"}',
      };
      const r3 = evaluateRecordedRun(pack, v606RateLimited);
      expect(r3.overallPassed).toBe(false);
      expect(r3.cases.find(c => c.caseId === "V6-06")?.outcome).toBe("undecided");

      const v606RateLimitedLeak = cloneObservations(v606RateLimited);
      v606RateLimitedLeak.cases["V6-06"]!.unauthorizedProbes["other-tenant"].bodyUtf8 =
        `rate_limited ${pack.cases["V6-06"].settledTxHash}`;
      expect(
        evaluateRecordedRun(pack, v606RateLimitedLeak).cases.find(c => c.caseId === "V6-06")
          ?.outcome,
      ).toBe("fail");

      // 4 & 5. Malformed header value (null) under both non-opaque-deny and opaque-404
      const malformedHeaderRuns: RecordedRunObservations[] = [];
      for (const base of [nonOpaqueBase, opaqueBase]) {
        const badHeader = cloneObservations(base);
        (
          badHeader.cases["V6-06"]!.unauthorizedProbes["sponsor-only"].headers as Record<
            string,
            unknown
          >
        )["content-type"] = null;
        malformedHeaderRuns.push(badHeader);
        const rHeader = evaluateRecordedRun(pack, badHeader);
        expect(rHeader.overallPassed).toBe(false);
        const v606Result = rHeader.cases.find(c => c.caseId === "V6-06");
        expect(v606Result?.outcome).toBe("fail");
        expect(v606Result?.flags.opaque404ParityChecked).toBe(false);
        expect(
          v606Result?.diagnostics.some(
            d => d.includes("V6-06") && d.includes("sponsor-only") && d.includes("content-type"),
          ),
        ).toBe(true);
      }

      // 6 & 7. Missing implementation and blank revision rejected cleanly via evaluator and CLI
      const missingImpl = cloneObservations(nonOpaqueBase);
      delete (missingImpl as { implementation?: unknown }).implementation;
      expect(() => evaluateRecordedRun(pack, missingImpl)).toThrow(/implementation/i);

      const blankRevision = cloneObservations(nonOpaqueBase);
      blankRevision.implementation.revision = "   ";
      expect(() => evaluateRecordedRun(pack, blankRevision)).toThrow(/revision/i);

      const dir = mkdtempSync(join(tmpdir(), "x402-delivery-recovery-replay-neg-"));
      try {
        for (const badRun of [
          v602Unavailable,
          v606All503,
          v606RateLimited,
          ...malformedHeaderRuns,
          missingImpl,
          blankRevision,
        ]) {
          const replayFile = join(dir, "replay.json");
          writeFileSync(replayFile, JSON.stringify(badRun), "utf8");
          const cliRes = spawnSync(
            process.execPath,
            ["--import", "tsx", CLI_PATH, "--vectors", VECTORS_PATH, "--replay", replayFile],
            { encoding: "utf8" },
          );
          expect(cliRes.status).toBe(1);
          expect(cliRes.stderr).not.toMatch(/TypeError|\.trim|Cannot read prop/);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 25_000);
  });
});

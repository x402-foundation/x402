import { describe, expect, it } from "vitest";
import vectors from "../../../../../specs/schemes/work/quai-vectors.json";
import { run } from "../examples/http";
import { aux, fingerprint, fixture, header, network, payTo, score } from "../examples/quai";
import { targetForAmount, uint256Hex, type WorkProfileInput } from "../src";
import type { PaymentRequirements } from "@x402/core/types";

describe("Quai reference vectors", () => {
  it.each(vectors)("matches the $profile candidate, fingerprint and inclusive target", vector => {
    const { work, solution, profile, network, amount } = vector;
    // KAWPOW's mix and score are go-quai outputs. Node checks the wire encoding only.
    const candidate =
      work.headerHash && solution.mixHash
        ? Buffer.from(work.headerHash + solution.nonce.slice(2) + solution.mixHash.slice(2), "hex")
        : header(work, solution);
    expect(candidate.toString("hex")).toBe(vector.candidate);
    expect(fingerprint(profile, network, candidate)).toBe(vector.fingerprint);
    expect(uint256Hex(targetForAmount(amount))).toBe(vector.target);
    expect(BigInt(vector.score)).toBeLessThanOrEqual(targetForAmount(amount));
    if (!work.headerHash) {
      expect(uint256Hex(score(profile, candidate))).toBe(vector.score);
      const wrong = header(work, { ...solution, nonce: "0x00000000" });
      expect(score(profile, wrong)).toBeGreaterThan(targetForAmount(amount));
      expect(() => header(work, { ...solution, time: "0x00000000" })).toThrow();
    }
  });

  it.each(aux)(
    "binds $profile to the source job and the provider's reward destination",
    async vector => {
      const { issuer, verifier } = fixture(vector);
      const { amount, solution } = vector;
      const target = targetForAmount(amount);
      const requirements: PaymentRequirements = {
        network,
        scheme: "work",
        asset: "hash",
        amount,
        payTo,
        maxTimeoutSeconds: 30,
        extra: {},
      };
      const job = await issuer.issue({
        requirements,
        target,
        resource: { url: "https://example.com/data" },
      });
      const input: WorkProfileInput = { ...requirements, job, solution, target };
      await expect(verifier.verify(input)).resolves.toEqual({ score: BigInt(vector.score) });
      await expect(verifier.verify({ ...input, payTo: "0x" + "00".repeat(20) })).rejects.toThrow();
      const changed = { ...job, work: { ...job.work, coinbase1: "00" } };
      await expect(verifier.verify({ ...input, job: changed })).rejects.toThrow();
    },
  );

  it.each(aux)("settles $profile over HTTP exactly once", async vector => {
    await expect(run(vector)).resolves.toMatchObject({
      receipt: vector.fingerprint,
      replay: "invalid_work_state",
    });
  });
});

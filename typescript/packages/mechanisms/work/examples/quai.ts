import assert from "node:assert/strict";
import { createHash, scryptSync } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import vectors from "../../../../../specs/schemes/work/quai-vectors.json";
import type { WorkFacilitatorProfile, WorkJob, WorkJobIssuer, WorkSolver } from "../src";

// Offline issuer state. Both AuxPoW templates commit to the seal of the same
// go-quai fixture with this primary coinbase. See scheme_work_quai.md.
export const payTo = "0x0000000000000000000000000000000000000001";
export const network = "quai:9";
export const aux = vectors.filter(v => v.profile !== "quai/kawpow-v1");
type Vector = (typeof vectors)[number];

const hex = (s: string) => Buffer.from(s, "hex");
const sha = (b: Buffer) => createHash("sha256").update(b).digest();
const doubleSha = (b: Buffer) => sha(sha(b));

export const fingerprint = (profile: string, network: string, candidate: Buffer) =>
  "0x" +
  createHash("sha256")
    .update(profile + "\0" + network + "\0")
    .update(candidate)
    .digest("hex");

export const header = (work: Vector["work"], solution: Record<string, unknown>) => {
  if (!work.coinbase1) throw new Error("expected AuxPoW fixture");
  const { extraNonce2, time, nonce } = solution;
  assert.deepEqual(Object.keys(solution).sort(), ["extraNonce2", "nonce", "time"]);
  assert(typeof nonce === "string" && /^0x[0-9a-f]{8}$/.test(nonce));
  assert(typeof extraNonce2 === "string" && /^0x[0-9a-f]{8}$/.test(extraNonce2));
  assert.equal(time, "0x" + work.time);
  const coinbase = hex(work.coinbase1 + work.extraNonce1 + extraNonce2.slice(2) + work.coinbase2);
  let root = doubleSha(coinbase);
  for (const branch of work.merkleBranches) root = doubleSha(Buffer.concat([root, hex(branch)]));
  return Buffer.concat([
    hex(work.version).reverse(),
    hex(work.previousBlockHash).swap32(),
    root,
    hex(work.time).reverse(),
    hex(work.bits).reverse(),
    hex(nonce.slice(2)).reverse(),
  ]);
};

export const score = (profile: string, candidate: Buffer) => {
  let digest: Buffer;
  if (profile === "quai/sha256d-v1") digest = doubleSha(candidate);
  else if (profile === "quai/scrypt-v1")
    digest = scryptSync(candidate, candidate, 32, { N: 1024, r: 1, p: 1 });
  else throw new Error("unsupported proof");
  return BigInt("0x" + digest.reverse().toString("hex"));
};

export const fixture = (vector: Vector) => {
  const { profile, work } = vector;
  const terms = { profile, networks: [network], asset: "hash" } as const;
  let issued: WorkJob | undefined;
  const issuer: WorkJobIssuer = {
    ...terms,
    async issue({ requirements }) {
      assert.equal(requirements.payTo, payTo);
      issued = { id: profile, expiresAt: Math.floor(Date.now() / 1000) + 30, work };
      return structuredClone(issued);
    },
  };
  const verifier: WorkFacilitatorProfile = {
    ...terms,
    fingerprint(input) {
      return fingerprint(profile, input.network, header(work, input.solution));
    },
    async verify(input) {
      assert(issued);
      assert.deepEqual(input.job, issued);
      assert.equal(input.payTo, payTo);
      return { score: score(profile, header(work, input.solution)) };
    },
  };
  const solver: WorkSolver = {
    profile,
    async solve({ job, target, signal }) {
      // This bounded demo only solves the published fixture.
      assert.deepEqual(job.work, work);
      for (let n = 0; n < 4096; n++) {
        if (n % 32 === 0) await setImmediate(undefined, { signal });
        const solution = {
          extraNonce2: "0x00000001",
          time: "0x" + work.time,
          nonce: "0x" + n.toString(16).padStart(8, "0"),
        };
        if (score(profile, header(work, solution)) <= target) return solution;
      }
      throw new Error("local trial limit reached");
    },
  };
  return { issuer, verifier, solver };
};

# `@x402/work`

Clients can pay for a resource by solving a mining job without a funded wallet.
The provider issues work bound to its reward address and can submit qualifying
solutions to a pool or node. A valid payment earns the client access. Only some
payments qualify for a native reward, and no individual payment guarantees one.

Start with the [payment rules](../../../../specs/schemes/work/scheme_work.md)
and [Quai profiles](../../../../specs/schemes/work/scheme_work_quai.md).

## Run the HTTP example

From the repository root with Node.js 22 and pnpm installed, run

```sh
cd typescript
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @x402/core build
pnpm --filter @x402/work example
```

The [example](examples/http.ts) starts a temporary loopback server. For each
[SHA-256d and Scrypt fixture](examples/quai.ts) it requests a resource, solves
the issued job, retries with the solution and checks the settlement fingerprint
against the [reference vectors](../../../../specs/schemes/work/quai-vectors.json).
You should see two receipts, each followed by `invalid_work_state` on replay.
The expected HTTP statuses are 402, 200 and 402.

The verifier compares the full issued template and reward address with retained
fixture state and recomputes the native score. No wallet, pool connection or
native submission is involved. The KAWPOW vector records go-quai outputs.
The Node tests check its candidate encoding and fingerprint only.

## How pricing works

`amount` is the nominal expected number of profile trials. The inclusive
payment target is `floor(2^256 / amount) - 1`. Each profile supplies the
job, candidate format, proof function and reward binding. A provider may
also offer an existing token payment on the same route.

## Register the server

```ts
import { WorkServerScheme } from "@x402/work/server";

resourceServer.register("quai:9", new WorkServerScheme({ issuers: [profile] }));

const price = {
  amount: "65536",
  asset: "hash",
  extra: { profile: "quai/sha256d-v1" },
};
```

The issuer returns a current, client-visible native job. `job.work` contains
the complete profile-defined mining template, while source credentials and
session state remain private.

For HTTP, `maxHttpHeaderBytes` defaults to 8,192 bytes per encoded payment
header. At issuance the server reserves 512 bytes for the retry envelope and
solution, counts the other offers and skips jobs that exceed the budget.
Allow additional headroom for later extension data and other headers. Check
the final encoded request and response against your proxy limits. Other
transports can carry larger jobs.

## Register the client

```ts
import { WorkClientScheme } from "@x402/work/client";

client.register(
  "quai:9",
  new WorkClientScheme({
    solvers: [profileSolver],
  }),
);
```

The solver receives the native job, derived target, and an `AbortSignal` that
fires at `refreshAfter`, or at `expiresAt` when no earlier refresh is given.
Use a positive `maxTimeoutSeconds` up to 2,147,483 to fit JavaScript timers.
The client skips profiles without a registered solver before selecting an
offer. Solvers must enforce their own limits on actual trials and energy use.

`hash` is not a default asset, so client spend controls reject it until you
allow it. The cap is in expected trials:

```ts
client.setSpendControls({
  allowedAssets: [{ network: "quai:9", asset: "hash", maxAmountPerPayment: "1048576" }],
});
```

## Register the facilitator

```ts
import { WorkFacilitatorScheme } from "@x402/work/facilitator";

facilitator.register(
  "quai:9",
  new WorkFacilitatorScheme({
    profiles: [profile],
    store: durableSharedStore,
  }),
);
```

The store atomically consumes a proof fingerprint and its requirement binding.
Use a durable shared implementation in production.
`InMemoryWorkSettlementStore` is provided for local tests and single-process
examples only.

A facilitator profile fingerprints the canonical job and solution, verifies
the native proof, reward binding, and score.

Verification does not consume or submit work. Settlement atomically consumes
the fingerprint and returns it as the receipt. The provider may then submit a
source-eligible solution through the issuer-owned native session. Native source
acceptance is diagnostic and does not determine whether a payment-valid
solution settles.

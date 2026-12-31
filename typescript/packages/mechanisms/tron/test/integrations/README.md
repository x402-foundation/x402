# Live Nile acceptance

These opt-in tests submit real testnet transactions. Missing RPC or wallet/payee configuration skips both tests; missing `TRON_TIP3009_ASSET` skips only TIP-3009.

Set these environment variables without committing credentials:

- `TRON_RPC_URL`: a Nile FullNode/SolidityNode endpoint.
- `CLIENT_TRON_PRIVATE_KEY`: funded token holder.
- `FACILITATOR_TRON_PRIVATE_KEY`: a **different**, activated fee-paying account.
- `SERVER_TRON_ADDRESS`: recipient, different from the payer.
- Optional `TRON_TIP3009_ASSET`, `TRON_TIP3009_NAME`, `TRON_TIP3009_VERSION` (default `1`).

Obtain test TRX and USDT using the [Nile faucet](https://nileex.io/join/getJoinPage). For Permit2, explicitly approve the package's Nile Permit2 deployment from the payer before testing. The facilitator must hold at least 101 test TRX under the default resource policy. Each successful test transfers **one atomic token unit**; the facilitator also pays Energy/Bandwidth. The tests never create token approvals.

From `typescript/`:

```sh
pnpm --filter @x402/core --filter @x402/tron build
pnpm --filter @x402/tron test:integration
```

Both tests use the official client/server/facilitator registries, real signing and Nile RPC, and wait for SolidityNode success. They check exact balance deltas, concurrent delivery claims, original-ID settlement retries, replay rejection and TIP-3009 nonce consumption. Memory stores are deliberately single-process test fixtures, never production storage. The public-RPC test configuration explicitly uses a 10-second clock uncertainty; the SDK default stays five seconds.

## TIP-3009 fixture

`contracts/AcceptanceTIP3009.sol` is an unaudited, fixed-supply test token with real TIP-712 signature recovery, low-s checks, transfer/receive/cancel authorization, TRC-165 discovery and strict validity windows. It has no public mint function. Compile with Solidity **0.8.25**, optimizer enabled, **200 runs**, EVM target **paris**, default metadata settings and no external dependencies. Deploy only to Nile, passing the payer address as the constructor's `holder` argument; deployment costs test TRX. Supply the deployed Base58Check token address and domain name `x402 Nile TIP3009 Test`, version `1`, using the variables above. No deployment or wallet provisioning occurs automatically in tests.

## Official e2e harness

Copy the placeholders from `e2e/.env-local` into your private test environment. The same wallet/domain variable names apply. The catalog exposes `/exact/tron/permit2` and, when configured, `/exact/tron/tip3009`; both are v2-only.

```sh
cd e2e
pnpm install:all
pnpm test --testnet --min --families=tron --versions=2
```

The harness uses separate HTTP facilitator/resource/client processes. Do not share test keys with production or run unrelated wallet activity during balance assertions.

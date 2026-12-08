# Default Assets

When a server uses `price: "$0.10"` syntax (USD string pricing), x402 needs to know which stablecoin to use on that network. Each chain-family SDK maintains a **default asset table** that maps networks to USD-pegged tokens the SDK recognizes.

For networks without a configured default, servers can use `registerMoneyParser()` or specify prices directly as an `AssetAmount` with atomic units.

## Per-family convention

Every mechanism package that supports dollar-string pricing declares defaults in a dedicated `default_assets` module (do not put default assets in `NETWORK_CONFIGS` or other endpoint maps):

| SDK | File | Exports |
|-----|------|---------|
| **TypeScript** | `typescript/packages/mechanisms/<family>/src/defaultAssets.ts` | `DEFAULT_ASSETS`, `getDefaultAsset`, `findDefaultAsset` |
| **Go** | `go/mechanisms/<family>/default_assets.go` | `DefaultAssets`, `GetDefaultAsset`, `FindDefaultAsset` |
| **Python** | `python/x402/mechanisms/<family>/default_assets.py` | `DEFAULT_ASSETS`, `get_default_asset`, `find_default_asset` |

### Table shape

Each file exports a map keyed by CAIP-2 network identifier. Values are **arrays** of asset entries:

```typescript
export const DEFAULT_ASSETS: DefaultAssetTable<MyAssetInfo> = {
  "eip155:8453": [
    { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, symbol: "USDC", /* … */ },
  ],
};
```

Each entry uses the `asset` field (not `address`) for the on-chain identifier. Family-specific fields (e.g. EIP-712 `name`/`version` on EVM, `issuer` on XRPL) extend the base type. XRPL copies `issuer` into payment-requirements `extra` at parse time; the client scheme requires that value to match the table before signing RLUSD.

### Two lookups

| Function | Purpose |
|----------|---------|
| `getDefaultAsset(network, symbol?)` | Forward lookup for money parsing. Omit `symbol` for the network default (first list entry). Pass a ticker (e.g. `"USDC"`) to resolve suffixed prices like `"$0.10 USDC"`. **Throws** when the network or symbol is unknown. |
| `findDefaultAsset(asset, network)` | Reverse lookup for spend controls and client-side USD-cap checks. Returns the matching entry or **`undefined`** / **`None`** when the asset is not a known default. |

Scheme clients expose the reverse lookup so `@x402/core`'s `x402Client` can enforce spend limits on recognized stablecoins.

### First entry is the default

The **first** asset in each network's array is what a bare `"$0.10"` resolves to. Additional entries support suffixed prices (`"$0.10 USDT"`) on networks that list more than one USD-pegged token.

### Currency and spend caps

Entries are **USD-pegged unless they say otherwise**. An entry may set `currency` to the ISO 4217 code it tracks (e.g. `"JPY"`); omitted means `"USD"`.

By default the client only allows assets the reverse lookup recognizes. The cap that applies depends on the entry's currency:

- **USD** (the default): `spendControls.maxAmountPerPayment`, `$1` unless set. Unchanged by this field.
- **Any other currency**: `spendControls.maxAmountPerPaymentByCurrency[code]`, in that currency's units (e.g. `{ JPY: "150" }`). There is **no default cap outside USD**: a non-USD entry whose currency has no configured cap is rejected before signing, so every default asset is always under some cap. `false` leaves that currency uncapped.

An atomic `spendControls.allowedAssets[].maxAmountPerPayment` takes priority over both. Opt into non-default tokens via `spendControls.allowedAssets` (list or `true`), or pass `spendControls: false` to disable all spend controls.

Keep a non-USD entry out of index 0, so a bare `"$0.10"` still resolves to a USD asset.

Known limits: the server's `$` settlement override still reads a dollar amount against the asset it settles, and the paywall renders decimals from each network's first entry. Adding a non-USD entry changes neither.

## SVM network endpoints

SVM also exposes a per-network transport config (`NETWORK_CONFIGS` / `GetNetworkConfig`) for RPC and WebSocket URLs. Default assets stay in `default_assets.*` — do not add them to network config.

## EVM-specific: asset transfer methods

x402 supports two methods for transferring assets on EVM:

| Method | Use Case | Notes |
|--------|----------|-------|
| **EIP-3009** (default) | Tokens with `transferWithAuthorization` (e.g., USDC) | Simplest — single signature, no approval step |
| **Permit2** | Any ERC-20 token | Universal fallback — requires one-time Permit2 approval |

If no transfer method is specified, the system defaults to **EIP-3009**.

For Permit2 tokens, also check whether the token implements EIP-2612 `permit()`:

- **Yes** → set `supportsEip2612: true` so clients can use gasless permits for Permit2 approval
- **No** → omit the field; clients fall back to ERC-20 approval gas sponsoring

EVM entries may also include `assetTransferMethod: "permit2"` and EIP-712 `name`/`version` fields. See `typescript/packages/mechanisms/evm/src/defaultAssets.ts`.

## Adding a new network default

### 1. Gather token information (EVM)

1. Get the stablecoin's contract address on your chain
2. Read the `name()` and `version()` functions from the token contract (EIP-712 domain values)
3. Check whether the token supports EIP-3009 (`transferWithAuthorization`)
4. If not, check whether it supports EIP-2612 (`permit()`)

### 2. Update the family default asset table

Add an array entry under the CAIP-2 network key in each SDK you support (see table above). For EVM:

```typescript
"eip155:YOUR_CHAIN_ID": [
  {
    asset: "0xYOUR_STABLECOIN_ADDRESS",
    name: "Token Name",              // EIP-712 domain name
    version: "1",                    // EIP-712 domain version
    decimals: 6,
    symbol: "USDC",
    // assetTransferMethod: "permit2",  // Only if token lacks EIP-3009
    // supportsEip2612: true,           // Only for Permit2 tokens with EIP-2612
  },
],
```

Non-EVM families use the same `asset` / `decimals` / `symbol` core fields without EIP-712 metadata.


### 3. Regenerate the paywall when decimals ≠ 6 (EVM)

The HTTP paywall formats human-readable amounts using each chain's default stablecoin decimals. The generated map (`typescript/packages/http/paywall/src/evm/gen/decimals.ts`) only includes chains whose default asset **does not** use 6 decimals.

If your new or updated default uses **any value other than 6** for `decimals`, regenerate the paywall and commit the generated artifacts, following [CONTRIBUTING.md — Paywall Changes](CONTRIBUTING.md#paywall-changes). Skip this step when the default asset stays at 6 decimals.

### 4. Submit a PR

Include the chain name and rationale for the asset selection. If the chain team has officially endorsed a stablecoin, mention that.

## Paywall faucet link (recommended for testnets)

The paywall renders a "Need {token} on {chain}? Request some here." link on testnet payment requirements. Without a configured faucet URL, the paywall renders "No faucet configured." instead.

Add one line to `typescript/packages/http/paywall/src/faucetUrls.ts`:

```typescript
"eip155:YOUR_TESTNET_CHAIN_ID": "https://your-faucet-url",
```

Paywall-only file; recommended for testnet entries; N/A for mainnet (paywall faucet UI is testnet-gated). The map is bundled into the paywall UI, so regenerate the paywall templates as described in [CONTRIBUTING.md — Paywall Changes](CONTRIBUTING.md#paywall-changes) and commit them; CI checks this.

## Asset selection policy

The default asset is chosen **per chain** based on:

1. **Chain-endorsed stablecoin** — If the chain has officially selected or endorsed a stablecoin, use it.
2. **No official stance** — We encourage the chain team to make the selection and submit a PR.
3. **Community PRs welcome** — Chain teams and community members may submit PRs, provided domain parameters are correct and the selection aligns with the chain's ecosystem.

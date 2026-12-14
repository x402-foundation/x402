# Clearing Client Example

A fetch-based client using `@x402/base` and `@x402/fetch` to pay for x402-protected endpoints via the **clearing** payment scheme on Base Sepolia (`eip155:84532`).

## Prerequisites

- Node.js 22+ and pnpm 11.1.1
- A running resource server advertising the `clearing` scheme on Base Sepolia (`eip155:84532`)
- A Base Sepolia wallet funded with test ETH (for deposit/withdraw gas) and test USDC

## Setup

```bash
cp .env.example .env
# Set EVM_PRIVATE_KEY in .env.

cd ../..
pnpm install && pnpm build
cd clients/clearing
```

By default, `ClearingEvmScheme` uses the canonical Base Sepolia clearing deployment built into `@x402/base`. Set `CLEARING_OPERATOR_URL` (and optionally `CLEARING_ACCESS_KEY`) only when targeting a custom or devnet clearing operator.

## Usage

| Command             | Description                                                |
| ------------------- | ---------------------------------------------------------- |
| `pnpm dev`          | Run sequential paid requests using `EVM_PRIVATE_KEY`       |
| `pnpm dev:balance`  | Check spendable and received clearing balance              |
| `pnpm dev:deposit`  | Approve and deposit USDC into clearing (`-- <amount>`)     |
| `pnpm dev:withdraw` | Withdraw spendable USDC to wallet (`-- <amount>` or `all`) |

### 1. Deposit USDC into Clearing

Fund the payer's clearing balance before running `pnpm dev` (Base Sepolia `minimumDeposit()` is 1 USDC):

```bash
pnpm dev:deposit -- 1.01
```

`scheme.deposit(...)` approves USDC, calls `deposit` on the settlement contract, and waits until the operator reports the updated `open.spendable` balance.

### 2. Send Paid Requests

```bash
pnpm dev
```

### 3. Withdraw USDC from Clearing

```bash
pnpm dev:withdraw -- 0.5
pnpm dev:withdraw -- all
```

`scheme.withdraw(...)` signs an EIP-712 withdrawal request, submits it to the operator, waits until the epoch payout is ready, and submits `withdrawPayout` on Base Sepolia.

## Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `EVM_PRIVATE_KEY` | yes | Base Sepolia payer private key (`0x`-prefixed 32-byte hex) |
| `RESOURCE_SERVER_URL` | no | Resource server base URL (default `http://localhost:4021`) |
| `ENDPOINT_PATH` | no | Protected endpoint path (default `/weather`) |
| `MAX_PER_PAYMENT` | no | Per-payment spend cap for amount + operator fee (default `$1`) |
| `NUMBER_OF_REQUESTS` | no | Number of sequential requests to send (default `3`) |
| `EVM_RPC_URL` | no | Base Sepolia JSON-RPC override for deposit/withdraw transactions |
| `CLEARING_OPERATOR_URL` | no | Custom clearing operator URL override (defaults to canonical Base) |
| `CLEARING_ACCESS_KEY` | no | Optional operator access key (`Micropayments-Key`) |

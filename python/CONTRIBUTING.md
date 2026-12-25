# Python SDK Contributing Guide

Guide for developing and contributing to the x402 Python SDK.

## Contents

- [Repository Structure](#repository-structure)
- [Development Setup](#development-setup)
- [Development Workflow](#development-workflow)
- [Adding Features](#adding-features)
- [Testing](#testing)
- [Code Quality](#code-quality)
- [Changelog](#changelog)

## Repository Structure

The Python SDK is a single package using `uv` for dependency management.

```
python/
└── x402/
    ├── pyproject.toml
    ├── uv.lock
    ├── __init__.py                  # Public exports
    ├── client.py                    # x402Client / x402ClientSync
    ├── server.py                    # x402ResourceServer / x402ResourceServerSync
    ├── facilitator.py               # x402Facilitator / x402FacilitatorSync
    ├── client_base.py               # Client base classes and internal types
    ├── server_base.py               # Server base classes and internal types
    ├── facilitator_base.py          # Facilitator base classes and internal types
    ├── interfaces.py                # Scheme protocol definitions
    ├── payment_flow.py              # Payment-flow phase tables and 402 wire-extra helpers
    ├── hook_adapters.py             # Scheme and extension lifecycle hook adapters
    ├── hook_policy.py               # Hook mutation policy guards
    ├── pending_settlement_store.py  # Pending-settlement store shared by EVM and SVM
    ├── schemas/                     # Payment, response, hook, error and config types
    ├── mechanisms/                  # Per-chain payment mechanisms
    │   ├── evm/
    │   ├── svm/
    │   ├── canton/
    │   ├── cardano/
    │   └── tvm/
    ├── extensions/                  # Protocol extensions (for example bazaar, payment_identifier)
    ├── http/
    │   ├── clients/                 # httpx and requests clients
    │   ├── middleware/              # FastAPI and Flask middleware
    │   └── paywall/                 # Paywall HTML templates
    ├── mcp/                         # MCP client and server support
    ├── changelog.d/                 # Towncrier changelog fragments
    └── tests/
        ├── unit/
        ├── integrations/
        └── mocks/
```

## Development Setup

### Prerequisites

- Python >= 3.10
- [uv](https://docs.astral.sh/uv/) (recommended) or pip

### Installation with uv

```bash
cd python/x402

# Install uv if you don't have it
curl -LsSf https://astral.sh/uv/install.sh | sh

# Install dependencies
uv sync --all-extras --dev
```

### Installation with pip

```bash
cd python/x402
pip install -e ".[dev]"
```

## Development Workflow

### Common Commands

From the `python/x402/` directory:

| Command | Description |
|---------|-------------|
| `uv sync --dev` | Install/update dependencies |
| `uv run pytest` | Run tests |
| `uvx ruff check` | Lint code |
| `uvx ruff check --fix` | Lint and fix |
| `uvx ruff format` | Format code |

### Running the Package Locally

```bash
# Install in development mode
uv sync --dev

# Import and use
uv run python -c "from x402 import PaymentRequirements; print(PaymentRequirements)"
```

## Adding Features

### Adding a New HTTP Client

To add support for a new HTTP client library:

1. Create a new module in `http/clients/` (for example `http/clients/your_client.py`). Wrap the library and delegate 402 handling to `x402HTTPClient` (async) or `x402HTTPClientSync` (sync) from `http/x402_http_client.py`. Use `http/clients/httpx.py` (async) and `http/clients/requests.py` (sync) as references.

2. Add an optional dependency extra for the library in `pyproject.toml`, next to the existing `httpx` and `requests` extras:

```toml
[project.optional-dependencies]
your_client = ["your-client>=1.0.0"]
```

3. Export the public names from `http/clients/__init__.py`, following the existing pattern there.

4. Add tests in `tests/unit/http/clients/`.

### Adding a New Framework Middleware

To add middleware for a new web framework:

1. Create a new module in `http/middleware/` (for example `http/middleware/your_framework.py`). Use `http/middleware/fastapi.py` (async) and `http/middleware/flask.py` (sync) as references.

2. Implement an adapter for the framework's request object that satisfies the `HTTPAdapter` protocol in `http/types.py` (`get_header`, `get_method`, `get_path`, `get_url`, `get_accept_header`, `get_user_agent`). See `FastAPIAdapter` and `FlaskAdapter`.

3. Delegate the payment flow to `x402HTTPResourceServer` (async frameworks) or `x402HTTPResourceServerSync` (sync frameworks) from `http/x402_http_server.py`:
   - Build the request context from your adapter and call `process_http_request` for protected routes
   - Convert the returned response instructions into your framework's response type when payment is missing or invalid (for example a 402)
   - Settle the payment after the protected handler succeeds, as `payment_middleware` does in the FastAPI and Flask modules

4. Add the framework as an optional extra in `pyproject.toml`, next to the existing `flask` and `fastapi` extras:

```toml
[project.optional-dependencies]
your_framework = ["your-framework>=1.0.0"]
```

5. Add tests in `tests/unit/http/middleware/`.

### Adding a New Chain Mechanism

See [New Chains](../CONTRIBUTING.md#new-chains) in the root contributing guide for protocol-level requirements.

To add support for a new blockchain in Python:

1. Create `mechanisms/your_chain/` with one subpackage per payment scheme (for example `mechanisms/your_chain/exact/`). Use `mechanisms/evm/exact/` and `mechanisms/svm/exact/` as references. Each contains `client.py`, `server.py`, `facilitator.py` and `register.py`.

2. Implement the scheme interfaces from `interfaces.py`:
   - `SchemeNetworkClient` in `client.py`
   - `SchemeNetworkServer` in `server.py`
   - `SchemeNetworkFacilitator` in `facilitator.py`

3. Add registration helpers in `register.py`, following `register_exact_evm_client`, `register_exact_evm_server` and `register_exact_evm_facilitator` in `mechanisms/evm/exact/register.py`.

4. Add an optional extra for the chain's dependencies in `pyproject.toml`, next to the existing `evm`, `svm` and `cardano` extras.

5. Add tests in `tests/unit/mechanisms/your_chain/`.

## Testing

### Running Tests

```bash
# All tests
uv run pytest

# Specific test file
uv run pytest tests/unit/core/test_client.py

# Specific test
uv run pytest tests/unit/core/test_client.py -k test_register_v2_scheme

# With verbose output
uv run pytest -v

# With coverage
uv run pytest --cov=x402
```

### Test Organization

```
tests/
├── conftest.py
├── mocks/
├── unit/
│   ├── core/          # client, server, facilitator, hooks
│   ├── extensions/
│   ├── http/
│   ├── mcp/
│   ├── mechanisms/
│   └── schemas/
└── integrations/      # Exercise real RPC endpoints (see below)
```

### Async Tests

The package uses `pytest-asyncio` in its default (strict) mode, so async tests need the `asyncio` marker:

```python
import pytest

@pytest.mark.asyncio
async def test_async_operation():
    result = await some_async_function()
    assert result is not None
```

### Integration Tests

Tests under `tests/integrations/` exercise real RPC endpoints and require
test credentials. They are skipped automatically when the required
environment variables are not set, so a missing `.env` only disables those
tests — unit tests still run normally.

`tests/conftest.py` loads `.env` automatically, searching (in order):

1. `python/x402/.env`
2. the repository root `.env`

Create one and populate the variables for the chains you want to cover:

```bash
cd python/x402
cat > .env <<'EOF'
# EVM (Base Sepolia testnet by default)
EVM_CLIENT_PRIVATE_KEY=
EVM_FACILITATOR_PRIVATE_KEY=
EVM_RESOURCE_SERVER_ADDRESS=
# Optional: override the RPC endpoint
# EVM_RPC_URL=https://sepolia.base.org

# SVM (Solana)
SVM_CLIENT_PRIVATE_KEY=
SVM_FACILITATOR_PRIVATE_KEY=
SVM_FACILITATOR_ADDRESS=
SVM_RESOURCE_SERVER_ADDRESS=
SVM_RPC_URL=
EOF
```

See `tests/integrations/test_evm.py`, `test_mcp_evm.py`, and `test_svm.py`
for the authoritative list of variables each suite reads.

## Code Quality

### Linting

The project uses [Ruff](https://docs.astral.sh/ruff/) for linting:

```bash
# Check for issues
uvx ruff check

# Fix auto-fixable issues
uvx ruff check --fix
```

### Formatting

```bash
uvx ruff format
```

### Type Hints

The package uses Pydantic for runtime validation and includes `py.typed` for type checker support. All public APIs should have type hints:

```python
def create_payment(
    amount: str,
    pay_to: str,
    network: str = "eip155:8453"
) -> PaymentRequirements:
    ...
```

## Changelog

These instructions apply to the **`python/x402` package (v2)**.

For **user-facing changes** (behavior changes, bug fixes, new features, removals), add a Towncrier fragment:

- Location: `python/x402/changelog.d/<PR>.<type>.md`
- Naming convention: `<PR>.<type>.md` (for example, `123.bugfix.md`)
- Allowed types: `feature|bugfix|doc|removal|misc`

Create a fragment (from `python/x402/`):

```bash
uv run towncrier create --content "Fixed ..." 123.bugfix.md
```

### Building the Changelog (Maintainers)

During release, consolidate fragments:

```bash
uv run towncrier build --yes --version=X.Y.Z
```

## Examples

Examples live in `examples/python/`. When adding a new example:

1. Create a directory under the appropriate category (`clients/`, `servers/`, `facilitator/`)
2. Add a `pyproject.toml` with dependencies
3. Add a `README.md` with setup and run instructions

## Publishing

Package publishing to PyPI is handled by maintainers via GitHub Actions. Version bumps are made in `pyproject.toml`.

## Getting Help

- Open an issue on GitHub
- Check the [examples](../examples/python/) for usage patterns
- Reference the [README](x402/README.md) for API documentation

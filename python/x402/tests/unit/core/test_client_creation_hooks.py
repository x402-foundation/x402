"""Payment creation hooks: one identity per call, and cleanup after a before-hook rejection.

Mirrors typescript/packages/core/test/unit/client/x402Client.creationHooks.test.ts and
go/client_creation_hooks_test.go. Every case runs on the async and the sync client and on
the V1 and the V2 path.
"""

import asyncio
import gc
import queue
import threading
import weakref

import pytest

from x402 import x402Client, x402ClientSync
from x402.schemas import (
    AbortResult,
    PaymentAbortedError,
    PaymentCreatedContext,
    PaymentCreationCall,
    PaymentCreationContext,
    PaymentCreationFailureContext,
    PaymentPayload,
    PaymentRequired,
    PaymentRequirements,
)
from x402.schemas.hooks import RecoveredPayloadResult
from x402.schemas.v1 import PaymentPayloadV1, PaymentRequiredV1, PaymentRequirementsV1

KINDS = ["async", "sync"]
VERSIONS = [1, 2]
EXTENSION_KEY = "budget"


class _Scheme:
    """V1 and V2 scheme with optional hooks and a settable creation step."""

    scheme = "exact"

    def __init__(self, version: int, scheme_hooks: dict | None = None, create=None):
        self._version = version
        self._create = create
        self.create_calls = 0
        if scheme_hooks is not None:
            self.scheme_hooks = scheme_hooks
        if version == 1:
            # V1 schemes take the requirements only.
            self.create_payment_payload = self._create_v1

    def find_default_asset(self, asset, _network=None):
        return {"asset": asset, "decimals": 6, "symbol": "MOCK"}

    def _run(self):
        self.create_calls += 1
        if self._create is not None:
            self._create()
        return {"signature": "0xmock"}

    def create_payment_payload(self, requirements, context=None):
        return self._run()

    def _create_v1(self, requirements):
        return self._run()


class _Extension:
    key = EXTENSION_KEY

    def __init__(self, hooks):
        self.hooks = hooks


class _ExtensionHooks:
    """Extension hooks take the declaration first, then the context."""

    def __init__(self, before=None, after=None, failure=None):
        if before is not None:
            self.on_before_payment_creation = lambda _declaration, ctx: before(ctx)
        if after is not None:
            self.on_after_payment_creation = lambda _declaration, ctx: after(ctx)
        if failure is not None:
            self.on_payment_creation_failure = lambda _declaration, ctx: failure(ctx)


def _client(kind: str, version: int, scheme: _Scheme):
    client = x402Client() if kind == "async" else x402ClientSync()
    if version == 1:
        return client.register_v1("base-sepolia", scheme)
    return client.register("eip155:8453", scheme)


def _payment_required(version: int):
    if version == 1:
        return PaymentRequiredV1(
            x402_version=1,
            accepts=[
                PaymentRequirementsV1(
                    scheme="exact",
                    network="base-sepolia",
                    max_amount_required="1000",
                    resource="https://example.com/paid",
                    pay_to="0x1234567890123456789012345678901234567890",
                    max_timeout_seconds=300,
                    asset="0x0000000000000000000000000000000000000000",
                )
            ],
        )
    return PaymentRequired(
        x402_version=2,
        accepts=[
            PaymentRequirements(
                scheme="exact",
                network="eip155:8453",
                asset="0x0000000000000000000000000000000000000000",
                amount="1000",
                pay_to="0x1234567890123456789012345678901234567890",
                max_timeout_seconds=300,
            )
        ],
        extensions={EXTENSION_KEY: {}},
    )


def _recovered_payload(version: int):
    if version == 1:
        return PaymentPayloadV1(
            x402_version=1, scheme="exact", network="base-sepolia", payload={"recovered": True}
        )
    return PaymentPayload(
        x402_version=2,
        payload={"recovered": True},
        accepted=_payment_required(2).accepts[0],
    )


def _create(client, payment_required):
    """Create a payment on either client from a plain test function."""
    if isinstance(client, x402Client):
        return asyncio.run(client.create_payment_payload(payment_required))
    return client.create_payment_payload(payment_required)


@pytest.mark.parametrize("version", VERSIONS)
@pytest.mark.parametrize("kind", KINDS)
class TestSharedCall:
    def test_manual_scheme_and_extension_hooks_share_one_call(self, kind, version):
        contexts: list = []

        def record(ctx):
            contexts.append(ctx)

        scheme = _Scheme(
            version,
            {"on_before_payment_creation": record, "on_after_payment_creation": record},
        )
        client = _client(kind, version, scheme)
        client.on_before_payment_creation(record)
        client.on_after_payment_creation(record)
        client.register_extension(_Extension(_ExtensionHooks(before=record, after=record)))
        payment_required = _payment_required(version)

        payload = _create(client, payment_required)

        # V1 challenges declare no extensions, so extension hooks do not run there.
        assert len(contexts) == (6 if version == 2 else 4)
        call = contexts[0].call
        assert isinstance(call, PaymentCreationCall)
        for ctx in contexts:
            assert ctx.call is call
            assert ctx.payment_required is payment_required
        assert [c.payment_payload for c in contexts if isinstance(c, PaymentCreatedContext)] == [
            payload
        ] * (len(contexts) // 2)

        _create(client, payment_required)
        assert contexts[len(contexts) // 2].call is not call

    def test_failure_hooks_get_the_call_of_the_before_hooks(self, kind, version):
        failure = RuntimeError("scheme failed")

        def fail():
            raise failure

        seen: list = []
        scheme = _Scheme(
            version,
            {"on_payment_creation_failure": lambda ctx: seen.append(ctx.call)},
            create=fail,
        )
        client = _client(kind, version, scheme)
        client.on_before_payment_creation(lambda ctx: seen.append(ctx.call))
        client.on_payment_creation_failure(lambda ctx: seen.append(ctx.call))

        with pytest.raises(RuntimeError) as raised:
            _create(client, _payment_required(version))

        assert raised.value is failure
        assert len(seen) == 3
        assert seen[0] is seen[1] is seen[2]


class _FirstFailsWhileSecondCreates:
    """Creation step for two overlapping calls: the first fails once both have started."""

    def __init__(self, failure: Exception):
        self.failure = failure
        self.both_started = threading.Event()
        self.release_second = threading.Event()
        self._lock = threading.Lock()
        self._attempts = 0

    def __call__(self):
        with self._lock:
            self._attempts += 1
            attempt = self._attempts
        if attempt == 2:
            self.both_started.set()
        assert self.both_started.wait(timeout=5)
        if attempt == 1:
            raise self.failure
        assert self.release_second.wait(timeout=5)


class _Reservations:
    """What a budget hook would keep: one hold per call, released by that call's hooks."""

    def __init__(self):
        self._lock = threading.Lock()
        self.holds: set[PaymentCreationCall] = set()
        self.released: list[bool] = []
        self.failed: list[PaymentCreationCall] = []

    def hold(self, ctx):
        with self._lock:
            self.holds.add(ctx.call)

    def release(self, ctx):
        with self._lock:
            self.released.append(ctx.call in self.holds)
            self.holds.discard(ctx.call)
            if isinstance(ctx, PaymentCreationFailureContext):
                self.failed.append(ctx.call)


@pytest.mark.parametrize("version", VERSIONS)
class TestConcurrentCalls:
    """Two calls with the same requirements overlap and the first one fails."""

    def _setup(self, kind, version):
        failure = RuntimeError("scheme failed")
        create = _FirstFailsWhileSecondCreates(failure)
        reservations = _Reservations()
        client = _client(kind, version, _Scheme(version, create=create))
        client.on_before_payment_creation(reservations.hold)
        client.on_after_payment_creation(reservations.release)
        client.on_payment_creation_failure(reservations.release)
        return client, create, reservations, failure

    def _assert_only_the_failed_call_was_released(self, reservations):
        assert len(reservations.holds) == 1
        assert reservations.released == [True]
        assert len(reservations.failed) == 1
        assert reservations.failed[0] not in reservations.holds

    @pytest.mark.asyncio
    async def test_async_client(self, version):
        client, create, reservations, failure = self._setup("async", version)
        payment_required = _payment_required(version)
        tasks = [
            asyncio.ensure_future(client.create_payment_payload(payment_required)) for _ in range(2)
        ]
        try:
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            assert len(done) == 1 and len(pending) == 1
            assert done.pop().exception() is failure
            self._assert_only_the_failed_call_was_released(reservations)
        finally:
            create.release_second.set()
        await pending.pop()
        assert reservations.holds == set()
        assert reservations.released == [True, True]

    def test_sync_client_from_threads(self, version):
        client, create, reservations, failure = self._setup("sync", version)
        payment_required = _payment_required(version)
        results: queue.Queue = queue.Queue()

        def run():
            try:
                results.put(client.create_payment_payload(payment_required))
            except Exception as error:
                results.put(error)

        threads = [threading.Thread(target=run) for _ in range(2)]
        for thread in threads:
            thread.start()
        try:
            assert results.get(timeout=5) is failure
            self._assert_only_the_failed_call_was_released(reservations)
        finally:
            create.release_second.set()
        for thread in threads:
            thread.join(timeout=5)
        assert not isinstance(results.get(timeout=5), Exception)
        assert reservations.holds == set()
        assert reservations.released == [True, True]


def _rejection_cases():
    for kind in KINDS:
        for version in VERSIONS:
            # V1 challenges declare no extensions, so an extension cannot reject there.
            sources = ["manual", "scheme"] + (["extension"] if version == 2 else [])
            for source in sources:
                for mode in ["abort", "raise"]:
                    yield kind, version, source, mode


@pytest.mark.parametrize("kind,version,source,mode", list(_rejection_cases()))
def test_before_hook_rejection_runs_failure_hooks_for_cleanup_only(kind, version, source, mode):
    """Every failure hook is notified; none can recover the payment or replace the rejection."""
    rejection = RuntimeError("approval failed")
    holds: set[PaymentCreationCall] = set()
    order: list[str] = []
    released: list[bool] = []
    failures: list[PaymentCreationFailureContext] = []
    after_calls: list = []

    def stop(ctx):
        if mode == "raise":
            raise rejection
        return AbortResult(reason="approval denied")

    def manual_failure_raises(ctx):
        order.append("manual-failure-raises")
        raise RuntimeError("cleanup failed")

    def manual_failure_recovers(ctx):
        order.append("manual-failure-recovers")
        return RecoveredPayloadResult(payload=_recovered_payload(version))

    def scheme_failure_releases(ctx):
        order.append("scheme-failure")
        failures.append(ctx)
        released.append(ctx.call in holds)
        holds.discard(ctx.call)

    def extension_failure(ctx):
        order.append("extension-failure")
        return RecoveredPayloadResult(payload=_recovered_payload(version))

    scheme_hooks = {"on_payment_creation_failure": scheme_failure_releases}
    if source == "scheme":
        scheme_hooks["on_before_payment_creation"] = stop
    scheme = _Scheme(version, scheme_hooks)
    client = _client(kind, version, scheme)
    client.on_before_payment_creation(lambda ctx: holds.add(ctx.call))
    if source == "manual":
        client.on_before_payment_creation(stop)
    client.on_before_payment_creation(lambda ctx: order.append("later-manual-before"))
    client.on_payment_creation_failure(manual_failure_raises)
    client.on_payment_creation_failure(manual_failure_recovers)
    client.register_extension(
        _Extension(
            _ExtensionHooks(
                before=stop if source == "extension" else None,
                failure=extension_failure,
            )
        )
    )
    client.on_after_payment_creation(after_calls.append)

    for _ in range(2):
        if mode == "raise":
            with pytest.raises(RuntimeError) as raised:
                _create(client, _payment_required(version))
            assert raised.value is rejection
        else:
            with pytest.raises(PaymentAbortedError, match="approval denied"):
                _create(client, _payment_required(version))
        assert holds == set()

    expected = ["manual-failure-raises", "manual-failure-recovers", "scheme-failure"]
    if version == 2:
        expected.append("extension-failure")
    if source != "manual":
        # Manual hooks run before scheme and extension hooks.
        expected.insert(0, "later-manual-before")
    assert order == expected * 2
    assert released == [True, True]
    for ctx in failures:
        assert ctx.payment_payload is None
        if mode == "raise":
            assert ctx.error is rejection
        else:
            assert isinstance(ctx.error, PaymentAbortedError)
    assert scheme.create_calls == 0
    assert after_calls == []


@pytest.mark.parametrize("version", VERSIONS)
@pytest.mark.parametrize("kind", KINDS)
class TestFailureAfterBeforeHooks:
    """Failures after the before hooks keep normal recovery."""

    def _failing_client(self, kind, version, failure):
        def fail():
            raise failure

        scheme = _Scheme(version, create=fail)
        return _client(kind, version, scheme), scheme

    def test_failure_hook_recovers(self, kind, version):
        failure = RuntimeError("scheme failed")
        client, scheme = self._failing_client(kind, version, failure)
        recovered = _recovered_payload(version)
        before_calls: list = []
        later_failure_hooks: list = []

        def recover(ctx):
            assert ctx.call is before_calls[0]
            assert ctx.error is failure
            return RecoveredPayloadResult(payload=recovered)

        client.on_before_payment_creation(lambda ctx: before_calls.append(ctx.call))
        client.on_payment_creation_failure(recover)
        client.on_payment_creation_failure(later_failure_hooks.append)

        assert _create(client, _payment_required(version)) is recovered
        assert scheme.create_calls == 1
        assert later_failure_hooks == [], "the first recovery ends the failure hooks"

    def test_failure_hook_error_is_raised(self, kind, version):
        client, _scheme = self._failing_client(kind, version, RuntimeError("scheme failed"))
        hook_error = RuntimeError("recovery failed")

        def fail_again(ctx):
            raise hook_error

        client.on_payment_creation_failure(fail_again)

        with pytest.raises(RuntimeError) as raised:
            _create(client, _payment_required(version))
        assert raised.value is hook_error


class TestContextCompatibility:
    """The new ``call`` field must not change how the contexts are built or compared."""

    def test_positional_construction_is_unchanged(self):
        payment_required = _payment_required(2)
        selected = payment_required.accepts[0]
        payload = _recovered_payload(2)
        error = RuntimeError("failed")

        assert PaymentCreationContext(payment_required, selected).selected_requirements is selected
        assert PaymentCreatedContext(payment_required, selected, payload).payment_payload is payload
        failure = PaymentCreationFailureContext(payment_required, selected, error, payload)
        assert failure.error is error
        assert failure.payment_payload is payload

    def test_call_defaults_to_a_new_identity_and_is_not_compared(self):
        payment_required = _payment_required(2)
        selected = payment_required.accepts[0]
        first = PaymentCreationContext(payment_required, selected)
        second = PaymentCreationContext(payment_required, selected)

        assert first.call is not second.call
        assert first == second

    def test_call_is_not_part_of_repr(self):
        payment_required = _payment_required(2)
        selected = payment_required.accepts[0]
        contexts = [
            PaymentCreationContext(payment_required, selected),
            PaymentCreatedContext(payment_required, selected, _recovered_payload(2)),
            PaymentCreationFailureContext(payment_required, selected, RuntimeError("failed")),
        ]

        for ctx in contexts:
            assert "call=" not in repr(ctx)
            assert "PaymentCreationCall" not in repr(ctx)
        assert repr(contexts[0]) == repr(PaymentCreationContext(payment_required, selected))

    def test_call_works_as_a_weak_key(self):
        call = PaymentCreationCall()
        reservations: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()
        reservations[call] = "held"

        assert reservations[call] == "held"
        del call
        gc.collect()
        assert len(reservations) == 0

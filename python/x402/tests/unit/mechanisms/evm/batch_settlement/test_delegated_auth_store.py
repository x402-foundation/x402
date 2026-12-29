"""Unit tests for `InMemoryDelegatedAuthStore`."""

from __future__ import annotations

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.storage import (
        DelegatedAuthBatchGetter,
        DelegatedAuthBinding,
        DelegatedAuthIdentityConflictError,
        InMemoryDelegatedAuthStore,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:8453"
CHANNEL_ID = "0x" + "ab" * 32
RECEIVER = "0x3333333333333333333333333333333333333333"


def _binding(identity: str = "project-a", token: str = "token-a") -> DelegatedAuthBinding:
    return DelegatedAuthBinding(
        channel_id=CHANNEL_ID,
        network=NETWORK,
        caller_identity=identity,
        receiver=RECEIVER,
        open_token=token,
    )


class TestInMemoryDelegatedAuthStore:
    def test_first_writer_wins_and_get_hides_open_token(self):
        store = InMemoryDelegatedAuthStore()

        assert store.bind(_binding("project-a")) is True
        with pytest.raises(DelegatedAuthIdentityConflictError):
            store.bind(_binding("project-b", token="token-b"))

        stored = store.get(CHANNEL_ID, NETWORK)
        assert stored is not None
        assert stored.caller_identity == "project-a"
        assert stored.receiver == RECEIVER
        assert stored.open_token == ""

    def test_get_is_case_insensitive_on_channel_id_and_scoped_to_network(self):
        store = InMemoryDelegatedAuthStore()
        store.bind(_binding())

        assert store.get(CHANNEL_ID.upper().replace("0X", "0x"), NETWORK) is not None
        assert store.get(CHANNEL_ID, "eip155:84532") is None

    def test_get_returns_a_copy(self):
        store = InMemoryDelegatedAuthStore()
        store.bind(_binding())

        store.get(CHANNEL_ID, NETWORK).caller_identity = "tampered"  # type: ignore[union-attr]

        assert store.get(CHANNEL_ID, NETWORK).caller_identity == "project-a"  # type: ignore[union-attr]

    def test_rebinding_the_same_identity_returns_false_and_clears_the_open_token(self):
        store = InMemoryDelegatedAuthStore()
        store.bind(_binding("project-a", token="token-a"))

        assert store.bind(_binding("project-a", token="token-b")) is False

        store.revert_bind(CHANNEL_ID, NETWORK, "token-a")
        store.revert_bind(CHANNEL_ID, NETWORK, "token-b")
        assert store.get(CHANNEL_ID, NETWORK) is not None

    def test_revert_bind_deletes_only_on_a_matching_non_empty_token(self):
        store = InMemoryDelegatedAuthStore()
        store.bind(_binding(token="token-a"))

        store.revert_bind(CHANNEL_ID, NETWORK, "")
        store.revert_bind(CHANNEL_ID, NETWORK, "other-token")
        assert store.get(CHANNEL_ID, NETWORK) is not None

        store.revert_bind(CHANNEL_ID, NETWORK, "token-a")
        assert store.get(CHANNEL_ID, NETWORK) is None

    def test_revert_bind_never_deletes_a_binding_created_without_a_token(self):
        store = InMemoryDelegatedAuthStore()
        store.bind(_binding(token=""))

        store.revert_bind(CHANNEL_ID, NETWORK, "")

        assert store.get(CHANNEL_ID, NETWORK) is not None

    def test_get_many_returns_only_bound_channels_keyed_by_lowercase_id(self):
        store = InMemoryDelegatedAuthStore()
        store.bind(_binding())
        unbound = "0x" + "cd" * 32

        assert isinstance(store, DelegatedAuthBatchGetter)
        found = store.get_many([CHANNEL_ID.replace("ab", "AB"), unbound], NETWORK)

        assert list(found) == [CHANNEL_ID]
        assert found[CHANNEL_ID].open_token == ""

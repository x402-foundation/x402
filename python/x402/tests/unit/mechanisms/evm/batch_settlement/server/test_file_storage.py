"""Unit tests for the file-backed server channel storage."""

from __future__ import annotations

import json
import multiprocessing
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.errors import ERR_INVALID_CHANNEL_ID
    from x402.mechanisms.evm.batch_settlement.storage.file_storage import (
        _is_stale_lock,
        acquire_exclusive_file,
    )
    from x402.mechanisms.evm.batch_settlement.server.file_storage import (
        FileChannelStorage,
        FileChannelStorageOptions,
    )
    from x402.mechanisms.evm.batch_settlement.server.storage import Channel
    from x402.mechanisms.evm.batch_settlement.types import ChannelConfig
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)

TEST_CH_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
TEST_CH_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"


def _sample_channel(channel_id: str = TEST_CH_A, balance: str = "100") -> Channel:
    return Channel(
        channel_id=channel_id,
        channel_config=ChannelConfig(
            payer="0x" + "11" * 20,
            payer_authorizer="0x" + "00" * 20,
            receiver="0x" + "22" * 20,
            receiver_authorizer="0x" + "44" * 20,
            token="0x" + "55" * 20,
            withdraw_delay=900,
            salt="0x" + "00" * 31 + "01",
        ),
        balance=balance,
    )


class TestFileChannelStorage:
    def test_get_missing_returns_none(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        assert s.get(TEST_CH_A) is None

    def test_set_then_get_round_trips(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        ch = _sample_channel(TEST_CH_A, "100")
        s.update_channel(TEST_CH_A, lambda _: ch)

        got = s.get(TEST_CH_A)
        assert got is not None
        assert got.channel_id == TEST_CH_A
        assert got.balance == "100"

    def test_files_are_stored_under_server_subdir(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        upper = "0x" + "AB" * 32
        s.update_channel(upper, lambda _: _sample_channel(upper))
        expected = tmp_path / "server" / f"{upper.lower()}.json"
        assert expected.exists()

    def test_list_returns_all_channels(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A))
        s.update_channel(TEST_CH_B, lambda _: _sample_channel(TEST_CH_B))

        ids = sorted(c.channel_id for c in s.list())
        assert ids == [TEST_CH_A, TEST_CH_B]

    def test_list_on_missing_directory_returns_empty(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path / "nope")))
        assert s.list() == []

    def test_delete_via_update(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A))
        result = s.update_channel(TEST_CH_A, lambda _: None)
        assert result.status == "deleted"
        assert s.get(TEST_CH_A) is None
        assert not (tmp_path / "server" / f"{TEST_CH_A}.json").exists()

    def test_str_directory_argument(self, tmp_path: Path):
        # Constructor accepts a bare string in addition to FileChannelStorageOptions.
        s = FileChannelStorage(str(tmp_path))  # type: ignore[arg-type]
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A))
        assert s.get(TEST_CH_A) is not None

    def test_overwrite_persists_latest_value(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A, "100"))
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A, "999"))

        got = s.get(TEST_CH_A)
        assert got is not None and got.balance == "999"

    def test_malformed_id_raises(self, tmp_path: Path):
        s = FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))
        with pytest.raises(ValueError, match=ERR_INVALID_CHANNEL_ID):
            s.update_channel("../../evil", lambda _: _sample_channel())
        assert list((tmp_path).rglob("*")) == [] or not any(
            p.suffix == ".json" for p in tmp_path.rglob("*")
        )


def _dead_pid() -> int:
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    return proc.pid


def _write_marker(path: Path, pid: int) -> None:
    path.write_text(json.dumps({"pid": pid, "token": "t", "createdAt": 0}), encoding="utf-8")


def _contend(lock_path: str, section_path: str, iterations: int, out) -> None:
    violations = 0
    for _ in range(iterations):
        with acquire_exclusive_file(Path(lock_path), max_attempts=2000, retry_interval_s=0.001):
            try:
                fd = os.open(section_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                violations += 1
            else:
                os.close(fd)
                time.sleep(0.001)
                os.unlink(section_path)
    out.put(violations)


class TestAcquireExclusiveFile:
    def test_missing_marker_is_not_stale(self, tmp_path: Path):
        assert _is_stale_lock(tmp_path / "gone.lock", 30_000) is False

    def test_dead_owner_is_stale(self, tmp_path: Path):
        lock = tmp_path / "a.lock"
        _write_marker(lock, _dead_pid())
        assert _is_stale_lock(lock, 30_000) is True

    def test_release_removes_own_marker(self, tmp_path: Path):
        lock = tmp_path / "a.lock"
        with acquire_exclusive_file(lock):
            assert lock.exists()
        assert not lock.exists()

    def test_release_keeps_marker_replaced_by_another_holder(self, tmp_path: Path):
        lock = tmp_path / "a.lock"
        with acquire_exclusive_file(lock):
            lock.unlink()
            _write_marker(lock, os.getpid())
        assert lock.exists()

    def test_reclaims_dead_owner_marker(self, tmp_path: Path):
        lock = tmp_path / "a.lock"
        _write_marker(lock, _dead_pid())
        with acquire_exclusive_file(lock, max_attempts=5):
            assert json.loads(lock.read_text())["pid"] == os.getpid()

    def test_live_owner_is_not_stolen(self, tmp_path: Path):
        lock = tmp_path / "a.lock"
        _write_marker(lock, os.getpid())
        with pytest.raises(TimeoutError):
            with acquire_exclusive_file(lock, max_attempts=3, retry_interval_s=0.001):
                pass
        assert lock.exists()

    def test_concurrent_reclaimers_of_dead_owner_are_mutually_exclusive(self, tmp_path: Path):
        lock = tmp_path / "a.lock"
        section = tmp_path / "section"
        ctx = multiprocessing.get_context("spawn")
        for _ in range(5):
            _write_marker(lock, _dead_pid())
            out = ctx.Queue()
            procs = [
                ctx.Process(target=_contend, args=(str(lock), str(section), 20, out))
                for _ in range(6)
            ]
            for p in procs:
                p.start()
            violations = sum(out.get(timeout=60) for _ in procs)
            for p in procs:
                p.join(timeout=60)
            assert violations == 0
            assert not lock.exists()
        assert sorted(p.name for p in tmp_path.iterdir()) == []

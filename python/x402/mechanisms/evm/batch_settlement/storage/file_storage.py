"""File-backed channel and admission-lock storage."""

from __future__ import annotations

import json
import os
import secrets
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX platforms
    fcntl = None  # type: ignore[assignment]

from ..storage_utils import read_json_file, resolve_within_dir, write_json_atomic
from ..utils import normalize_channel_id
from .channel import Channel, ChannelUpdate, ChannelUpdateResult

FILE_LOCK_MAX_ATTEMPTS = 50
FILE_LOCK_RETRY_INTERVAL_S = 0.01
FILE_LOCK_STALE_MS = 30_000

_R = TypeVar("_R")


@dataclass
class FileChannelStorageOptions:
    directory: str


def _now_ms() -> int:
    return int(time.time() * 1000)


class FileChannelStorage:
    """File-backed storage writing ``{root}/server/{channelId}.json``.

    Admission holds live in ``{channelId}.hold`` sidecars, never on the channel record.
    """

    def __init__(self, options: FileChannelStorageOptions | str):
        self._root = options if isinstance(options, str) else options.directory
        self._process_lock = threading.Lock()
        self._hold_process_lock = threading.Lock()

    def _server_dir(self) -> Path:
        return Path(self._root) / "server"

    def _file_path(self, channel_id: str) -> Path:
        key = normalize_channel_id(channel_id)
        return resolve_within_dir(self._server_dir(), f"{key}.json")

    def _hold_path(self, channel_id: str) -> Path:
        key = normalize_channel_id(channel_id)
        return resolve_within_dir(self._server_dir(), f"{key}.hold")

    def get(self, channel_id: str) -> Channel | None:
        data = read_json_file(self._file_path(channel_id))
        if data is None:
            return None
        return Channel.from_dict(data)

    def list(self) -> list[Channel]:
        d = self._server_dir()
        if not d.exists():
            return []
        channels: list[Channel] = []
        for entry in sorted(d.iterdir(), key=lambda p: p.name):
            if entry.suffix != ".json":
                continue
            try:
                data = read_json_file(entry)
            except FileNotFoundError:
                continue
            if data is None:
                continue
            channels.append(Channel.from_dict(data))
        return sorted(channels, key=lambda c: c.channel_id)

    def update_channel(self, channel_id: str, update: ChannelUpdate) -> ChannelUpdateResult:
        path = self._file_path(channel_id)
        lock_path = Path(str(path) + ".lock")
        path.parent.mkdir(parents=True, exist_ok=True)
        with self._process_lock, acquire_exclusive_file(lock_path):
            data = read_json_file(path)
            current = Channel.from_dict(data) if data is not None else None

            next_ch = update(current)
            if next_ch is current:
                return ChannelUpdateResult(channel=current, status="unchanged")

            if next_ch is None:
                had_value = current is not None
                path.unlink(missing_ok=True)
                self._drop_hold(channel_id)
                return ChannelUpdateResult(
                    channel=None,
                    status="deleted" if had_value else "unchanged",
                )

            write_json_atomic(path, next_ch.to_dict())
            return ChannelUpdateResult(channel=next_ch, status="updated")

    def acquire(self, channel_id: str, pending_id: str, ttl_ms: int) -> bool:
        def run() -> bool:
            path = self._hold_path(channel_id)
            existing = _read_hold(path)
            if existing is not None and int(existing["expiresAt"]) > _now_ms():
                return False
            path.write_text(
                json.dumps({"pendingId": pending_id, "expiresAt": _now_ms() + ttl_ms}),
                encoding="utf-8",
            )
            return True

        return self._with_hold_lock(channel_id, run)

    def release(self, channel_id: str, pending_id: str) -> None:
        def run() -> None:
            path = self._hold_path(channel_id)
            hold = _read_hold(path)
            if hold is None or hold["pendingId"] != pending_id:
                return
            path.unlink(missing_ok=True)

        self._with_hold_lock(channel_id, run)

    def is_held(self, channel_id: str, pending_id: str | None = None) -> bool:
        def run() -> bool:
            hold = _read_hold(self._hold_path(channel_id))
            if hold is None or int(hold["expiresAt"]) <= _now_ms():
                return False
            return pending_id is None or hold["pendingId"] == pending_id

        return self._with_hold_lock(channel_id, run)

    def _drop_hold(self, channel_id: str) -> None:
        self._with_hold_lock(
            channel_id, lambda: self._hold_path(channel_id).unlink(missing_ok=True)
        )

    def _with_hold_lock(self, channel_id: str, fn: Callable[[], _R]) -> _R:
        lock_path = Path(str(self._hold_path(channel_id)) + ".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with self._hold_process_lock, acquire_exclusive_file(lock_path):
            return fn()


def _read_hold(path: Path) -> dict | None:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    hold = json.loads(raw)
    if not isinstance(hold, dict):
        raise ValueError("malformed admission hold")
    return hold


class acquire_exclusive_file:  # noqa: N801 - context manager used like a function
    """Cross-process exclusive lock file created with ``O_CREAT | O_EXCL``.

    The marker holds JSON ``{pid, token, createdAt}``. A contended marker is removed
    only when its owner PID is provably gone, or when an unreadable legacy marker is
    older than ``stale_ms``. A live owner is never stolen: contenders fail with
    ``contended`` after ``max_attempts``.

    Stale inspection, reclamation and release all run under a short-lived ``flock`` guard
    on the lock's parent directory, so the marker cannot be swapped between check and unlink, and
    release unlinks only the marker this holder created.
    """

    def __init__(
        self,
        lock_path: Path,
        max_attempts: int = FILE_LOCK_MAX_ATTEMPTS,
        retry_interval_s: float = FILE_LOCK_RETRY_INTERVAL_S,
        stale_ms: int = FILE_LOCK_STALE_MS,
    ):
        self._lock_path = lock_path
        self._max_attempts = max_attempts
        self._retry_interval_s = retry_interval_s
        self._stale_ms = stale_ms
        self._fd: int | None = None

    def _reclaim_if_stale(self) -> bool:
        """Remove a stale marker while holding the guard; return True if one was removed.

        Every unlink of the marker (stale reclaim and release) runs under the guard, so
        the marker inspected here cannot be replaced before it is unlinked.
        """
        with _marker_guard(self._lock_path):
            if not _is_stale_lock(self._lock_path, self._stale_ms):
                return False
            self._lock_path.unlink(missing_ok=True)
            return True

    def __enter__(self) -> acquire_exclusive_file:
        for _ in range(self._max_attempts):
            try:
                fd = os.open(self._lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                if self._reclaim_if_stale():
                    continue
                time.sleep(self._retry_interval_s)
                continue
            self._fd = fd
            try:
                owner = {"pid": os.getpid(), "token": secrets.token_hex(16), "createdAt": _now_ms()}
                os.write(fd, json.dumps(owner).encode("utf-8"))
                os.fsync(fd)
            except OSError:
                # The O_EXCL marker already serializes writers; steal decisions fall back to mtime.
                pass
            return self
        raise TimeoutError(f"acquire lock {self._lock_path}: contended")

    def __exit__(self, exc_type, exc, tb) -> None:
        fd = self._fd
        self._fd = None
        if fd is None:
            return
        try:
            # Unlink only the marker this holder created: while ``fd`` is open its inode
            # cannot be recycled, so a matching (dev, ino) identifies our own marker even
            # if it was reclaimed and replaced by another holder in the meantime.
            with _marker_guard(self._lock_path):
                try:
                    owned = os.fstat(fd)
                    current = os.stat(self._lock_path)
                except FileNotFoundError:
                    return
                if (owned.st_dev, owned.st_ino) == (current.st_dev, current.st_ino):
                    self._lock_path.unlink(missing_ok=True)
        finally:
            try:
                os.close(fd)
            except OSError:
                pass


@contextmanager
def _marker_guard(lock_path: Path) -> Iterator[None]:
    """Serialize inspect/unlink of a lock marker via an ``flock`` on its parent directory.

    The kernel drops ``flock`` when the holder exits, so the guard itself never goes stale,
    and no extra guard file is created. It is held only for a stat/read/unlink, never across
    the protected critical section. Platforms without ``fcntl`` fall back to unguarded behavior.
    """
    if fcntl is None:
        yield
        return
    guard_fd = os.open(lock_path.parent, os.O_RDONLY)
    try:
        fcntl.flock(guard_fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(guard_fd)


def _is_stale_lock(lock_path: Path, stale_ms: int) -> bool:
    try:
        mtime_ms = lock_path.stat().st_mtime * 1000
        raw = lock_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        # Released (and possibly replaced) while inspecting: never treat as stale.
        return False
    legacy_stale = _now_ms() - mtime_ms >= stale_ms
    if not raw.strip():
        return legacy_stale
    try:
        owner = json.loads(raw)
    except ValueError:
        return legacy_stale
    pid = owner.get("pid") if isinstance(owner, dict) else None
    if not isinstance(pid, int) or isinstance(pid, bool):
        return legacy_stale
    return not _is_owner_alive(pid)


def _is_owner_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if pid == os.getpid():
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return True


__all__ = ["FileChannelStorage", "FileChannelStorageOptions", "acquire_exclusive_file"]

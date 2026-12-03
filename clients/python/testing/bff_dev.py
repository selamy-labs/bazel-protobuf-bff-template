"""Shared bff-dev subprocess test harness for Python client integration tests."""

from __future__ import annotations

import contextlib
import os
import signal
import socket
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path


def required_env(name: str) -> str:
    """Return a non-empty Bazel test environment variable or fail fast."""
    value = os.environ.get(name, "")
    if not value:
        raise RuntimeError(f"{name} is not set; run this test through bazel test")
    return value


def free_port() -> int:
    """Bind an ephemeral loopback TCP port and return its port number."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_ready(url: str, proc: subprocess.Popen[str], timeout_s: float = 15.0) -> None:
    """Poll url until the child responds over HTTP or raise on early exit/timeout."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stdout, stderr = proc.communicate(timeout=2)
            raise RuntimeError(f"bff-dev exited early ({proc.returncode}):\n{stdout}\n{stderr}")
        try:
            with opener.open(url, timeout=0.5):
                return
        except urllib.error.HTTPError:
            return
        except OSError:
            time.sleep(0.05)
    raise TimeoutError(f"bff-dev did not become ready at {url}")


def _terminate_process(
    proc: subprocess.Popen[str],
    *,
    term_timeout_s: float,
    kill_timeout_s: float,
) -> None:
    if proc.poll() is not None:
        proc.wait(timeout=kill_timeout_s)
        return
    with contextlib.suppress(ProcessLookupError):
        proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(timeout=term_timeout_s)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        proc.wait(timeout=kill_timeout_s)


class BffDevInstance:
    """Managed bff-dev subprocess with bounded startup readiness and cleanup."""

    def __init__(
        self,
        bff_bin: str,
        data_dir: Path,
        port: int,
        *,
        cmd: list[str] | None = None,
    ) -> None:
        self._bff_bin = bff_bin
        self._data_dir = data_dir
        self._cmd = cmd
        self.port = port
        self.endpoint = f"http://127.0.0.1:{port}"
        self._proc: subprocess.Popen[str] | None = None

    def start(
        self,
        *,
        ready_timeout_s: float = 15.0,
        on_acquire: Callable[[int], None] | None = None,
    ) -> None:
        if self._proc is not None:
            raise RuntimeError("bff-dev instance is already started")
        argv = self._cmd or [
            self._bff_bin,
            f"--addr=127.0.0.1:{self.port}",
            "--allowed-origin=http://127.0.0.1:4173",
            "--store=local",
            f"--data-dir={self._data_dir}",
        ]
        proc = subprocess.Popen(
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self._proc = proc
        if on_acquire is not None:
            on_acquire(proc.pid)
        try:
            wait_ready(f"{self.endpoint}/", proc, timeout_s=ready_timeout_s)
        except BaseException:
            self.stop()
            raise

    def stop(self, *, term_timeout_s: float = 5.0, kill_timeout_s: float = 5.0) -> None:
        proc = self._proc
        if proc is None:
            return
        try:
            _terminate_process(proc, term_timeout_s=term_timeout_s, kill_timeout_s=kill_timeout_s)
        finally:
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
            self._proc = None

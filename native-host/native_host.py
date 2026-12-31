from __future__ import annotations

import json
import os
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, BinaryIO, Callable

HOST = "127.0.0.1"
PORT = 8765
BACKEND_URL = f"http://{HOST}:{PORT}"
HEALTH_URL = f"{BACKEND_URL}/health"
MAX_MESSAGE_BYTES = 1024 * 1024  # Chrome native messaging host -> browser cap is 1 MB


def _configure_binary_stdio() -> None:
    if sys.platform == "win32":
        import msvcrt

        for stream in (sys.stdin, sys.stdout):
            try:
                msvcrt.setmode(stream.fileno(), os.O_BINARY)
            except (OSError, ValueError, AttributeError):
                pass


def read_message(stream: BinaryIO) -> dict[str, Any] | None:
    """Read one Chrome/Edge Native Messaging frame (4-byte LE length + UTF-8 JSON)."""
    raw_len = stream.read(4)
    if not raw_len:
        return None
    if len(raw_len) < 4:
        raise ValueError("Truncated native message length header.")
    length = struct.unpack("<I", raw_len)[0]
    if length == 0:
        raise ValueError("Empty native message payload.")
    if length > MAX_MESSAGE_BYTES:
        raise ValueError(f"Native message exceeds maximum size ({length} bytes).")
    raw_body = stream.read(length)
    if len(raw_body) < length:
        raise ValueError("Truncated native message body.")
    decoded = json.loads(raw_body.decode("utf-8"))
    if not isinstance(decoded, dict):
        raise ValueError("Native message payload must be a JSON object.")
    return decoded


def write_message(stream: BinaryIO, payload: dict[str, Any]) -> None:
    """Write one Chrome/Edge Native Messaging frame."""
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_MESSAGE_BYTES:
        encoded = json.dumps(
            {
                "ok": False,
                "code": "RESPONSE_TOO_LARGE",
                "error": "Native host response exceeded 1 MB limit.",
            },
            separators=(",", ":"),
        ).encode("utf-8")
    stream.write(struct.pack("<I", len(encoded)))
    stream.write(encoded)
    stream.flush()


def is_backend_running(timeout: float = 1.0) -> bool:
    """Return True if the local FastAPI backend responds on /health."""
    try:
        req = urllib.request.Request(HEALTH_URL, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 500
    except (urllib.error.URLError, OSError, ValueError):
        return False


def _default_repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def _resolve_backend_launch(repo_root: Path) -> tuple[Path, Path | None]:
    backend_dir = repo_root / "backend"
    run_py = backend_dir / "run.py"

    companion_data = Path(os.environ.get("LOCALAPPDATA", "")) / "LocalYouTubeDownloader"
    exe_candidates = [
        repo_root / "release" / "DownloderBackend.exe",
        repo_root / "dist" / "DownloderBackend.exe",
        companion_data / "DownloderBackend.exe",
    ]
    for exe in exe_candidates:
        if exe.is_file():
            return exe, None

    if not run_py.is_file():
        raise FileNotFoundError(f"Backend entrypoint not found: {run_py}")

    if sys.platform == "win32":
        venv_pythonw = backend_dir / ".venv" / "Scripts" / "pythonw.exe"
        venv_python = backend_dir / ".venv" / "Scripts" / "python.exe"
        if venv_pythonw.is_file():
            return venv_pythonw, run_py
        if venv_python.is_file():
            return venv_python, run_py
    else:
        venv_python = backend_dir / ".venv" / "bin" / "python"
        if venv_python.is_file():
            return venv_python, run_py

    current = Path(sys.executable)
    if current.is_file() and "WindowsApps" not in str(current):
        return current, run_py

    raise FileNotFoundError(
        "Could not locate backend virtual environment Python executable. "
        "Run installer\\install-windows.ps1 to set it up."
    )


def _spawn_backend(executable: Path, run_py: Path | None) -> None:
    kwargs: dict[str, Any] = {
        "cwd": str(run_py.parent if run_py is not None else executable.parent),
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
    else:
        kwargs["start_new_session"] = True

    command = [str(executable)]
    if run_py is not None:
        command.append(str(run_py))
    subprocess.Popen(command, **kwargs)


def handle_message(
    message: dict[str, Any],
    *,
    repo_root: Path | None = None,
    health_check: Callable[[], bool] = is_backend_running,
    spawn_fn: Callable[[Path, Path | None], None] = _spawn_backend,
    wait_seconds: float = 2.0,
    poll_interval: float = 0.25,
) -> dict[str, Any]:
    action = str(message.get("action") or "").strip().lower()

    if action == "ping":
        running = health_check()
        return {
            "ok": True,
            "action": "ping",
            "host": HOST,
            "port": PORT,
            "url": BACKEND_URL,
            "backend_running": running,
        }

    if action == "start_backend":
        if health_check():
            return {
                "ok": True,
                "action": "start_backend",
                "status": "already_running",
                "backend_running": True,
                "url": BACKEND_URL,
            }

        root = repo_root or _default_repo_root()
        try:
            python_exe, run_py = _resolve_backend_launch(root)
        except FileNotFoundError as exc:
            return {
                "ok": False,
                "action": "start_backend",
                "code": "BACKEND_NOT_INSTALLED",
                "error": str(exc),
                "backend_running": False,
                "url": BACKEND_URL,
            }

        try:
            spawn_fn(python_exe, run_py)
        except OSError as exc:
            return {
                "ok": False,
                "action": "start_backend",
                "code": "SPAWN_FAILED",
                "error": f"Failed to start backend process: {exc}",
                "backend_running": False,
                "url": BACKEND_URL,
            }

        deadline = time.monotonic() + max(0.0, wait_seconds)
        while time.monotonic() < deadline:
            if health_check():
                return {
                    "ok": True,
                    "action": "start_backend",
                    "status": "started",
                    "backend_running": True,
                    "url": BACKEND_URL,
                }
            time.sleep(poll_interval)

        return {
            "ok": True,
            "action": "start_backend",
            "status": "starting",
            "backend_running": False,
            "url": BACKEND_URL,
        }

    return {
        "ok": False,
        "action": action or None,
        "code": "UNKNOWN_ACTION",
        "error": f"Unsupported action '{action}'. Supported actions: ping, start_backend.",
    }


def main() -> int:
    _configure_binary_stdio()
    stdin_buf = sys.stdin.buffer
    stdout_buf = sys.stdout.buffer

    while True:
        try:
            msg = read_message(stdin_buf)
        except Exception as exc:
            write_message(
                stdout_buf,
                {
                    "ok": False,
                    "code": "INVALID_MESSAGE",
                    "error": str(exc),
                },
            )
            return 1

        if msg is None:
            return 0

        try:
            response = handle_message(msg)
        except Exception as exc:
            response = {
                "ok": False,
                "code": "HOST_ERROR",
                "error": str(exc),
            }
        write_message(stdout_buf, response)


if __name__ == "__main__":
    raise SystemExit(main())

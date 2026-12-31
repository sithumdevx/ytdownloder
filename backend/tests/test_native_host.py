from __future__ import annotations

import importlib.util
import io
import json
import struct
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
NATIVE_HOST_PATH = REPO_ROOT / "native-host" / "native_host.py"


def _load_native_host_module():
    spec = importlib.util.spec_from_file_location("ytdl_native_host", NATIVE_HOST_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_native_host_manifest_is_valid_json() -> None:
    manifest_path = REPO_ROOT / "native-host" / "com.ytdl.companion.json"
    raw = manifest_path.read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf"), "manifest must be UTF-8 without BOM"
    data = json.loads(raw.decode("utf-8"))
    assert data["name"] == "com.ytdl.companion"
    assert data["type"] == "stdio"
    assert isinstance(data["allowed_origins"], list) and len(data["allowed_origins"]) >= 1
    assert data["allowed_origins"][0].startswith("chrome-extension://")


def test_read_and_write_message_roundtrip() -> None:
    nh = _load_native_host_module()
    buf = io.BytesIO()
    payload = {"action": "ping", "meta": "hello"}
    nh.write_message(buf, payload)

    buf.seek(0)
    raw_len = buf.read(4)
    assert struct.unpack("<I", raw_len)[0] == len(buf.getvalue()) - 4
    buf.seek(0)
    decoded = nh.read_message(buf)
    assert decoded == payload
    assert nh.read_message(buf) is None


def test_read_message_rejects_oversized_or_truncated_frames() -> None:
    nh = _load_native_host_module()
    with pytest.raises(ValueError, match="Truncated"):
        nh.read_message(io.BytesIO(b"\x04\x00"))
    with pytest.raises(ValueError, match="Empty"):
        nh.read_message(io.BytesIO(struct.pack("<I", 0)))
    with pytest.raises(ValueError, match="maximum size"):
        nh.read_message(io.BytesIO(struct.pack("<I", nh.MAX_MESSAGE_BYTES + 1)))


def test_handle_ping_reports_backend_status() -> None:
    nh = _load_native_host_module()
    up = nh.handle_message({"action": "ping"}, health_check=lambda: True)
    assert up["ok"] is True
    assert up["action"] == "ping"
    assert up["backend_running"] is True
    assert up["port"] == 8765

    down = nh.handle_message({"action": "ping"}, health_check=lambda: False)
    assert down["ok"] is True
    assert down["backend_running"] is False


def test_handle_start_backend_already_running_does_not_spawn() -> None:
    nh = _load_native_host_module()
    spawned: list[tuple[Path, Path]] = []
    resp = nh.handle_message(
        {"action": "start_backend"},
        health_check=lambda: True,
        spawn_fn=lambda exe, script: spawned.append((exe, script)),
    )
    assert resp["ok"] is True
    assert resp["status"] == "already_running"
    assert resp["backend_running"] is True
    assert spawned == []


def test_handle_start_backend_spawns_and_detects_ready(tmp_path: Path) -> None:
    nh = _load_native_host_module()
    backend_dir = tmp_path / "backend"
    scripts_dir = backend_dir / ".venv" / ("Scripts" if sys.platform == "win32" else "bin")
    scripts_dir.mkdir(parents=True)
    run_py = backend_dir / "run.py"
    run_py.write_text("# dummy", encoding="utf-8")
    exe = scripts_dir / ("pythonw.exe" if sys.platform == "win32" else "python")
    exe.write_bytes(b"")

    checks = iter([False, False, True])
    spawned: list[tuple[Path, Path]] = []

    resp = nh.handle_message(
        {"action": "start_backend"},
        repo_root=tmp_path,
        health_check=lambda: next(checks, True),
        spawn_fn=lambda py, script: spawned.append((py, script)),
        wait_seconds=1.0,
        poll_interval=0.01,
    )
    assert resp["ok"] is True
    assert resp["status"] == "started"
    assert resp["backend_running"] is True
    assert spawned == [(exe, run_py)]


def test_handle_start_backend_prefers_standalone_exe(tmp_path: Path) -> None:
    nh = _load_native_host_module()
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    exe = dist_dir / "DownloderBackend.exe"
    exe.write_bytes(b"MZ")

    spawned: list[tuple[Path, Path | None]] = []
    checks = iter([False, True])
    resp = nh.handle_message(
        {"action": "start_backend"},
        repo_root=tmp_path,
        health_check=lambda: next(checks, True),
        spawn_fn=lambda executable, argument: spawned.append((executable, argument)),
        wait_seconds=1.0,
        poll_interval=0.01,
    )
    assert resp["ok"] is True
    assert resp["status"] == "started"
    assert spawned == [(exe, None)]


def test_handle_start_backend_reports_starting_when_warmup_exceeds_wait(tmp_path: Path) -> None:
    nh = _load_native_host_module()
    backend_dir = tmp_path / "backend"
    backend_dir.mkdir(parents=True)
    run_py = backend_dir / "run.py"
    run_py.write_text("# dummy", encoding="utf-8")

    spawned: list[tuple[Path, Path]] = []
    resp = nh.handle_message(
        {"action": "start_backend"},
        repo_root=tmp_path,
        health_check=lambda: False,
        spawn_fn=lambda py, script: spawned.append((py, script)),
        wait_seconds=0.05,
        poll_interval=0.01,
    )
    assert resp["ok"] is True
    assert resp["status"] == "starting"
    assert resp["backend_running"] is False
    assert len(spawned) == 1


def test_handle_start_backend_errors_if_run_py_missing(tmp_path: Path) -> None:
    nh = _load_native_host_module()
    resp = nh.handle_message(
        {"action": "start_backend"},
        repo_root=tmp_path,
        health_check=lambda: False,
    )
    assert resp["ok"] is False
    assert resp["code"] == "BACKEND_NOT_INSTALLED"


def test_handle_unknown_action_returns_error() -> None:
    nh = _load_native_host_module()
    resp = nh.handle_message({"action": "reboot"})
    assert resp["ok"] is False
    assert resp["code"] == "UNKNOWN_ACTION"


def test_root_manager_and_installer_browser_support() -> None:
    manager = REPO_ROOT / "Downloder-Setup.cmd"
    installer = REPO_ROOT / "installer" / "install-windows.ps1"
    uninstaller = REPO_ROOT / "installer" / "uninstall-windows.ps1"

    assert manager.is_file()
    manager_text = manager.read_text(encoding="utf-8")
    assert "[1]" in manager_text and "Install / Repair" in manager_text
    assert "[2]" in manager_text and "Uninstall All" in manager_text
    assert "[3]" in manager_text and "Check Status" in manager_text
    assert "[4]" in manager_text and "Open Repo / README" in manager_text
    assert "[0]" in manager_text and "Exit" in manager_text
    assert ":print_header" in manager_text
    assert "Downloder V2 - Local Media Downloader Installer" in manager_text
    assert "Select an option [1-4, 0 to exit]" in manager_text
    assert '--status' in manager_text
    assert '--uninstall' in manager_text
    assert '--install' in manager_text
    assert 'set "CLI_MODE=1"' in manager_text
    assert "set \"GITHUB_URL=https://github.com/sithumdevx/ytdownloder\"" in manager_text
    assert "for /F" in manager_text
    assert "Brave" in manager_text
    assert "Opera" in manager_text
    assert "Vivaldi" in manager_text

    installer_text = installer.read_text(encoding="utf-8")
    uninstaller_text = uninstaller.read_text(encoding="utf-8")
    assert "[string[]]$Browsers" in installer_text
    assert "[string[]]$Browsers" in uninstaller_text
    assert '-Browsers "Chrome","Edge","Brave","Opera","Vivaldi"' in manager_text
    assert "-RemoveVenv -RemoveLogs -RemoveExe -Browsers" in manager_text
    assert 'LocalYouTubeDownloaderBackend' in uninstaller_text
    assert 'DownloderBackend.exe' in uninstaller_text
    assert 'Microsoft\\Windows\\Start Menu\\Programs\\Startup' in uninstaller_text
    assert 'com.downloder.companion' in uninstaller_text
    assert 'Log file is locked or could not be removed' in uninstaller_text
    assert 'Virtual environment is locked or could not be removed' in uninstaller_text

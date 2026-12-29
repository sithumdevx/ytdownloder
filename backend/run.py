from __future__ import annotations

import os
import sys
from pathlib import Path

import uvicorn

from app.config import HOST, PORT, RuntimeConfig
from app.runtime_checks import get_runtime_status


def _default_log_path() -> Path:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home())
        return Path(base) / "LocalYouTubeDownloader" / "backend.log"
    return Path.home() / ".local" / "share" / "LocalYouTubeDownloader" / "backend.log"


def _ensure_stdio_streams() -> None:
    """Redirect missing stdio streams (e.g., pythonw.exe) to a log file so Uvicorn runs silently."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    try:
        log_path = _default_log_path()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(log_path, "a", encoding="utf-8", buffering=1)
    except OSError:
        handle = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = handle
    if sys.stderr is None:
        sys.stderr = handle


def main() -> None:
    _ensure_stdio_streams()
    cfg = RuntimeConfig()
    cfg.ensure_output_dir()
    runtime = get_runtime_status()

    print("=" * 60)
    print(f"Local YouTube Downloader Backend -> http://{HOST}:{PORT}")
    print(f"Output directory : {cfg.output_dir}")
    print(f"Max concurrency  : {cfg.max_concurrency} workers")
    print(
        f"yt-dlp           : "
        f"{runtime['yt_dlp']['version'] or 'MISSING'}"
        f"{' (OUTDATED)' if runtime['yt_dlp']['available'] and runtime['yt_dlp']['outdated'] else ''}"
    )
    print(
        f"ffmpeg           : "
        f"{'OK (' + str(runtime['ffmpeg']['path']) + ')' if runtime['ffmpeg']['available'] else 'MISSING'}"
    )
    for warning in runtime["warnings"]:
        print(f"WARNING          : {warning}")
    print("=" * 60)

    uvicorn.run(
        "app.main:app",
        host=HOST,
        port=PORT,
        reload=False,
        log_level="info",
        use_colors=False,
    )


if __name__ == "__main__":
    main()

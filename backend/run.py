from __future__ import annotations

import uvicorn

from app.config import HOST, PORT, RuntimeConfig
from app.runtime_checks import get_runtime_status


def main() -> None:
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

    uvicorn.run("app.main:app", host=HOST, port=PORT, reload=False, log_level="info")


if __name__ == "__main__":
    main()

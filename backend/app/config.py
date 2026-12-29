from __future__ import annotations

import os
import re
import threading
from pathlib import Path

HOST = "127.0.0.1"
PORT = 8765

# Only Chrome and Edge extension origins are permitted.
# Extension IDs are normally 32 lowercase letters (a-p), but allowing
# alphanumeric/hyphen keeps compatibility with unpacked/custom dev builds
# while still blocking every http://, https://, file://, and null origin.
EXTENSION_ORIGIN_REGEX = r"^(chrome-extension|edge-extension)://[a-zA-Z0-9-]{8,64}$"
EXTENSION_ORIGIN_PATTERN = re.compile(EXTENSION_ORIGIN_REGEX)

MIN_CONCURRENCY = 1
MAX_CONCURRENCY = 6
DEFAULT_CONCURRENCY = 2
MIN_CONCURRENT_FRAGMENTS = 1
MAX_CONCURRENT_FRAGMENTS = 8
DEFAULT_CONCURRENT_FRAGMENTS = 2
MAX_PLAYLIST_ITEMS = 200
PROBE_TIMEOUT_SECONDS = 30
YTDLP_STALE_DAYS = 45

ALLOWED_MEDIA_HOSTS = frozenset(
    {
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
        "www.youtu.be",
        "youtube-nocookie.com",
        "www.youtube-nocookie.com",
        "tiktok.com",
        "www.tiktok.com",
        "m.tiktok.com",
        "facebook.com",
        "www.facebook.com",
        "m.facebook.com",
        "fb.watch",
        "instagram.com",
        "www.instagram.com",
        "x.com",
        "www.x.com",
        "twitter.com",
        "www.twitter.com",
        "mobile.twitter.com",
    }
)


def default_output_dir() -> Path:
    env_dir = os.environ.get("YTDL_OUTPUT_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / "Downloads" / "YouTubeDownloader").resolve()


def _parse_int_env(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return max(minimum, min(maximum, value))


class RuntimeConfig:
    """Thread-safe mutable runtime configuration stored in memory."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._output_dir: Path = default_output_dir()
        self._max_concurrency: int = _parse_int_env(
            "YTDL_MAX_CONCURRENCY",
            DEFAULT_CONCURRENCY,
            MIN_CONCURRENCY,
            MAX_CONCURRENCY,
        )

    @property
    def output_dir(self) -> Path:
        with self._lock:
            return self._output_dir

    @property
    def max_concurrency(self) -> int:
        with self._lock:
            return self._max_concurrency

    def ensure_output_dir(self) -> Path:
        out = self.output_dir
        out.mkdir(parents=True, exist_ok=True)
        return out

    def update(
        self,
        *,
        output_dir: str | None = None,
        max_concurrency: int | None = None,
    ) -> dict[str, object]:
        with self._lock:
            if output_dir is not None:
                cleaned = output_dir.strip()
                if not cleaned:
                    raise ValueError("Output directory cannot be empty.")
                candidate = Path(cleaned).expanduser()
                if not candidate.is_absolute():
                    raise ValueError("Output directory must be an absolute path.")
                resolved = candidate.resolve()
                # Reject filesystem root as download target for safety.
                if resolved == resolved.parent:
                    raise ValueError("Refusing to use a filesystem root as output directory.")
                resolved.mkdir(parents=True, exist_ok=True)
                self._output_dir = resolved

            if max_concurrency is not None:
                if not (MIN_CONCURRENCY <= max_concurrency <= MAX_CONCURRENCY):
                    raise ValueError(
                        f"Concurrency must be between {MIN_CONCURRENCY} and {MAX_CONCURRENCY}."
                    )
                self._max_concurrency = max_concurrency

            return {
                "output_dir": str(self._output_dir),
                "max_concurrency": self._max_concurrency,
                "min_concurrency": MIN_CONCURRENCY,
                "max_concurrency_limit": MAX_CONCURRENCY,
            }

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            return {
                "output_dir": str(self._output_dir),
                "max_concurrency": self._max_concurrency,
                "min_concurrency": MIN_CONCURRENCY,
                "max_concurrency_limit": MAX_CONCURRENCY,
            }


def is_allowed_extension_origin(origin: str | None) -> bool:
    if not origin:
        return False
    return bool(EXTENSION_ORIGIN_PATTERN.match(origin.strip()))

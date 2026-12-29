from __future__ import annotations

import logging
import os
import shutil
import threading
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from .config import (
    DEFAULT_CONCURRENT_FRAGMENTS,
    MAX_CONCURRENT_FRAGMENTS,
    MAX_PLAYLIST_ITEMS,
    MIN_CONCURRENT_FRAGMENTS,
    PROBE_TIMEOUT_SECONDS,
)
from .models import FormatOption, MediaMode, PlaylistEntryPreview, ProbeResponse
from .runtime_checks import (
    check_ffmpeg,
    check_ytdlp,
    classify_ytdlp_error_with_code,
    is_http_403_error,
    strip_ansi,
)
from .validators import (
    MIX_UNSUPPORTED_MESSAGE,
    ParsedYouTubeUrl,
    is_mix_playlist_id,
    sanitize_filename,
)

logger = logging.getLogger(__name__)

STANDARD_VIDEO_HEIGHTS = (2160, 1440, 1080, 720, 480, 360, 240, 144)

AUDIO_PRESETS: tuple[dict[str, Any], ...] = (
    {
        "id": "audio-mp3-320",
        "label": "MP3 · 320 kbps",
        "container": "mp3",
        "codec": "mp3",
        "bitrate": 320,
        "requires_ffmpeg": True,
        "format_selector": "bestaudio/best",
    },
    {
        "id": "audio-mp3-192",
        "label": "MP3 · 192 kbps",
        "container": "mp3",
        "codec": "mp3",
        "bitrate": 192,
        "requires_ffmpeg": True,
        "format_selector": "bestaudio/best",
    },
    {
        "id": "audio-mp3-128",
        "label": "MP3 · 128 kbps",
        "container": "mp3",
        "codec": "mp3",
        "bitrate": 128,
        "requires_ffmpeg": True,
        "format_selector": "bestaudio/best",
    },
    {
        "id": "audio-wav",
        "label": "WAV · Lossless",
        "container": "wav",
        "codec": "wav",
        "bitrate": 1411,
        "requires_ffmpeg": True,
        "format_selector": "bestaudio/best",
    },
)

VIDEO_CONTAINERS: tuple[str, ...] = ("mp4", "mkv", "webm", "mov")


class DownloadCancelledError(Exception):
    """Raised inside yt-dlp hooks when a user cancels an active download."""


class RuntimePrerequisiteError(RuntimeError):
    """Raised when ffmpeg or yt-dlp is missing or incompatible for a requested action."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class MixPlaylistUnsupportedError(RuntimeError):
    """Raised when a user tries to probe/expand a YouTube Mix (RD*) radio playlist."""

    def __init__(self, message: str = MIX_UNSUPPORTED_MESSAGE) -> None:
        super().__init__(message)
        self.code = "MIX_UNSUPPORTED"
        self.message = message


class YtdlpOperationError(RuntimeError):
    """Raised when a yt-dlp probe or download fails with a classified error code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# Ordered yt-dlp YouTube player_client fallback profiles tried when a stream returns HTTP 403.
# No brittle tokens, DRM bypasses, or bot-check workarounds are hardcoded here.
YOUTUBE_CLIENT_FALLBACK_PROFILES: tuple[dict[str, Any], ...] = (
    {"name": "default", "extractor_args": {}},
    {"name": "visionos", "extractor_args": {"youtube": {"player_client": ["visionos"]}}},
    {"name": "web_safari", "extractor_args": {"youtube": {"player_client": ["web_safari"]}}},
    {"name": "mweb", "extractor_args": {"youtube": {"player_client": ["mweb"]}}},
    {"name": "android_vr", "extractor_args": {"youtube": {"player_client": ["android_vr"]}}},
)

_ALLOWED_JS_RUNTIMES: tuple[str, ...] = ("deno", "node", "bun", "quickjs")


def _retry_sleep_backoff(attempt: int) -> float:
    return float(min(4.0, 0.5 * (2 ** max(0, attempt - 1))))


def _get_retry_sleep_functions() -> dict[str, Callable[[int], float]]:
    return {
        "http": _retry_sleep_backoff,
        "fragment": _retry_sleep_backoff,
        "extractor": _retry_sleep_backoff,
    }


def _detect_js_runtimes() -> dict[str, dict[str, str]]:
    """Detect installed JS runtimes so yt-dlp can use node/bun/quickjs when deno is absent."""
    found: dict[str, dict[str, str]] = {}
    for runtime in _ALLOWED_JS_RUNTIMES:
        if shutil.which(runtime):
            found[runtime] = {}
    return found


def _parse_concurrent_fragments() -> int:
    raw = os.environ.get("YTDL_CONCURRENT_FRAGMENTS", "").strip()
    if not raw:
        return DEFAULT_CONCURRENT_FRAGMENTS
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_CONCURRENT_FRAGMENTS
    return max(MIN_CONCURRENT_FRAGMENTS, min(MAX_CONCURRENT_FRAGMENTS, value))


def _media_platform_from_url(url: str) -> str:
    host = (urlparse(url).hostname or "").lower().rstrip(".")
    if host in {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be", "youtube-nocookie.com", "www.youtube-nocookie.com"}:
        return "youtube"
    if host in {"tiktok.com", "www.tiktok.com", "m.tiktok.com"}:
        return "tiktok"
    if host in {"facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch"}:
        return "facebook"
    if host in {"instagram.com", "www.instagram.com"}:
        return "instagram"
    return "x"


def _build_client_fallback_profiles(platform: str = "youtube") -> list[dict[str, Any]]:
    """Return ordered extractor fallback profiles, prepending YTDL_PLAYER_CLIENTS if configured."""
    if platform != "youtube":
        return [{"name": "default", "extractor_args": {}}]
    profiles: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, ...]] = set()

    custom_raw = os.environ.get("YTDL_PLAYER_CLIENTS", "").strip()
    if custom_raw:
        custom_clients = [c.strip() for c in custom_raw.split(",") if c.strip()]
        if custom_clients:
            key = tuple(custom_clients)
            seen_keys.add(key)
            profiles.append(
                {
                    "name": f"custom({','.join(custom_clients)})",
                    "extractor_args": {"youtube": {"player_client": custom_clients}},
                }
            )

    for profile in YOUTUBE_CLIENT_FALLBACK_PROFILES:
        yt_args = (profile.get("extractor_args") or {}).get("youtube") or {}
        clients = tuple(yt_args.get("player_client") or ())
        if clients in seen_keys:
            continue
        seen_keys.add(clients)
        profiles.append(profile)
    return profiles


def _apply_optional_env_opts(opts: dict[str, Any]) -> None:
    """Apply user-configured optional cookies, headers, and remote components env vars."""
    cookies_file = os.environ.get("YTDL_COOKIES_FILE", "").strip()
    if cookies_file:
        cookie_path = Path(cookies_file).expanduser()
        if cookie_path.is_file():
            opts["cookiefile"] = str(cookie_path.resolve())
        else:
            logger.warning("YTDL_COOKIES_FILE does not exist or is not a file: %s", cookies_file)

    cookies_browser = os.environ.get("YTDL_COOKIES_FROM_BROWSER", "").strip()
    if cookies_browser and not opts.get("cookiefile"):
        parts = [p.strip() for p in cookies_browser.split(":", 1) if p.strip()]
        if parts:
            opts["cookiesfrombrowser"] = tuple(parts)

    user_agent = os.environ.get("YTDL_USER_AGENT", "").strip()
    if user_agent:
        headers = dict(opts.get("http_headers") or {})
        headers["User-Agent"] = user_agent
        opts["http_headers"] = headers

    remote_components_raw = os.environ.get("YTDL_REMOTE_COMPONENTS", "").strip()
    if remote_components_raw:
        components = [c.strip() for c in remote_components_raw.split(",") if c.strip()]
        if components:
            opts["remote_components"] = components


def _build_common_ytdlp_opts(
    *,
    profile: dict[str, Any],
    retries: int,
    extractor_retries: int,
    include_download_opts: bool = False,
) -> dict[str, Any]:
    """Build baseline yt-dlp options shared between probes and downloads."""
    opts: dict[str, Any] = {
        "socket_timeout": PROBE_TIMEOUT_SECONDS,
        "retries": retries,
        "extractor_retries": extractor_retries,
        "retry_sleep_functions": _get_retry_sleep_functions(),
    }
    if include_download_opts:
        opts["fragment_retries"] = retries
        opts["file_access_retries"] = 3
        opts["concurrent_fragment_downloads"] = _parse_concurrent_fragments()

    js_runtimes = _detect_js_runtimes()
    if js_runtimes:
        opts["js_runtimes"] = js_runtimes

    extractor_args = profile.get("extractor_args") or {}
    if extractor_args:
        opts["extractor_args"] = extractor_args

    _apply_optional_env_opts(opts)
    return opts


def _pick_error_detail(logger_errors: list[str], exc: Exception | None) -> str:
    """Select the most informative error line, prioritizing HTTP 403 diagnostics."""
    candidates: list[str] = []
    for entry in logger_errors:
        cleaned = strip_ansi(entry)
        if cleaned:
            candidates.append(cleaned)
    if exc is not None:
        exc_text = strip_ansi(str(exc))
        if exc_text:
            candidates.append(exc_text)

    for candidate in reversed(candidates):
        if is_http_403_error(candidate):
            return candidate
    return candidates[-1] if candidates else "Unknown yt-dlp error."


class _QuietYtdlpLogger:
    def __init__(self) -> None:
        self.errors: list[str] = []

    def debug(self, msg: str) -> None:
        return None

    def warning(self, msg: str) -> None:
        return None

    def error(self, msg: str) -> None:
        cleaned = strip_ansi(msg)
        if cleaned:
            self.errors.append(cleaned)


def _import_ytdlp() -> Any:
    try:
        import yt_dlp  # type: ignore[import-untyped]

        return yt_dlp
    except ImportError as exc:
        raise RuntimePrerequisiteError(
            "YTDLP_MISSING",
            "yt-dlp is not installed in the backend Python environment. "
            "Install it with `python -m pip install -U yt-dlp` and restart the backend.",
        ) from exc


def _estimate_bytes_from_bitrate(kbps: float | None, duration_seconds: float | None) -> int | None:
    if not kbps or not duration_seconds or kbps <= 0 or duration_seconds <= 0:
        return None
    return int((kbps * 1000.0 / 8.0) * duration_seconds)


def _format_size_from_stream(fmt: dict[str, Any], duration_seconds: float | None) -> tuple[int | None, bool]:
    exact = fmt.get("filesize")
    if isinstance(exact, (int, float)) and exact > 0:
        return int(exact), False
    approx = fmt.get("filesize_approx")
    if isinstance(approx, (int, float)) and approx > 0:
        return int(approx), True
    tbr = fmt.get("tbr") or fmt.get("vbr") or fmt.get("abr")
    if isinstance(tbr, (int, float)) and tbr > 0:
        est = _estimate_bytes_from_bitrate(float(tbr), duration_seconds)
        if est:
            return est, True
    return None, True


def _pick_best_audio_stream(formats: list[dict[str, Any]], duration_seconds: float | None) -> tuple[dict[str, Any] | None, int | None]:
    audio_only = [
        f
        for f in formats
        if f.get("acodec") not in (None, "none") and f.get("vcodec") in (None, "none")
    ]
    if not audio_only:
        return None, None
    audio_only.sort(
        key=lambda f: (
            1 if f.get("ext") == "m4a" else 0,
            float(f.get("abr") or f.get("tbr") or 0),
        ),
        reverse=True,
    )
    best = audio_only[0]
    size, _ = _format_size_from_stream(best, duration_seconds)
    return best, size


def build_audio_options(
    *,
    duration_seconds: float | None,
    best_audio_bytes: int | None = None,
) -> list[FormatOption]:
    options: list[FormatOption] = []
    for preset in AUDIO_PRESETS:
        bitrate = int(preset["bitrate"])
        est_size = _estimate_bytes_from_bitrate(float(bitrate), duration_seconds)
        options.append(
            FormatOption(
                id=preset["id"],
                mode="audio",
                label=preset["label"],
                container=preset["container"],
                audio_bitrate_kbps=bitrate,
                estimated_size_bytes=est_size,
                size_is_estimated=True,
                requires_ffmpeg=bool(preset["requires_ffmpeg"]),
                format_selector=preset["format_selector"],
                codec_hint=preset["codec"],
            )
        )
    return options


def build_video_options(
    formats: list[dict[str, Any]],
    *,
    duration_seconds: float | None,
) -> list[FormatOption]:
    """Derive clean user-facing video quality options from raw yt-dlp format entries."""
    if not formats:
        return build_preset_video_options()

    _, best_audio_bytes = _pick_best_audio_stream(formats, duration_seconds)
    heights_map: dict[int, dict[str, Any]] = {}
    progressive_heights: dict[int, dict[str, Any]] = {}

    for fmt in formats:
        vcodec = fmt.get("vcodec")
        acodec = fmt.get("acodec")
        height = fmt.get("height")
        if vcodec in (None, "none") or not isinstance(height, int) or height < 144:
            continue

        # Bucket slightly non-standard heights to the nearest standard label if very close,
        # otherwise keep the real height (e.g., 1080, 720, 480).
        label_height = height
        is_progressive = acodec not in (None, "none")
        score = (
            1 if fmt.get("ext") == "mp4" else 0,
            1 if (fmt.get("fps") or 0) > 30 else 0,
            float(fmt.get("tbr") or fmt.get("vbr") or 0),
        )

        prev = heights_map.get(label_height)
        if prev is None or score > prev["_score"]:
            heights_map[label_height] = {**fmt, "_score": score, "_progressive": is_progressive}

        if is_progressive:
            prev_prog = progressive_heights.get(label_height)
            if prev_prog is None or score > prev_prog["_score"]:
                progressive_heights[label_height] = {**fmt, "_score": score}

    if not heights_map:
        return build_preset_video_options()

    options: list[FormatOption] = []
    for height in sorted(heights_map.keys(), reverse=True):
        fmt = heights_map[height]
        prog = progressive_heights.get(height)
        fps = float(fmt["fps"]) if isinstance(fmt.get("fps"), (int, float)) else None

        # Only skip merging if this height is already best represented by a progressive stream.
        if prog is not None and height <= 360 and fmt.get("_progressive"):
            est_size, is_est = _format_size_from_stream(prog, duration_seconds)
            requires_ffmpeg = False
            selector = (
                f"best[height={height}][ext=mp4][acodec!=none][vcodec!=none]/"
                f"best[height<={height}][acodec!=none][vcodec!=none]/best"
            )
            label = f"{height}p MP4"
        else:
            video_size, v_is_est = _format_size_from_stream(fmt, duration_seconds)
            if video_size and best_audio_bytes:
                est_size = video_size + best_audio_bytes
                is_est = True
            elif video_size:
                est_size = video_size
                is_est = v_is_est
            else:
                est_size = None
                is_est = True

            requires_ffmpeg = not bool(prog and height <= 360)
            selector = (
                f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]/"
                f"bestvideo[height<={height}]+bestaudio/"
                f"best[height<={height}]/best"
            )
            fps_suffix = f" {int(round(fps))}fps" if fps and fps >= 50 else ""
            label = f"{height}p{fps_suffix} MP4"

        options.append(
            FormatOption(
                id=f"video-{height}p",
                mode="video",
                label=label,
                container="mp4",
                height=height,
                fps=fps,
                estimated_size_bytes=est_size,
                size_is_estimated=is_est,
                requires_ffmpeg=requires_ffmpeg,
                format_selector=selector,
                codec_hint=str(fmt.get("vcodec") or "").split(".")[0] or None,
            )
        )

    # Deduplicate by option id while preserving order (highest quality first).
    seen: set[str] = set()
    unique: list[FormatOption] = []
    for opt in options:
        if opt.id not in seen:
            seen.add(opt.id)
            unique.append(opt)
    return expand_video_container_options(unique[:8])


def expand_video_container_options(options: list[FormatOption]) -> list[FormatOption]:
    """Expand each quality into MP4, MKV, WEBM, and MOV download choices."""
    expanded: list[FormatOption] = []
    for option in options:
        height_label = f"{option.height}p" if option.height else "Best"
        for container in VIDEO_CONTAINERS:
            format_id = (
                option.id
                if container == "mp4"
                else f"{option.id}-{container}"
            )
            expanded.append(
                FormatOption(
                    id=format_id,
                    mode="video",
                    label=f"{height_label} {container.upper()}",
                    container=container,
                    height=option.height,
                    fps=option.fps,
                    estimated_size_bytes=option.estimated_size_bytes,
                    size_is_estimated=option.size_is_estimated,
                    requires_ffmpeg=container != "mp4" or option.requires_ffmpeg,
                    format_selector=option.format_selector,
                    codec_hint=option.codec_hint,
                )
            )
    return expanded


def build_preset_video_options() -> list[FormatOption]:
    """Fallback quality presets used for playlist-only probes where per-item formats are not fetched."""
    presets = [
        (2160, "2160p (4K) MP4", True),
        (1440, "1440p (2K) MP4", True),
        (1080, "1080p MP4", True),
        (720, "720p MP4", True),
        (480, "480p MP4", True),
        (360, "360p MP4", False),
    ]
    options: list[FormatOption] = []
    for height, label, requires_ffmpeg in presets:
        selector = (
            f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]/"
            f"bestvideo[height<={height}]+bestaudio/"
            f"best[height<={height}]/best"
        )
        if not requires_ffmpeg:
            selector = (
                f"best[height<={height}][ext=mp4][acodec!=none][vcodec!=none]/"
                f"best[height<={height}]/best"
            )
        options.append(
            FormatOption(
                id=f"video-{height}p",
                mode="video",
                label=label,
                container="mp4",
                height=height,
                estimated_size_bytes=None,
                size_is_estimated=True,
                requires_ffmpeg=requires_ffmpeg,
                format_selector=selector,
                codec_hint=None,
            )
        )
    return expand_video_container_options(options)


def resolve_format_spec(format_id: str, mode: MediaMode) -> FormatOption:
    """Resolve a user-selected format ID into a validated yt-dlp format specification."""
    if mode == "audio":
        for preset in AUDIO_PRESETS:
            if preset["id"] == format_id:
                return FormatOption(
                    id=preset["id"],
                    mode="audio",
                    label=preset["label"],
                    container=preset["container"],
                    audio_bitrate_kbps=int(preset["bitrate"]),
                    estimated_size_bytes=None,
                    size_is_estimated=True,
                    requires_ffmpeg=True,
                    format_selector=preset["format_selector"],
                    codec_hint=preset["codec"],
                )
        raise ValueError(f"Unsupported audio format option: {format_id}")

    best_match = format_id.startswith("video-best")
    if best_match:
        container = "mp4"
        suffix = format_id.removeprefix("video-best")
        if suffix.startswith("-") and suffix[1:] in VIDEO_CONTAINERS:
            container = suffix[1:]
        elif suffix:
            raise ValueError(f"Unsupported video format option: {format_id}")
        return FormatOption(
            id=f"video-best-{container}" if container != "mp4" else "video-best",
            mode="video",
            label=f"Best {container.upper()}",
            container=container,
            requires_ffmpeg=container != "mp4",
            format_selector="bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best",
        )

    if format_id.startswith("video-"):
        parts = format_id[len("video-") :].split("-")
        height_part = parts[0]
        container = "mp4"
        if len(parts) == 2 and parts[1] in VIDEO_CONTAINERS:
            container = parts[1]
        elif len(parts) != 1:
            raise ValueError(f"Unsupported video format option: {format_id}")
        if height_part.endswith("p") and height_part[:-1].isdigit():
            height = int(height_part[:-1])
            if 144 <= height <= 4320:
                requires_ffmpeg = height > 360 or container != "mp4"
                if requires_ffmpeg:
                    selector = (
                        f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]/"
                        f"bestvideo[height<={height}]+bestaudio/"
                        f"best[height<={height}]/best"
                    )
                else:
                    selector = (
                        f"best[height<={height}][ext=mp4][acodec!=none][vcodec!=none]/"
                        f"best[height<={height}]/best"
                    )
                return FormatOption(
                    id=format_id,
                    mode="video",
                    label=f"{height}p {container.upper()}",
                    container=container,
                    height=height,
                    requires_ffmpeg=requires_ffmpeg,
                    format_selector=selector,
                )
    raise ValueError(f"Unsupported video format option: {format_id}")


def _extract_info(url: str, *, flat: bool = False, playlist_end: int | None = None) -> dict[str, Any]:
    yt_dlp = _import_ytdlp()
    platform = _media_platform_from_url(url)
    profiles = _build_client_fallback_profiles(platform)
    last_detail = "No metadata returned."

    for idx, profile in enumerate(profiles):
        quiet_logger = _QuietYtdlpLogger()
        opts = _build_common_ytdlp_opts(
            profile=profile,
            retries=2,
            extractor_retries=2,
            include_download_opts=False,
        )
        opts.update(
            {
                "quiet": True,
                "no_warnings": True,
                "skip_download": True,
                "ignoreerrors": False,
                "logger": quiet_logger,
                "noplaylist": not flat,
            }
        )
        if flat:
            opts["extract_flat"] = "in_playlist"
            opts["ignoreerrors"] = True
            if playlist_end is not None:
                opts["playlistend"] = playlist_end

        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False)
            if info:
                return info
            last_detail = _pick_error_detail(quiet_logger.errors, None)
        except Exception as exc:
            last_detail = _pick_error_detail(quiet_logger.errors, exc)

        if is_http_403_error(last_detail) and idx + 1 < len(profiles):
            logger.warning(
                "yt-dlp probe returned HTTP 403 with profile %s for %s; trying fallback %s",
                profile["name"],
                url,
                profiles[idx + 1]["name"],
            )
            continue
        raise RuntimeError(last_detail)

    raise RuntimeError(last_detail)


def _build_playlist_entries(
    raw_entries: list[Any],
    *,
    is_music: bool,
) -> tuple[list[PlaylistEntryPreview], bool]:
    host = "music.youtube.com" if is_music else "www.youtube.com"
    entries: list[PlaylistEntryPreview] = []
    truncated = False
    for idx, raw in enumerate(raw_entries, start=1):
        if not isinstance(raw, dict):
            continue
        vid_id = raw.get("id")
        if not isinstance(vid_id, str) or not vid_id.strip():
            continue
        if len(entries) >= MAX_PLAYLIST_ITEMS:
            truncated = True
            break
        title = raw.get("title") or f"Track {idx}"
        if title in ("[Private video]", "[Deleted video]"):
            continue
        url = raw.get("url")
        if not isinstance(url, str) or not url.startswith("http"):
            url = f"https://{host}/watch?v={vid_id}"
        elif "youtube.com" not in url and "youtu.be" not in url:
            url = f"https://{host}/watch?v={vid_id}"
        duration = raw.get("duration")
        entries.append(
            PlaylistEntryPreview(
                index=len(entries) + 1,
                id=vid_id,
                title=str(title),
                url=url,
                duration_seconds=float(duration) if isinstance(duration, (int, float)) else None,
                uploader=str(raw["uploader"]) if raw.get("uploader") else None,
            )
        )
    return entries, truncated


def probe_youtube_url(parsed: ParsedYouTubeUrl, *, include_playlist: bool = True) -> ProbeResponse:
    ffmpeg = check_ffmpeg()
    ytdlp_status = check_ytdlp()
    warnings: list[str] = []
    if not ytdlp_status["available"]:
        raise RuntimePrerequisiteError("YTDLP_MISSING", str(ytdlp_status["message"]))
    if ytdlp_status["outdated"] and ytdlp_status["message"]:
        warnings.append(str(ytdlp_status["message"]))
    if not ffmpeg["available"] and ffmpeg["message"]:
        warnings.append(str(ffmpeg["message"]))

    playlist_title: str | None = None
    playlist_items: list[PlaylistEntryPreview] = []
    playlist_truncated = False
    playlist_count = 0
    is_mix = parsed.is_mix
    playlist_supported = not is_mix
    playlist_message: str | None = MIX_UNSUPPORTED_MESSAGE if is_mix else None

    try:
        if parsed.is_playlist_page:
            if is_mix:
                raise MixPlaylistUnsupportedError(MIX_UNSUPPORTED_MESSAGE)
            info = _extract_info(
                parsed.playlist_url or parsed.normalized_url,
                flat=True,
                playlist_end=MAX_PLAYLIST_ITEMS + 1,
            )
            raw_entries = list(info.get("entries") or [])
            playlist_items, playlist_truncated = _build_playlist_entries(
                raw_entries, is_music=parsed.is_music
            )
            playlist_count = len(playlist_items)
            playlist_title = str(info.get("title") or "Playlist")
            return ProbeResponse(
                normalized_url=parsed.normalized_url,
                kind="playlist",
                is_music=parsed.is_music,
                title=playlist_title,
                uploader=str(info["uploader"]) if info.get("uploader") else None,
                duration_seconds=None,
                thumbnail_url=_pick_thumbnail(info),
                has_playlist=True,
                is_mix=False,
                playlist_supported=True,
                playlist_message=None,
                playlist_id=parsed.playlist_id,
                playlist_title=playlist_title,
                playlist_item_count=playlist_count,
                playlist_truncated=playlist_truncated,
                playlist_items=playlist_items[:50],
                video_options=build_preset_video_options(),
                audio_options=build_audio_options(duration_seconds=None),
                warnings=warnings,
                ffmpeg_available=bool(ffmpeg["available"]),
                yt_dlp_version=ytdlp_status["version"],
            )

        # Single video or video inside a playlist
        info = _extract_info(parsed.video_url or parsed.normalized_url, flat=False)
        duration = float(info["duration"]) if isinstance(info.get("duration"), (int, float)) else None
        formats = list(info.get("formats") or [])
        _, best_audio_bytes = _pick_best_audio_stream(formats, duration)

        if include_playlist and parsed.has_playlist and parsed.playlist_url:
            if is_mix:
                warnings.append(MIX_UNSUPPORTED_MESSAGE)
            else:
                try:
                    pl_info = _extract_info(
                        parsed.playlist_url,
                        flat=True,
                        playlist_end=MAX_PLAYLIST_ITEMS + 1,
                    )
                    raw_entries = list(pl_info.get("entries") or [])
                    playlist_items, playlist_truncated = _build_playlist_entries(
                        raw_entries, is_music=parsed.is_music
                    )
                    playlist_count = len(playlist_items)
                    playlist_title = str(pl_info.get("title") or "Playlist")
                except Exception as pl_exc:
                    logger.debug("Optional playlist probe failed: %s", pl_exc)
                    warnings.append(
                        "Could not fetch full playlist metadata for this video; single-video download is still available."
                    )

        return ProbeResponse(
            normalized_url=parsed.normalized_url,
            kind=parsed.kind,  # type: ignore[arg-type]
            is_music=parsed.is_music,
            title=str(info.get("title") or "Untitled"),
            uploader=str(info["uploader"]) if info.get("uploader") else None,
            duration_seconds=duration,
            thumbnail_url=_pick_thumbnail(info),
            has_playlist=parsed.has_playlist,
            is_mix=is_mix,
            playlist_supported=playlist_supported,
            playlist_message=playlist_message,
            playlist_id=parsed.playlist_id,
            playlist_title=playlist_title,
            playlist_item_count=playlist_count,
            playlist_truncated=playlist_truncated,
            playlist_items=playlist_items[:50],
            video_options=build_video_options(formats, duration_seconds=duration),
            audio_options=build_audio_options(
                duration_seconds=duration,
                best_audio_bytes=best_audio_bytes,
            ),
            warnings=warnings,
            ffmpeg_available=bool(ffmpeg["available"]),
            yt_dlp_version=ytdlp_status["version"],
        )
    except (RuntimePrerequisiteError, MixPlaylistUnsupportedError, YtdlpOperationError):
        raise
    except Exception as exc:
        code, friendly = classify_ytdlp_error_with_code(
            exc,
            ffmpeg_available=bool(ffmpeg["available"]),
            ytdlp_outdated=bool(ytdlp_status["outdated"]),
            platform=_media_platform_from_url(url),
        )
        raise YtdlpOperationError(code, friendly) from exc


def fetch_playlist_entries(
    playlist_url: str,
    *,
    is_music: bool,
    max_items: int = MAX_PLAYLIST_ITEMS,
    playlist_id: str | None = None,
) -> tuple[str, list[PlaylistEntryPreview], bool]:
    if is_mix_playlist_id(playlist_id) or "list=RD" in playlist_url or "list=rd" in playlist_url:
        raise MixPlaylistUnsupportedError(MIX_UNSUPPORTED_MESSAGE)
    ffmpeg = check_ffmpeg()
    ytdlp_status = check_ytdlp()
    limit = max(1, min(MAX_PLAYLIST_ITEMS, max_items))
    try:
        info = _extract_info(playlist_url, flat=True, playlist_end=limit + 1)
    except Exception as exc:
        code, friendly = classify_ytdlp_error_with_code(
            exc,
            ffmpeg_available=bool(ffmpeg["available"]),
            ytdlp_outdated=bool(ytdlp_status["outdated"]),
            platform=_media_platform_from_url(url),
        )
        raise YtdlpOperationError(code, friendly) from exc
    raw_entries = list(info.get("entries") or [])
    entries, truncated = _build_playlist_entries(raw_entries, is_music=is_music)
    if len(entries) > limit:
        entries = entries[:limit]
        truncated = True
    title = str(info.get("title") or "Playlist")
    return title, entries, truncated


def _pick_thumbnail(info: dict[str, Any]) -> str | None:
    thumb = info.get("thumbnail")
    if isinstance(thumb, str) and thumb.startswith(("https://", "http://")):
        return thumb
    thumbnails = info.get("thumbnails")
    if isinstance(thumbnails, list) and thumbnails:
        for item in reversed(thumbnails):
            if isinstance(item, dict):
                url = item.get("url")
                if isinstance(url, str) and url.startswith(("https://", "http://")):
                    return url
    return None


def _ensure_unique_stem(target_dir: Path, sanitized_stem: str, extension: str, video_id: str | None) -> str:
    candidate = target_dir / f"{sanitized_stem}.{extension}"
    if not candidate.exists():
        return sanitized_stem
    if video_id:
        with_id = sanitize_filename(f"{sanitized_stem} [{video_id}]")
        if not (target_dir / f"{with_id}.{extension}").exists():
            return with_id
    for n in range(2, 100):
        numbered = sanitize_filename(f"{sanitized_stem} ({n})")
        if not (target_dir / f"{numbered}.{extension}").exists():
            return numbered
    return sanitize_filename(f"{sanitized_stem} {video_id or 'copy'}")


def download_single_item(
    *,
    url: str,
    title: str,
    video_id: str | None,
    format_spec: FormatOption,
    output_dir: Path,
    subfolder: str | None,
    cancel_event: threading.Event,
    on_progress: Callable[[dict[str, Any]], None],
) -> Path:
    """Download and optionally merge/convert one media item using yt-dlp Python API."""
    if cancel_event.is_set():
        raise DownloadCancelledError("Cancelled before starting.")

    yt_dlp = _import_ytdlp()
    ffmpeg = check_ffmpeg()
    if format_spec.requires_ffmpeg and not ffmpeg["available"]:
        raise RuntimePrerequisiteError("FFMPEG_MISSING", str(ffmpeg["message"]))

    target_dir = output_dir.resolve()
    if subfolder:
        safe_folder = sanitize_filename(subfolder, max_length=80, fallback="playlist")
        target_dir = (target_dir / safe_folder).resolve()
        # Extra defense-in-depth containment check.
        target_dir.relative_to(output_dir.resolve())
    target_dir.mkdir(parents=True, exist_ok=True)

    safe_stem = _ensure_unique_stem(
        target_dir,
        sanitize_filename(title, fallback=video_id or "download"),
        format_spec.container,
        video_id,
    )
    outtmpl = str(target_dir / f"{safe_stem}.%(ext)s")
    final_path_holder: dict[str, Path] = {}

    def progress_hook(data: dict[str, Any]) -> None:
        if cancel_event.is_set():
            raise DownloadCancelledError("Download cancelled by user.")
        status = data.get("status")
        if status == "downloading":
            downloaded = int(data.get("downloaded_bytes") or 0)
            total = data.get("total_bytes") or data.get("total_bytes_estimate")
            total_int = int(total) if isinstance(total, (int, float)) and total > 0 else None
            pct = (downloaded / total_int * 100.0) if total_int else 0.0
            on_progress(
                {
                    "status": "downloading",
                    "progress": max(0.0, min(99.0, pct)),
                    "downloaded_bytes": downloaded,
                    "total_bytes": total_int,
                    "speed_bps": float(data["speed"]) if isinstance(data.get("speed"), (int, float)) else None,
                    "eta_seconds": int(data["eta"]) if isinstance(data.get("eta"), (int, float)) else None,
                }
            )
        elif status == "finished":
            filename = data.get("filename")
            if isinstance(filename, str) and filename:
                final_path_holder["raw"] = Path(filename)
            on_progress(
                {
                    "status": "merging" if format_spec.requires_ffmpeg else "downloading",
                    "progress": 99.0 if format_spec.requires_ffmpeg else 99.5,
                    "speed_bps": None,
                    "eta_seconds": 0,
                }
            )

    def postprocessor_hook(data: dict[str, Any]) -> None:
        if cancel_event.is_set():
            raise DownloadCancelledError("Download cancelled by user.")
        pp_status = data.get("status")
        if pp_status in ("started", "processing"):
            on_progress({"status": "merging", "progress": 99.0, "speed_bps": None, "eta_seconds": None})
        elif pp_status == "finished":
            info_dict = data.get("info_dict") or {}
            filepath = info_dict.get("filepath") or info_dict.get("_filename")
            if isinstance(filepath, str) and filepath:
                final_path_holder["final"] = Path(filepath)

    platform = _media_platform_from_url(url)
    profiles = _build_client_fallback_profiles(platform)
    info: Any = None
    last_detail = "Download failed."
    ytdlp_status = check_ytdlp()

    for idx, profile in enumerate(profiles):
        if cancel_event.is_set():
            _cleanup_partial_files(target_dir, safe_stem)
            raise DownloadCancelledError("Download cancelled by user.")

        final_path_holder.clear()
        quiet_logger = _QuietYtdlpLogger()
        opts = _build_common_ytdlp_opts(
            profile=profile,
            retries=5,
            extractor_retries=3,
            include_download_opts=True,
        )
        opts.update(
            {
                "format": format_spec.format_selector,
                "outtmpl": {"default": outtmpl},
                "noplaylist": True,
                "quiet": True,
                "no_warnings": True,
                "noprogress": True,
                "logger": quiet_logger,
                "progress_hooks": [progress_hook],
                "postprocessor_hooks": [postprocessor_hook],
                "overwrites": False,
                "windowsfilenames": True,
            }
        )

        if ffmpeg["available"] and ffmpeg["path"]:
            opts["ffmpeg_location"] = os.path.dirname(str(ffmpeg["path"]))

        if format_spec.mode == "audio":
            bitrate_str = str(format_spec.audio_bitrate_kbps or 192)
            if format_spec.container in {"mp3", "wav"}:
                opts["postprocessors"] = [
                    {
                        "key": "FFmpegExtractAudio",
                        "preferredcodec": format_spec.container,
                        **(
                            {"preferredquality": bitrate_str}
                            if format_spec.container == "mp3"
                            else {}
                        ),
                    }
                ]
        elif format_spec.container in {"mp4", "mkv", "webm", "mov"}:
            opts["merge_output_format"] = format_spec.container

        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
            break
        except DownloadCancelledError:
            _cleanup_partial_files(target_dir, safe_stem)
            raise
        except RuntimePrerequisiteError:
            raise
        except Exception as exc:
            if cancel_event.is_set():
                _cleanup_partial_files(target_dir, safe_stem)
                raise DownloadCancelledError("Download cancelled by user.") from exc
            last_detail = _pick_error_detail(quiet_logger.errors, exc)
            if is_http_403_error(last_detail) and idx + 1 < len(profiles):
                _cleanup_partial_files(target_dir, safe_stem)
                logger.warning(
                    "yt-dlp download returned HTTP 403 with profile %s for %s; trying fallback %s",
                    profile["name"],
                    url,
                    profiles[idx + 1]["name"],
                )
                continue
            code, friendly = classify_ytdlp_error_with_code(
                RuntimeError(last_detail),
                ffmpeg_available=bool(ffmpeg["available"]),
                ytdlp_outdated=bool(ytdlp_status["outdated"]),
                platform=_media_platform_from_url(url),
            )
            raise YtdlpOperationError(code, friendly) from exc

    resolved_path = final_path_holder.get("final") or final_path_holder.get("raw")
    if resolved_path is None and isinstance(info, dict):
        requested = info.get("requested_downloads")
        if isinstance(requested, list) and requested and isinstance(requested[0], dict):
            fp = requested[0].get("filepath")
            if isinstance(fp, str) and fp:
                resolved_path = Path(fp)

    expected = target_dir / f"{safe_stem}.{format_spec.container}"
    if expected.exists():
        resolved_path = expected
    elif resolved_path is None or not resolved_path.exists():
        matches = list(target_dir.glob(f"{safe_stem}.*"))
        completed = [m for m in matches if not m.name.endswith((".part", ".ytdl", ".temp"))]
        resolved_path = completed[0] if completed else expected

    # Ensure the final path remained strictly inside output_dir.
    resolved_path.resolve().relative_to(output_dir.resolve())
    return resolved_path.resolve()


def _cleanup_partial_files(target_dir: Path, stem: str) -> None:
    try:
        for entry in target_dir.glob(f"{stem}.*"):
            if entry.name.endswith((".part", ".ytdl", ".temp")):
                try:
                    entry.unlink(missing_ok=True)
                except OSError:
                    pass
    except OSError:
        pass

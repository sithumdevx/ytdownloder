from __future__ import annotations

import datetime as dt
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from .config import YTDLP_STALE_DAYS

_YTDLP_VERSION_RE = re.compile(r"^(\d{4})\.(\d{1,2})\.(\d{1,2})")
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")


def strip_ansi(text: str) -> str:
    """Remove ANSI color/control escape sequences so error banners stay clean."""
    if not text:
        return ""
    return _ANSI_ESCAPE_RE.sub("", text).strip()


def _iter_ffmpeg_candidates(binary_name: str = "ffmpeg") -> list[Path]:
    """Return candidate paths for ffmpeg/ffprobe beyond the current process PATH."""
    candidates: list[Path] = []
    exe_name = f"{binary_name}.exe" if sys.platform == "win32" else binary_name

    frozen_root = getattr(sys, "_MEIPASS", None)
    if frozen_root:
        candidates.append(Path(frozen_root) / exe_name)

    # Explicit user override via environment variable.
    env_override = os.environ.get("YTDL_FFMPEG_PATH", "").strip()
    if env_override:
        p = Path(env_override).expanduser()
        if p.is_dir():
            candidates.append(p / exe_name)
        elif p.is_file():
            if binary_name == "ffmpeg":
                candidates.append(p)
            else:
                candidates.append(p.parent / exe_name)

    if sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA", "")
        if local_app_data:
            la = Path(local_app_data)
            candidates.append(la / "Microsoft" / "WinGet" / "Links" / exe_name)
            winget_pkgs = la / "Microsoft" / "WinGet" / "Packages"
            if winget_pkgs.is_dir():
                for pkg_dir in sorted(winget_pkgs.glob("*FFmpeg*")):
                    for hit in sorted(pkg_dir.glob(f"**/bin/{exe_name}")):
                        candidates.append(hit)
                    for hit in sorted(pkg_dir.glob(exe_name)):
                        candidates.append(hit)
        user_profile = os.environ.get("USERPROFILE", "")
        if user_profile:
            up = Path(user_profile)
            candidates.append(up / "scoop" / "shims" / exe_name)
            candidates.append(up / "scoop" / "apps" / "ffmpeg" / "current" / "bin" / exe_name)
        candidates.extend(
            [
                Path(r"C:\ProgramData\chocolatey\bin") / exe_name,
                Path(r"C:\ffmpeg\bin") / exe_name,
                Path(r"C:\Program Files\ffmpeg\bin") / exe_name,
            ]
        )
    else:
        candidates.extend(
            [
                Path("/opt/homebrew/bin") / exe_name,
                Path("/usr/local/bin") / exe_name,
                Path("/usr/bin") / exe_name,
            ]
        )
    return candidates


def _find_binary(binary_name: str) -> str | None:
    """Locate ffmpeg/ffprobe fresh on every call (never cached at startup)."""
    on_path = shutil.which(binary_name)
    if on_path:
        return on_path
    for candidate in _iter_ffmpeg_candidates(binary_name):
        try:
            if candidate.is_file():
                return str(candidate.resolve())
        except OSError:
            continue
    return None


def check_ffmpeg() -> dict[str, Any]:
    """Detect ffmpeg and ffprobe freshly on every request (PATH + standard install dirs)."""
    ffmpeg_path = _find_binary("ffmpeg")
    ffprobe_path = _find_binary("ffprobe")
    if ffmpeg_path and not ffprobe_path:
        sibling = Path(ffmpeg_path).parent / ("ffprobe.exe" if sys.platform == "win32" else "ffprobe")
        if sibling.is_file():
            ffprobe_path = str(sibling)

    found_via = (
        "path"
        if ffmpeg_path and shutil.which("ffmpeg")
        else ("fallback_scan" if ffmpeg_path else None)
    )
    version: str | None = None

    if ffmpeg_path:
        try:
            proc = subprocess.run(
                [ffmpeg_path, "-version"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            first_line = (proc.stdout or proc.stderr or "").splitlines()
            if first_line:
                version = first_line[0].strip()
        except (OSError, subprocess.SubprocessError):
            version = None

    available = bool(ffmpeg_path)
    message = (
        None
        if available
        else (
            "ffmpeg was not found on PATH or standard install folders. Merging high-quality "
            "video/audio streams and converting audio to MP3 or WAV require ffmpeg. Install it on "
            "Windows with `winget install Gyan.FFmpeg` (or set YTDL_FFMPEG_PATH) and restart the backend."
        )
    )

    return {
        "available": available,
        "path": ffmpeg_path,
        "ffprobe_path": ffprobe_path,
        "found_via": found_via,
        "version": version,
        "install_hint": _ffmpeg_install_hint(),
        "message": message,
    }


def _ffmpeg_install_hint() -> str:
    if sys.platform == "win32":
        return "winget install Gyan.FFmpeg"
    if sys.platform == "darwin":
        return "brew install ffmpeg"
    return "sudo apt install ffmpeg"


def check_ytdlp() -> dict[str, Any]:
    """Check installed yt-dlp version and flag if it looks outdated."""
    try:
        import yt_dlp  # type: ignore[import-untyped]
        from yt_dlp.version import __version__ as ytdlp_version  # type: ignore[import-untyped]

        _ = yt_dlp
    except Exception:
        return {
            "available": False,
            "version": None,
            "outdated": True,
            "age_days": None,
            "upgrade_hint": "python -m pip install -U yt-dlp",
            "message": (
                "yt-dlp is not installed in the backend Python environment. "
                "Install it with `python -m pip install -U yt-dlp`."
            ),
        }

    age_days: int | None = None
    outdated = False
    match = _YTDLP_VERSION_RE.match(ytdlp_version or "")
    if match:
        try:
            year, month, day = (int(match.group(1)), int(match.group(2)), int(match.group(3)))
            release_date = dt.date(year, month, day)
            age_days = (dt.date.today() - release_date).days
            outdated = age_days > YTDLP_STALE_DAYS
        except ValueError:
            age_days = None

    message = None
    if outdated:
        message = (
            f"yt-dlp ({ytdlp_version}) is {age_days} days old and may fail on recent YouTube changes. "
            "Update it with `python -m pip install -U yt-dlp` and restart the backend."
        )

    return {
        "available": True,
        "version": ytdlp_version,
        "outdated": outdated,
        "age_days": age_days,
        "upgrade_hint": "python -m pip install -U yt-dlp",
        "message": message,
    }


def get_runtime_status() -> dict[str, Any]:
    ffmpeg = check_ffmpeg()
    ytdlp = check_ytdlp()
    warnings: list[str] = []
    if not ytdlp["available"] or ytdlp["outdated"]:
        if ytdlp["message"]:
            warnings.append(ytdlp["message"])
    if not ffmpeg["available"]:
        if ffmpeg["message"]:
            warnings.append(ffmpeg["message"])
    return {
        "ffmpeg": ffmpeg,
        "yt_dlp": ytdlp,
        "warnings": warnings,
        "ready": bool(ytdlp["available"]),
    }


def is_http_403_error(err_or_msg: Exception | str | None) -> bool:
    """Return True when an exception or error message indicates an HTTP 403 Forbidden response."""
    if err_or_msg is None:
        return False
    lower = strip_ansi(str(err_or_msg)).lower()
    markers = (
        "http error 403",
        "403: forbidden",
        "403 forbidden",
        "status code 403",
        "http_403_forbidden",
    )
    return any(marker in lower for marker in markers)


def is_unavailable_error_message(message: str | None) -> bool:
    """Return True when an item failure represents an unavailable/removed/private/members-only entry."""
    if not message:
        return False
    lower = strip_ansi(message).lower()
    markers = (
        "unavailable",
        "has been removed",
        "removed by the uploader",
        "private video",
        "is private",
        "members-only",
        "members only",
        "join this channel",
        "channel's members",
        "account associated with this video has been terminated",
        "not available",
    )
    return any(marker in lower for marker in markers)


def _is_ytdlp_outdated_safe() -> bool:
    try:
        return bool(check_ytdlp().get("outdated"))
    except Exception:
        return False


def classify_ytdlp_error_with_code(
    err: Exception,
    *,
    ffmpeg_available: bool,
    ytdlp_outdated: bool | None = None,
    platform: str = "youtube",
) -> tuple[str, str]:
    """Translate common yt-dlp/ffmpeg exceptions into a stable (error_code, message) pair."""
    raw = strip_ansi(str(err))
    lower = raw.lower()
    platform_name = {
        "tiktok": "TikTok",
        "facebook": "Facebook",
        "instagram": "Instagram",
        "x": "X",
    }.get(platform, "YouTube")

    if "ffmpeg" in lower and ("not installed" in lower or "not found" in lower or "ffprobe" in lower):
        return (
            "FFMPEG_MISSING",
            "ffmpeg is missing or not on PATH. Install it with "
            f"`{_ffmpeg_install_hint()}` and restart the backend.",
        )
    if is_http_403_error(raw):
        outdated = _is_ytdlp_outdated_safe() if ytdlp_outdated is None else ytdlp_outdated
        if outdated:
            return (
                "HTTP_403_FORBIDDEN",
                f"{platform_name} rejected the media stream with HTTP 403 Forbidden."
                + (" after trying fallback player clients." if platform == "youtube" else "")
                + " Your installed yt-dlp version is outdated — run `python -m pip install -U yt-dlp` "
                f"and restart the backend. Details: {raw[:240]}",
            )
        return (
            "HTTP_403_FORBIDDEN",
            f"{platform_name} rejected the media stream with HTTP 403 Forbidden."
            + (" after trying fallback player clients." if platform == "youtube" else "")
            + " "
            + "Your yt-dlp installation is already up to date; this is typically a temporary CDN restriction, "
            + "rate limit, or format-specific denial. Try again later, pick another quality option, or configure "
            + f"cookies via YTDL_COOKIES_FILE / YTDL_COOKIES_FROM_BROWSER if needed. Details: {raw[:240]}",
        )
    if (
        "nsig" in lower
        or "signature extraction" in lower
        or "unable to extract" in lower
        or "failed to extract player" in lower
    ):
        return (
            "EXTRACTION_FAILED",
            "YouTube extraction failed (likely an outdated yt-dlp). "
            "Run `python -m pip install -U yt-dlp` and restart the backend. "
            f"Details: {raw[:240]}",
        )
    if "sign in to confirm" in lower or "not a bot" in lower:
        return (
            "BOT_CHECK",
            f"{platform_name} requested interactive verification for this URL. "
            "This local downloader does not bypass bot checks or CAPTCHAs; try again later.",
        )
    if (
        "login required" in lower
        or "log in" in lower
        or "authentication required" in lower
        or "sign in" in lower
        or "authorization required" in lower
        or "cookies" in lower
    ):
        return (
            "AUTH_REQUIRED",
            "This media requires account authentication or an available browser session. "
            "Configure YTDL_COOKIES_FILE or YTDL_COOKIES_FROM_BROWSER and retry.",
        )
    if "members-only" in lower or "members only" in lower or "join this channel" in lower:
        return ("UNAVAILABLE", "This video is members-only and cannot be downloaded.")
    if "drm" in lower or "protected" in lower:
        return ("DRM_PROTECTED", "This media appears to be DRM-protected and cannot be downloaded.")
    if "private" in lower:
        return ("UNAVAILABLE", "This media is private or restricted to authorized viewers.")
    if "video unavailable" in lower or "has been removed" in lower:
        return ("UNAVAILABLE", "This video is unavailable or has been removed.")
    if not ffmpeg_available and ("merging" in lower or "postprocessing" in lower):
        return (
            "FFMPEG_MISSING",
            "Merging/converting streams failed because ffmpeg is missing. "
            f"Install it with `{_ffmpeg_install_hint()}` and restart the backend.",
        )
    return ("DOWNLOAD_FAILED", raw[:400] if raw else "Download failed due to an unknown error.")


def classify_ytdlp_error(
    err: Exception,
    *,
    ffmpeg_available: bool,
    ytdlp_outdated: bool | None = None,
    platform: str = "youtube",
) -> str:
    """Translate common yt-dlp/ffmpeg exceptions into clear, actionable messages."""
    _, message = classify_ytdlp_error_with_code(
        err,
        ffmpeg_available=ffmpeg_available,
        ytdlp_outdated=ytdlp_outdated,
        platform=platform,
    )
    return message

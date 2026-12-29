from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

ALLOWED_YOUTUBE_HOSTS = frozenset(
    {
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
        "www.youtu.be",
        "youtube-nocookie.com",
        "www.youtube-nocookie.com",
    }
)

ALLOWED_MEDIA_HOSTS = frozenset(
    {
        *ALLOWED_YOUTUBE_HOSTS,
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

VIDEO_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{11}$")
PLAYLIST_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{2,128}$")

# Windows & POSIX unsafe characters + ASCII control characters.
_INVALID_FILENAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WHITESPACE_RUN = re.compile(r"\s+")
_DOT_RUN = re.compile(r"\.{2,}")
_RESERVED_WINDOWS_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)

MAX_FILENAME_STEM_LENGTH = 120
MAX_FOLDER_NAME_LENGTH = 80


class ValidationError(ValueError):
    """Raised when a URL, ID, or path fails safety validation."""


MIX_UNSUPPORTED_MESSAGE = (
    "YouTube Mix / radio playlists (list=RD...) are dynamically generated and cannot be "
    "downloaded as a full playlist. You can still download this single video or track."
)


def is_mix_playlist_id(playlist_id: str | None) -> bool:
    """Return True for auto-generated YouTube Mix/radio playlist IDs (RD*, RDMM*, RDAM*, etc.)."""
    if not playlist_id or not isinstance(playlist_id, str):
        return False
    return playlist_id.strip().upper().startswith("RD")


@dataclass(frozen=True)
class ParsedYouTubeUrl:
    original_url: str
    normalized_url: str
    video_url: str | None
    playlist_url: str | None
    host: str
    is_music: bool
    kind: str  # "video", "playlist", or "video_in_playlist"
    video_id: str | None
    playlist_id: str | None
    platform: str = "youtube"

    @property
    def has_playlist(self) -> bool:
        return self.playlist_id is not None

    @property
    def is_mix(self) -> bool:
        return is_mix_playlist_id(self.playlist_id)

    @property
    def playlist_supported(self) -> bool:
        return self.has_playlist and not self.is_mix

    @property
    def is_playlist_page(self) -> bool:
        return self.kind == "playlist"


def _clean_playlist_id(raw: str | None) -> str | None:
    if not raw:
        return None
    candidate = raw.strip()
    # Ignore YouTube auto-generated personal/ephemeral mix IDs if malformed
    if not PLAYLIST_ID_PATTERN.match(candidate):
        return None
    return candidate


def _clean_video_id(raw: str | None) -> str | None:
    if not raw:
        return None
    candidate = raw.strip()
    if not VIDEO_ID_PATTERN.match(candidate):
        return None
    return candidate


def parse_media_url(raw_url: str) -> ParsedYouTubeUrl:
    """Validate and parse a supported YouTube, TikTok, Facebook, Instagram, or X URL."""
    if not isinstance(raw_url, str):
        raise ValidationError("URL must be a string.")

    url = raw_url.strip()
    if not url:
        raise ValidationError("URL cannot be empty.")
    if len(url) > 2048:
        raise ValidationError("URL is too long.")
    if any(ch in url for ch in ("\r", "\n", "\x00")):
        raise ValidationError("URL contains invalid control characters.")

    parsed = urlparse(url)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValidationError("Only http and https media URLs are supported.")

    host = (parsed.hostname or "").lower().rstrip(".")
    if host not in ALLOWED_MEDIA_HOSTS:
        raise ValidationError(
            "Unsupported domain. Supported: YouTube, YouTube Music, TikTok, Facebook, Instagram, X, and Twitter URLs."
        )

    # Reject userinfo (https://user:pass@youtube.com) to avoid confusion/abuse.
    if parsed.username or parsed.password:
        raise ValidationError("URLs with embedded credentials are not allowed.")

    # Reject unusual non-standard ports.
    if parsed.port not in (None, 80, 443):
        raise ValidationError("URLs with custom ports are not allowed.")

    if host not in ALLOWED_YOUTUBE_HOSTS:
        if host in ("tiktok.com", "www.tiktok.com", "m.tiktok.com"):
            platform = "tiktok"
        elif host in ("facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch"):
            platform = "facebook"
        elif host in ("instagram.com", "www.instagram.com"):
            platform = "instagram"
        else:
            platform = "x"

        normalized_url = urlunparse(
            ("https", host, parsed.path or "/", "", parsed.query, "")
        )
        if parsed.path == "" or parsed.path == "/":
            raise ValidationError("This URL does not contain a media post or video path.")

        return ParsedYouTubeUrl(
            original_url=url,
            normalized_url=normalized_url,
            video_url=normalized_url,
            playlist_url=None,
            host=host,
            is_music=False,
            kind="video",
            video_id=None,
            playlist_id=None,
            platform=platform,
        )

    is_music = host == "music.youtube.com"
    canonical_host = "music.youtube.com" if is_music else "www.youtube.com"

    query = parse_qs(parsed.query, keep_blank_values=False)
    path = parsed.path or "/"
    path_parts = [part for part in path.split("/") if part]

    video_id: str | None = None
    playlist_id: str | None = _clean_playlist_id(query.get("list", [None])[0])

    if host in ("youtu.be", "www.youtu.be"):
        if path_parts:
            video_id = _clean_video_id(path_parts[0])
    elif path == "/watch" or path.startswith("/watch/"):
        video_id = _clean_video_id(query.get("v", [None])[0])
    elif path == "/playlist" or path.startswith("/playlist/"):
        # Playlist-only page requires a valid list= parameter.
        video_id = None
    elif len(path_parts) >= 2 and path_parts[0] in ("shorts", "live", "embed"):
        video_id = _clean_video_id(path_parts[1])
    elif "v" in query:
        video_id = _clean_video_id(query.get("v", [None])[0])

    if not video_id and not playlist_id:
        raise ValidationError(
            "Could not find a valid YouTube video ID or playlist ID in the URL."
        )

    video_url: str | None = None
    playlist_url: str | None = None

    if video_id:
        video_url = urlunparse(
            ("https", canonical_host, "/watch", "", urlencode({"v": video_id}), "")
        )
    if playlist_id:
        playlist_url = urlunparse(
            ("https", canonical_host, "/playlist", "", urlencode({"list": playlist_id}), "")
        )

    if video_id and playlist_id:
        kind = "video_in_playlist"
        normalized_url = urlunparse(
            (
                "https",
                canonical_host,
                "/watch",
                "",
                urlencode({"v": video_id, "list": playlist_id}),
                "",
            )
        )
    elif playlist_id:
        kind = "playlist"
        normalized_url = playlist_url or ""
    else:
        kind = "video"
        normalized_url = video_url or ""

    return ParsedYouTubeUrl(
        original_url=url,
        normalized_url=normalized_url,
        video_url=video_url,
        playlist_url=playlist_url,
        host=host,
        is_music=is_music,
        kind=kind,
        video_id=video_id,
        playlist_id=playlist_id,
        platform="youtube",
    )


def parse_youtube_url(raw_url: str) -> ParsedYouTubeUrl:
    """Backward-compatible YouTube-only parser."""
    parsed = parse_media_url(raw_url)
    if parsed.platform != "youtube":
        raise ValidationError("This URL is not a YouTube or YouTube Music URL.")
    return parsed


def sanitize_filename(
    name: str,
    *,
    max_length: int = MAX_FILENAME_STEM_LENGTH,
    fallback: str = "download",
) -> str:
    """Sanitize a media title or folder segment so it is safe on Windows, macOS, and Linux."""
    if not isinstance(name, str):
        return fallback

    # Normalize Unicode to NFC so accented characters remain readable and consistent.
    cleaned = unicodedata.normalize("NFC", name)

    # Strip path traversal sequences and directory separators first.
    cleaned = cleaned.replace("\x00", "")
    cleaned = cleaned.replace("/", " ").replace("\\", " ")
    cleaned = _INVALID_FILENAME_CHARS.sub(" ", cleaned)

    # Collapse repeated dots so ".." segments can never slip through.
    cleaned = _DOT_RUN.sub(".", cleaned)

    # Collapse whitespace and strip leading/trailing spaces, dots, and hyphens.
    cleaned = _WHITESPACE_RUN.sub(" ", cleaned).strip(" .-_")

    if not cleaned:
        cleaned = fallback

    # Truncate before final trim/reserved check.
    if len(cleaned) > max_length:
        cleaned = cleaned[:max_length].rstrip(" .-_")
        if not cleaned:
            cleaned = fallback

    # Guard against Windows reserved device names (e.g., CON, NUL.txt, COM1).
    stem_upper = cleaned.split(".", 1)[0].strip().upper()
    if stem_upper in _RESERVED_WINDOWS_NAMES:
        cleaned = f"_{cleaned}"
        if len(cleaned) > max_length:
            cleaned = cleaned[:max_length].rstrip(" .-_")

    return cleaned or fallback


def build_safe_output_path(
    base_dir: Path,
    filename_stem: str,
    extension: str,
    *,
    subfolder: str | None = None,
) -> Path:
    """Resolve an output path strictly confined inside `base_dir`."""
    resolved_base = base_dir.resolve()
    target_dir = resolved_base
    if subfolder:
        safe_folder = sanitize_filename(
            subfolder, max_length=MAX_FOLDER_NAME_LENGTH, fallback="playlist"
        )
        target_dir = (resolved_base / safe_folder).resolve()
        if not _is_within_directory(target_dir, resolved_base):
            raise ValidationError("Invalid subfolder escapes the output directory.")

    safe_stem = sanitize_filename(filename_stem, fallback="download")
    safe_ext = re.sub(r"[^a-zA-Z0-9]", "", extension).lower() or "mp4"
    candidate = (target_dir / f"{safe_stem}.{safe_ext}").resolve()

    if not _is_within_directory(candidate, resolved_base):
        raise ValidationError("Resolved output path escapes the output directory.")
    return candidate


def resolve_safe_existing_folder(base_dir: Path, requested_path: str | None) -> Path:
    """Return a validated existing directory inside `base_dir` (or `base_dir` itself)."""
    resolved_base = base_dir.resolve()
    resolved_base.mkdir(parents=True, exist_ok=True)
    if not requested_path:
        return resolved_base

    candidate = Path(requested_path).expanduser().resolve()
    if not _is_within_directory(candidate, resolved_base):
        raise ValidationError("Requested folder is outside the configured output directory.")
    if candidate.is_file():
        candidate = candidate.parent
    if not candidate.exists():
        return resolved_base
    return candidate


def _is_within_directory(path: Path, directory: Path) -> bool:
    try:
        path.relative_to(directory)
        return True
    except ValueError:
        return False

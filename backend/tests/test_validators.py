from __future__ import annotations

import sys
from pathlib import Path

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.validators import (
    ValidationError,
    build_safe_output_path,
    parse_media_url,
    parse_youtube_url,
    resolve_safe_existing_folder,
    sanitize_filename,
)


class TestParseYouTubeUrl:
    def test_standard_watch_url(self) -> None:
        parsed = parse_youtube_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s")
        assert parsed.kind == "video"
        assert parsed.video_id == "dQw4w9WgXcQ"
        assert parsed.playlist_id is None
        assert parsed.has_playlist is False
        assert parsed.is_music is False
        assert parsed.normalized_url == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

    def test_watch_with_playlist_url(self) -> None:
        parsed = parse_youtube_url(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1234567890abcdef&index=3"
        )
        assert parsed.kind == "video_in_playlist"
        assert parsed.video_id == "dQw4w9WgXcQ"
        assert parsed.playlist_id == "PL1234567890abcdef"
        assert parsed.has_playlist is True
        assert parsed.is_playlist_page is False
        assert parsed.video_url == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        assert parsed.playlist_url == "https://www.youtube.com/playlist?list=PL1234567890abcdef"

    def test_youtube_music_watch_url(self) -> None:
        parsed = parse_youtube_url("https://music.youtube.com/watch?v=abcDEF12345&list=RDAMVMabc")
        assert parsed.is_music is True
        assert parsed.kind == "video_in_playlist"
        assert parsed.normalized_url.startswith("https://music.youtube.com/watch?")

    def test_playlist_only_url(self) -> None:
        parsed = parse_youtube_url("https://music.youtube.com/playlist?list=OLAK5uy_nTestList01")
        assert parsed.kind == "playlist"
        assert parsed.is_playlist_page is True
        assert parsed.video_id is None
        assert parsed.playlist_id == "OLAK5uy_nTestList01"
        assert parsed.is_music is True

    def test_youtu_be_short_url(self) -> None:
        parsed = parse_youtube_url("https://youtu.be/dQw4w9WgXcQ?list=PLabcdef1234")
        assert parsed.kind == "video_in_playlist"
        assert parsed.video_id == "dQw4w9WgXcQ"
        assert parsed.playlist_id == "PLabcdef1234"

    @pytest.mark.parametrize(
        "bad_url",
        [
            "",
            "   ",
            "ftp://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://evil.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
            "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com/watch?v=too_short",
            "https://www.youtube.com/playlist",
            "https://www.youtube.com/results?search_query=test",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ\r\nX-Injected: 1",
        ],
    )
    def test_rejects_invalid_and_unsafe_urls(self, bad_url: str) -> None:
        with pytest.raises(ValidationError):
            parse_youtube_url(bad_url)

    @pytest.mark.parametrize(
        ("url", "platform"),
        [
            ("https://www.tiktok.com/@creator/video/1234567890", "tiktok"),
            ("https://www.facebook.com/watch/?v=1234567890", "facebook"),
            ("https://www.instagram.com/reel/ABC123/", "instagram"),
            ("https://x.com/user/status/1234567890", "x"),
            ("https://twitter.com/user/status/1234567890", "x"),
        ],
    )
    def test_supported_multi_platform_urls(self, url: str, platform: str) -> None:
        parsed = parse_media_url(url)
        assert parsed.platform == platform
        assert parsed.kind == "video"
        assert parsed.normalized_url.startswith("https://")
        assert parsed.has_playlist is False


class TestFilenameSanitization:
    def test_strips_illegal_windows_chars(self) -> None:
        assert sanitize_filename('My Video: "Part 1/2" <HD> | Live?*') == "My Video Part 1 2 HD Live"

    def test_blocks_path_traversal_segments(self) -> None:
        result = sanitize_filename("../../etc/passwd")
        assert ".." not in result
        assert "/" not in result
        assert "\\" not in result

    def test_handles_windows_reserved_device_names(self) -> None:
        assert sanitize_filename("CON") == "_CON"
        assert sanitize_filename("nul.txt") == "_nul.txt"
        assert sanitize_filename("COM1") == "_COM1"
        assert sanitize_filename("lpt9") == "_lpt9"

    def test_handles_empty_and_dot_only_names(self) -> None:
        assert sanitize_filename("") == "download"
        assert sanitize_filename("   ...   ") == "download"
        assert sanitize_filename("///\\\\\\") == "download"

    def test_truncates_long_names_cleanly(self) -> None:
        long_title = "a" * 200
        result = sanitize_filename(long_title, max_length=120)
        assert len(result) == 120

    def test_preserves_unicode_letters(self) -> None:
        assert sanitize_filename("Café & Résumé — 日本語") == "Café & Résumé — 日本語"

    def test_safe_output_path_stays_inside_base_dir(self, tmp_path: Path) -> None:
        out = build_safe_output_path(
            tmp_path,
            "../../sneaky:title*",
            "mp4",
            subfolder="../evil_folder",
        )
        out.relative_to(tmp_path.resolve())
        assert out.suffix == ".mp4"
        assert ".." not in out.name

    def test_resolve_safe_existing_folder_blocks_escape(self, tmp_path: Path) -> None:
        base = tmp_path / "downloads"
        outside = tmp_path / "outside"
        outside.mkdir(parents=True)
        with pytest.raises(ValidationError):
            resolve_safe_existing_folder(base, str(outside))

        inside = base / "Playlist A"
        inside.mkdir(parents=True)
        assert resolve_safe_existing_folder(base, str(inside)) == inside.resolve()
        assert resolve_safe_existing_folder(base, None) == base.resolve()

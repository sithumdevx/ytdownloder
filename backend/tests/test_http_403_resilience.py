from __future__ import annotations

import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

import app.main as main_mod
import app.ytdlp_service as ytdlp_svc
from app.config import RuntimeConfig
from app.models import FormatOption
from app.queue_manager import DownloadQueueManager
from app.runtime_checks import (
    classify_ytdlp_error,
    classify_ytdlp_error_with_code,
    is_http_403_error,
)
from app.ytdlp_service import (
    YOUTUBE_CLIENT_FALLBACK_PROFILES,
    YtdlpOperationError,
    download_single_item,
    resolve_format_spec,
)


def _wait_until(predicate: Any, timeout: float = 4.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.03)
    return False


class TestHttp403Classification:
    @pytest.mark.parametrize(
        "msg",
        [
            "ERROR: unable to download video data: HTTP Error 403: Forbidden",
            "\x1b[0;31mERROR:\x1b[0m HTTP Error 403: Forbidden",
            "Got 403 Forbidden from CDN",
            "Request failed with status code 403",
            "HTTP_403_FORBIDDEN",
        ],
    )
    def test_detects_403_variants(self, msg: str) -> None:
        assert is_http_403_error(msg) is True

    @pytest.mark.parametrize(
        "msg",
        [
            None,
            "",
            "HTTP Error 404: Not Found",
            "HTTP Error 500: Internal Server Error",
            "This video is unavailable.",
        ],
    )
    def test_ignores_non_403_messages(self, msg: str | None) -> None:
        assert is_http_403_error(msg) is False

    def test_403_when_ytdlp_current_does_not_blame_outdated_version(self) -> None:
        raw = "ERROR: unable to download video data: HTTP Error 403: Forbidden"
        code, message = classify_ytdlp_error_with_code(
            RuntimeError(raw),
            ffmpeg_available=True,
            ytdlp_outdated=False,
        )
        assert code == "HTTP_403_FORBIDDEN"
        assert "already up to date" in message.lower()
        assert "pip install -U yt-dlp" not in message
        assert "outdated" not in message.lower()

        msg_only = classify_ytdlp_error(
            RuntimeError(raw),
            ffmpeg_available=True,
            ytdlp_outdated=False,
        )
        assert msg_only == message

    def test_403_when_ytdlp_outdated_suggests_upgrade(self) -> None:
        code, message = classify_ytdlp_error_with_code(
            RuntimeError("HTTP Error 403: Forbidden"),
            ffmpeg_available=True,
            ytdlp_outdated=True,
        )
        assert code == "HTTP_403_FORBIDDEN"
        assert "pip install -U yt-dlp" in message


class TestFallbackWiring:
    def test_extract_info_falls_back_on_403_and_passes_resilient_opts(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        seen_opts: list[dict[str, Any]] = []
        cookie_file = tmp_path / "cookies.txt"
        cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")

        monkeypatch.setenv("YTDL_COOKIES_FILE", str(cookie_file))
        monkeypatch.setenv("YTDL_USER_AGENT", "CustomAgent/1.0")
        monkeypatch.setenv("YTDL_CONCURRENT_FRAGMENTS", "4")
        monkeypatch.setenv("YTDL_PLAYER_CLIENTS", "tv_downgraded,web")

        class FakeYDL:
            def __init__(self, opts: dict[str, Any]) -> None:
                self.opts = opts
                seen_opts.append(opts)

            def __enter__(self) -> "FakeYDL":
                return self

            def __exit__(self, *args: Any) -> bool:
                return False

            def extract_info(self, url: str, download: bool = False) -> dict[str, Any]:
                if len(seen_opts) == 1:
                    raise RuntimeError("ERROR: HTTP Error 403: Forbidden")
                return {"id": "jNQXAC9IVRw", "title": "Me at the zoo", "formats": []}

        class FakeYtDlpModule:
            YoutubeDL = FakeYDL

        monkeypatch.setattr(ytdlp_svc, "_import_ytdlp", lambda: FakeYtDlpModule)

        info = ytdlp_svc._extract_info("https://www.youtube.com/watch?v=jNQXAC9IVRw", flat=False)
        assert info["id"] == "jNQXAC9IVRw"
        assert len(seen_opts) == 2

        first, second = seen_opts[0], seen_opts[1]
        assert first["extractor_args"] == {"youtube": {"player_client": ["tv_downgraded", "web"]}}
        assert second.get("extractor_args") is None  # 'default' profile has empty extractor_args
        assert first["cookiefile"] == str(cookie_file.resolve())
        assert first["http_headers"]["User-Agent"] == "CustomAgent/1.0"
        assert first["retries"] >= 2
        assert first["extractor_retries"] >= 2
        assert set(first["retry_sleep_functions"].keys()) == {"http", "fragment", "extractor"}

    def test_extract_info_does_not_fallback_on_non_403(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls = 0

        class FakeYDL:
            def __init__(self, opts: dict[str, Any]) -> None:
                self.opts = opts

            def __enter__(self) -> "FakeYDL":
                return self

            def __exit__(self, *args: Any) -> bool:
                return False

            def extract_info(self, url: str, download: bool = False) -> dict[str, Any]:
                nonlocal calls
                calls += 1
                raise RuntimeError("ERROR: Private video. Sign in if you've been granted access.")

        class FakeYtDlpModule:
            YoutubeDL = FakeYDL

        monkeypatch.setattr(ytdlp_svc, "_import_ytdlp", lambda: FakeYtDlpModule)

        with pytest.raises(RuntimeError, match="Private video"):
            ytdlp_svc._extract_info("https://www.youtube.com/watch?v=jNQXAC9IVRw", flat=False)
        assert calls == 1

    def test_download_retries_fallback_on_403_and_cleans_partials(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        seen_opts: list[dict[str, Any]] = []
        partial_during_attempt_2: list[bool] = []

        monkeypatch.delenv("YTDL_PLAYER_CLIENTS", raising=False)
        monkeypatch.setattr(ytdlp_svc, "check_ffmpeg", lambda: {"available": False, "path": None, "message": None})
        monkeypatch.setattr(ytdlp_svc, "check_ytdlp", lambda: {"available": True, "version": "2026.12.12", "outdated": False})

        class FakeYDL:
            def __init__(self, opts: dict[str, Any]) -> None:
                self.opts = opts
                seen_opts.append(opts)

            def __enter__(self) -> "FakeYDL":
                return self

            def __exit__(self, *args: Any) -> bool:
                return False

            def extract_info(self, url: str, download: bool = True) -> dict[str, Any]:
                target_file = tmp_path / "Sample Video.mp4"
                part_file = tmp_path / "Sample Video.mp4.part"
                if len(seen_opts) == 1:
                    part_file.write_bytes(b"partial")
                    self.opts["logger"].error("ERROR: unable to download video data: HTTP Error 403: Forbidden")
                    raise RuntimeError("Download failed")
                partial_during_attempt_2.append(part_file.exists())
                target_file.write_bytes(b"complete")
                return {"requested_downloads": [{"filepath": str(target_file)}]}

        class FakeYtDlpModule:
            YoutubeDL = FakeYDL

        monkeypatch.setattr(ytdlp_svc, "_import_ytdlp", lambda: FakeYtDlpModule)

        spec = resolve_format_spec("video-360p", "video")
        result = download_single_item(
            url="https://www.youtube.com/watch?v=jNQXAC9IVRw",
            title="Sample Video",
            video_id="jNQXAC9IVRw",
            format_spec=spec,
            output_dir=tmp_path,
            subfolder=None,
            cancel_event=threading.Event(),
            on_progress=lambda _: None,
        )
        assert result.exists()
        assert result.read_bytes() == b"complete"
        assert len(seen_opts) == 2
        assert partial_during_attempt_2 == [False]
        assert seen_opts[0]["retries"] == 5
        assert seen_opts[0]["fragment_retries"] == 5
        assert seen_opts[0]["concurrent_fragment_downloads"] >= 1
        assert seen_opts[1]["extractor_args"] == YOUTUBE_CLIENT_FALLBACK_PROFILES[1]["extractor_args"]

    def test_download_exhausted_403_raises_http_403_operation_error(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        calls = 0

        monkeypatch.delenv("YTDL_PLAYER_CLIENTS", raising=False)
        monkeypatch.setattr(ytdlp_svc, "check_ffmpeg", lambda: {"available": False, "path": None, "message": None})
        monkeypatch.setattr(ytdlp_svc, "check_ytdlp", lambda: {"available": True, "version": "2026.12.12", "outdated": False})

        class FakeYDL:
            def __init__(self, opts: dict[str, Any]) -> None:
                self.opts = opts

            def __enter__(self) -> "FakeYDL":
                return self

            def __exit__(self, *args: Any) -> bool:
                return False

            def extract_info(self, url: str, download: bool = True) -> dict[str, Any]:
                nonlocal calls
                calls += 1
                raise RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden")

        class FakeYtDlpModule:
            YoutubeDL = FakeYDL

        monkeypatch.setattr(ytdlp_svc, "_import_ytdlp", lambda: FakeYtDlpModule)

        spec = resolve_format_spec("video-360p", "video")
        with pytest.raises(YtdlpOperationError) as exc_info:
            download_single_item(
                url="https://www.youtube.com/watch?v=jNQXAC9IVRw",
                title="Blocked Video",
                video_id="jNQXAC9IVRw",
                format_spec=spec,
                output_dir=tmp_path,
                subfolder=None,
                cancel_event=threading.Event(),
                on_progress=lambda _: None,
            )
        assert exc_info.value.code == "HTTP_403_FORBIDDEN"
        assert "already up to date" in exc_info.value.message.lower()
        assert calls == len(YOUTUBE_CLIENT_FALLBACK_PROFILES)


class TestQueueAndApi403Resilience:
    def test_playlist_single_403_item_does_not_abort_queue(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path), max_concurrency=2)

        def runner(
            *,
            url: str,
            title: str,
            video_id: str | None,
            format_spec: FormatOption,
            output_dir: Path,
            subfolder: str | None,
            cancel_event: threading.Event,
            on_progress: Any,
        ) -> Path:
            if video_id == "blocked403a":
                raise YtdlpOperationError("HTTP_403_FORBIDDEN", "HTTP 403 Forbidden after fallbacks.")
            if video_id == "blocked403b":
                raise RuntimeError("ERROR: HTTP Error 403: Forbidden")
            out = output_dir / f"{video_id}.mp4"
            out.write_bytes(b"ok")
            return out

        manager = DownloadQueueManager(cfg, item_runner=runner)
        manager.start()
        try:
            spec = resolve_format_spec("video-360p", "video")
            job = manager.create_job(
                title="Playlist 403 Test",
                source_url="https://www.youtube.com/playlist?list=PL403test123",
                is_playlist=True,
                format_spec=spec,
                entries=[
                    {"url": "https://www.youtube.com/watch?v=good0000001", "title": "Good 1", "video_id": "good0000001"},
                    {"url": "https://www.youtube.com/watch?v=blocked403a", "title": "Blocked A", "video_id": "blocked403a"},
                    {"url": "https://www.youtube.com/watch?v=good0000002", "title": "Good 2", "video_id": "good0000002"},
                    {"url": "https://www.youtube.com/watch?v=blocked403b", "title": "Blocked B", "video_id": "blocked403b"},
                ],
            )
            assert _wait_until(
                lambda: (j := manager.get_job(job.job_id)) is not None
                and j.active_items == 0
                and j.queued_items == 0
            )
            state = manager.get_job(job.job_id)
            assert state is not None
            assert state.status == "partial"
            assert state.done_items == 2
            assert state.error_items == 2
            assert state.unavailable_items == 0
            by_vid = {i.video_id: i for i in state.items}
            assert by_vid["good0000001"].status == "done"
            assert by_vid["good0000002"].status == "done"
            assert by_vid["blocked403a"].status == "error"
            assert by_vid["blocked403a"].error_code == "HTTP_403_FORBIDDEN"
            assert by_vid["blocked403b"].status == "error"
            assert by_vid["blocked403b"].error_code == "HTTP_403_FORBIDDEN"
        finally:
            manager.stop()

    def test_probe_surfaces_http_403_forbidden_code(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path))
        app = main_mod.create_app(runtime_config=cfg)

        def fake_probe(*args: Any, **kwargs: Any) -> Any:
            raise YtdlpOperationError(
                "HTTP_403_FORBIDDEN",
                "YouTube rejected the media stream with HTTP 403 Forbidden.",
            )

        monkeypatch.setattr(main_mod, "probe_youtube_url", fake_probe)
        with TestClient(app) as client:
            resp = client.post(
                "/probe",
                json={"url": "https://www.youtube.com/watch?v=jNQXAC9IVRw"},
            )
            assert resp.status_code == 502
            body = resp.json()
            assert body["code"] == "HTTP_403_FORBIDDEN"
            assert body["detail"]["code"] == "HTTP_403_FORBIDDEN"

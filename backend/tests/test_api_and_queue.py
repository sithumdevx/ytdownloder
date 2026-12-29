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

from app.config import RuntimeConfig, is_allowed_extension_origin
from app.main import create_app
from app.models import FormatOption
from app.queue_manager import DownloadQueueManager
from app.runtime_checks import classify_ytdlp_error
from app.ytdlp_service import (
    DownloadCancelledError,
    build_audio_options,
    build_video_options,
    resolve_format_spec,
)


def _wait_until(predicate: Any, timeout: float = 4.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.03)
    return False


class TestCorsAndSecurity:
    def test_extension_origin_matcher(self) -> None:
        assert is_allowed_extension_origin("chrome-extension://abcdefghijklmnopabcdefghijklmnop")
        assert is_allowed_extension_origin("edge-extension://abcdefghijklmnopabcdefghijklmnop")
        assert not is_allowed_extension_origin("https://www.youtube.com")
        assert not is_allowed_extension_origin("https://evil.example.com")
        assert not is_allowed_extension_origin("http://127.0.0.1:3000")
        assert not is_allowed_extension_origin("null")
        assert not is_allowed_extension_origin("")

    def test_blocks_non_extension_origin_header(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path))
        app = create_app(runtime_config=cfg)
        with TestClient(app) as client:
            resp = client.get("/health", headers={"Origin": "https://evil.example.com"})
            assert resp.status_code == 403
            assert resp.json()["code"] == "ORIGIN_FORBIDDEN"

            ok_resp = client.get(
                "/health",
                headers={"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"},
            )
            assert ok_resp.status_code == 200
            assert (
                ok_resp.headers.get("access-control-allow-origin")
                == "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
            )

    def test_probe_rejects_non_youtube_url(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path))
        app = create_app(runtime_config=cfg)
        with TestClient(app) as client:
            resp = client.post("/probe", json={"url": "https://vimeo.com/123456"})
            assert resp.status_code == 400

    def test_open_folder_rejects_path_outside_output_dir(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path / "downloads"))
        outside = tmp_path / "outside"
        outside.mkdir(parents=True)
        app = create_app(runtime_config=cfg)
        with TestClient(app) as client:
            resp = client.post("/open-folder", json={"path": str(outside)})
            assert resp.status_code == 400


class TestFormatOptionsAndErrors:
    def test_build_video_and_audio_options_with_sizes(self) -> None:
        formats = [
            {
                "height": 1080,
                "ext": "mp4",
                "vcodec": "avc1.640028",
                "acodec": "none",
                "filesize": 50_000_000,
                "fps": 30,
            },
            {
                "height": 720,
                "ext": "mp4",
                "vcodec": "avc1.4d401f",
                "acodec": "none",
                "filesize_approx": 25_000_000,
                "fps": 30,
            },
            {
                "height": 360,
                "ext": "mp4",
                "vcodec": "avc1.42001E",
                "acodec": "mp4a.40.2",
                "filesize": 12_000_000,
                "fps": 30,
            },
            {
                "ext": "m4a",
                "vcodec": "none",
                "acodec": "mp4a.40.2",
                "abr": 128,
                "filesize": 3_000_000,
            },
        ]
        vopts = build_video_options(formats, duration_seconds=180.0)
        ids = [o.id for o in vopts]
        assert ids[:4] == [
            "video-1080p",
            "video-1080p-mkv",
            "video-1080p-webm",
            "video-1080p-mov",
        ]
        assert vopts[0].requires_ffmpeg is True
        assert vopts[0].estimated_size_bytes == 53_000_000
        assert vopts[1].container == "mkv"
        assert vopts[1].requires_ffmpeg is True

        aopts = build_audio_options(duration_seconds=180.0, best_audio_bytes=3_000_000)
        assert any(o.id == "audio-mp3-320" and o.container == "mp3" for o in aopts)
        assert any(o.id == "audio-wav" and o.container == "wav" for o in aopts)

    def test_resolve_format_spec_validates_id(self) -> None:
        spec = resolve_format_spec("video-1080p", "video")
        assert spec.height == 1080
        assert spec.requires_ffmpeg is True
        low = resolve_format_spec("video-360p", "video")
        assert low.requires_ffmpeg is False
        audio = resolve_format_spec("audio-mp3-192", "audio")
        assert audio.container == "mp3"
        assert audio.audio_bitrate_kbps == 192
        wav = resolve_format_spec("audio-wav", "audio")
        assert wav.container == "wav"
        mkv = resolve_format_spec("video-1080p-mkv", "video")
        assert mkv.container == "mkv"
        assert mkv.requires_ffmpeg is True
        with pytest.raises(ValueError, match="Unsupported audio format option"):
            resolve_format_spec("audio-m4a-best", "audio")

    def test_error_classification_gives_clear_hints(self) -> None:
        msg_ffmpeg = classify_ytdlp_error(
            RuntimeError("ffprobe and ffmpeg not found. Please install."),
            ffmpeg_available=False,
        )
        assert "ffmpeg" in msg_ffmpeg.lower()
        msg_outdated = classify_ytdlp_error(
            RuntimeError("ERROR: Unable to extract nsig function"),
            ffmpeg_available=True,
        )
        assert "pip install -U yt-dlp" in msg_outdated


class TestQueueConcurrencyCancelRetry:
    def test_concurrency_limit_cancel_and_retry(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path), max_concurrency=2)

        lock = threading.Lock()
        active_now = 0
        max_seen = 0
        attempts_by_id: dict[str, int] = {}

        def fake_runner(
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
            nonlocal active_now, max_seen
            key = video_id or title
            with lock:
                active_now += 1
                max_seen = max(max_seen, active_now)
                attempts_by_id[key] = attempts_by_id.get(key, 0) + 1
                attempt = attempts_by_id[key]

            try:
                on_progress({"status": "downloading", "progress": 30.0})
                if key == "failonce" and attempt == 1:
                    raise RuntimeError("Simulated transient error")
                if key == "slowcancel":
                    for _ in range(40):
                        if cancel_event.is_set():
                            raise DownloadCancelledError("cancelled")
                        time.sleep(0.05)
                time.sleep(0.08)
                on_progress({"status": "merging", "progress": 95.0})
                time.sleep(0.05)
                out = output_dir / f"{key}.mp4"
                out.write_bytes(b"ok")
                return out
            finally:
                with lock:
                    active_now -= 1

        manager = DownloadQueueManager(cfg, item_runner=fake_runner)
        manager.start()
        try:
            spec = resolve_format_spec("video-360p", "video")
            job = manager.create_job(
                title="Test Playlist",
                source_url="https://www.youtube.com/playlist?list=PLtest1234",
                is_playlist=True,
                format_spec=spec,
                entries=[
                    {"url": "https://www.youtube.com/watch?v=vid11111111", "title": "One", "video_id": "vid11111111"},
                    {"url": "https://www.youtube.com/watch?v=failonce000", "title": "FailOnce", "video_id": "failonce"},
                    {"url": "https://www.youtube.com/watch?v=vid33333333", "title": "Three", "video_id": "vid33333333"},
                    {"url": "https://www.youtube.com/watch?v=slowcancel0", "title": "Slow", "video_id": "slowcancel"},
                ],
            )

            slow_item_id = next(i.item_id for i in job.items if i.video_id == "slowcancel")
            fail_item_id = next(i.item_id for i in job.items if i.video_id == "failonce")

            assert _wait_until(
                lambda: (j := manager.get_job(job.job_id)) is not None
                and next(i for i in j.items if i.item_id == fail_item_id).status == "error"
            )
            manager.cancel_item(job.job_id, slow_item_id)

            assert _wait_until(
                lambda: (j := manager.get_job(job.job_id)) is not None
                and j.active_items == 0
                and j.queued_items == 0
            )
            mid = manager.get_job(job.job_id)
            assert mid is not None
            assert max_seen <= 2
            assert next(i for i in mid.items if i.item_id == slow_item_id).status == "cancelled"
            assert next(i for i in mid.items if i.item_id == fail_item_id).status == "error"

            # Retry the failed item and confirm it completes.
            manager.retry_item(job.job_id, fail_item_id)
            assert _wait_until(
                lambda: (j := manager.get_job(job.job_id)) is not None
                and next(i for i in j.items if i.item_id == fail_item_id).status == "done"
            )
        finally:
            manager.stop()

    def test_sse_snapshot_format(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path))
        manager = DownloadQueueManager(cfg)
        sse = manager.format_sse_snapshot()
        assert sse.startswith("event: snapshot\ndata: ")
        assert sse.endswith("\n\n")

    def test_get_jobs_and_clear_completed_never_drop_error_or_active_jobs(self, tmp_path: Path) -> None:
        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path), max_concurrency=1)

        gate = threading.Event()

        def controlled_runner(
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
            if video_id == "failjob0000":
                raise RuntimeError("Permanent boom")
            if video_id == "activejob00":
                on_progress({"status": "downloading", "progress": 25.0})
                gate.wait(timeout=3.0)
            out = output_dir / f"{video_id}.mp4"
            out.write_bytes(b"ok")
            return out

        manager = DownloadQueueManager(cfg, item_runner=controlled_runner)
        manager.start()
        try:
            spec = resolve_format_spec("video-360p", "video")
            done_job = manager.create_job(
                title="Done Job",
                source_url="https://www.youtube.com/watch?v=donejob0000",
                is_playlist=False,
                format_spec=spec,
                entries=[{"url": "https://www.youtube.com/watch?v=donejob0000", "title": "Done", "video_id": "donejob0000"}],
            )
            assert _wait_until(lambda: (j := manager.get_job(done_job.job_id)) is not None and j.status == "done")

            err_job = manager.create_job(
                title="Error Job",
                source_url="https://www.youtube.com/watch?v=failjob0000",
                is_playlist=False,
                format_spec=spec,
                entries=[{"url": "https://www.youtube.com/watch?v=failjob0000", "title": "Fail", "video_id": "failjob0000"}],
            )
            assert _wait_until(lambda: (j := manager.get_job(err_job.job_id)) is not None and j.status == "error")

            active_job = manager.create_job(
                title="Active Job",
                source_url="https://www.youtube.com/watch?v=activejob00",
                is_playlist=False,
                format_spec=spec,
                entries=[{"url": "https://www.youtube.com/watch?v=activejob00", "title": "Active", "video_id": "activejob00"}],
            )
            assert _wait_until(lambda: (j := manager.get_job(active_job.job_id)) is not None and j.status == "downloading")

            # Polling snapshots repeatedly must keep all jobs intact.
            snap1 = manager.get_snapshot()
            snap2 = manager.get_snapshot()
            assert {j.job_id for j in snap1.jobs} == {done_job.job_id, err_job.job_id, active_job.job_id}
            assert {j.job_id for j in snap2.jobs} == {done_job.job_id, err_job.job_id, active_job.job_id}

            # clear_completed must ONLY remove done/cancelled jobs.
            removed = manager.clear_completed()
            assert removed == 1
            remaining = {j.job_id for j in manager.get_snapshot().jobs}
            assert remaining == {err_job.job_id, active_job.job_id}
        finally:
            gate.set()
            manager.stop()

    def test_download_returns_structured_json_error_codes(self, tmp_path: Path, monkeypatch: Any) -> None:
        import app.main as main_mod

        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path))
        app = create_app(runtime_config=cfg)
        monkeypatch.setattr(
            main_mod,
            "check_ffmpeg",
            lambda: {
                "available": False,
                "path": None,
                "ffprobe_path": None,
                "found_via": None,
                "version": None,
                "install_hint": "winget install Gyan.FFmpeg",
                "message": "ffmpeg missing test",
            },
        )
        with TestClient(app) as client:
            r_url = client.post(
                "/download",
                json={"url": "https://evil.example/watch?v=dQw4w9WgXcQ", "mode": "video", "format_id": "video-360p"},
            )
            assert r_url.status_code == 400
            assert r_url.json()["code"] == "INVALID_URL"
            assert r_url.json()["detail"]["code"] == "INVALID_URL"

            r_fmt = client.post(
                "/download",
                json={"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "mode": "video", "format_id": "video-99999p"},
            )
            assert r_fmt.status_code == 400
            assert r_fmt.json()["code"] == "INVALID_FORMAT"

            r_ff = client.post(
                "/download",
                json={"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "mode": "video", "format_id": "video-1080p"},
            )
            assert r_ff.status_code == 503
            assert r_ff.json()["code"] == "FFMPEG_MISSING"
            assert r_ff.json()["detail"]["code"] == "FFMPEG_MISSING"

            r_pl = client.post(
                "/download",
                json={
                    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                    "mode": "video",
                    "format_id": "video-360p",
                    "download_playlist": True,
                },
            )
            assert r_pl.status_code == 400
            assert r_pl.json()["code"] == "PLAYLIST_REQUIRED"

    def test_mix_playlist_detection_and_ansi_stripping(self, tmp_path: Path) -> None:
        from app.runtime_checks import strip_ansi
        from app.validators import is_mix_playlist_id, parse_youtube_url

        # Mix / radio ID detection
        assert is_mix_playlist_id("RDdQw4w9WgXcQ")
        assert is_mix_playlist_id("RDMM")
        assert is_mix_playlist_id("RDAMVMabcDEF12345")
        assert is_mix_playlist_id("rdclak5uy_abc")
        assert not is_mix_playlist_id("PL1234567890")
        assert not is_mix_playlist_id("OLAK5uy_nTestList01")
        assert not is_mix_playlist_id(None)

        parsed_mix = parse_youtube_url("https://music.youtube.com/watch?v=abcDEF12345&list=RDAMVMabc")
        assert parsed_mix.is_mix is True
        assert parsed_mix.playlist_supported is False

        parsed_pl = parse_youtube_url("https://www.youtube.com/watch?v=abcDEF12345&list=PL1234567890")
        assert parsed_pl.is_mix is False
        assert parsed_pl.playlist_supported is True

        # ANSI escape sequence stripping
        noisy = "\x1b[0;31mERROR:\x1b[0m [youtube:tab] \x1b[1;33mUnavailable\x1b[0m"
        assert strip_ansi(noisy) == "ERROR: [youtube:tab] Unavailable"
        classified = classify_ytdlp_error(RuntimeError(noisy), ffmpeg_available=True)
        assert "\x1b[" not in classified

        cfg = RuntimeConfig()
        cfg.update(output_dir=str(tmp_path))
        app = create_app(runtime_config=cfg)
        with TestClient(app) as client:
            r_dl_mix = client.post(
                "/download",
                json={
                    "url": "https://music.youtube.com/watch?v=abcDEF12345&list=RDMMabcDEF12345",
                    "mode": "video",
                    "format_id": "video-360p",
                    "download_playlist": True,
                },
            )
            assert r_dl_mix.status_code == 400
            body = r_dl_mix.json()
            assert body["code"] == "MIX_UNSUPPORTED"
            assert body["playlist_supported"] is False
            assert body["is_mix"] is True
            assert body["detail"]["code"] == "MIX_UNSUPPORTED"

            r_probe_mix_pl = client.post(
                "/probe",
                json={"url": "https://www.youtube.com/playlist?list=RDdQw4w9WgXcQ"},
            )
            assert r_probe_mix_pl.status_code == 400
            pbody = r_probe_mix_pl.json()
            assert pbody["code"] == "MIX_UNSUPPORTED"
            assert pbody["playlist_supported"] is False
            assert pbody["is_mix"] is True

    def test_playlist_partial_success_unavailable_and_retry_failed_only(self, tmp_path: Path) -> None:
        from app.runtime_checks import classify_ytdlp_error, is_unavailable_error_message

        assert is_unavailable_error_message("This video is members-only and cannot be downloaded.")
        assert is_unavailable_error_message("This video is private and cannot be downloaded.")
        assert is_unavailable_error_message("This video is unavailable or has been removed.")
        assert not is_unavailable_error_message("HTTP Error 500: Internal Server Error")

        members_msg = classify_ytdlp_error(
            RuntimeError("Join this channel to get access to members-only content"),
            ffmpeg_available=True,
        )
        assert "members-only" in members_msg.lower()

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
            if video_id == "unavail0000":
                raise RuntimeError("This video is unavailable or has been removed.")
            if video_id == "member00000":
                raise RuntimeError("This video is members-only and cannot be downloaded.")
            if video_id == "cancel00000":
                for _ in range(40):
                    if cancel_event.is_set():
                        raise DownloadCancelledError("cancelled")
                    time.sleep(0.03)
            out = output_dir / f"{video_id}.mp4"
            out.write_bytes(b"ok")
            return out

        manager = DownloadQueueManager(cfg, item_runner=runner)
        manager.start()
        try:
            spec = resolve_format_spec("video-360p", "video")
            job = manager.create_job(
                title="Mixed Playlist",
                source_url="https://www.youtube.com/playlist?list=PLmixed1234",
                is_playlist=True,
                format_spec=spec,
                entries=[
                    {"url": "https://www.youtube.com/watch?v=good0000001", "title": "Good 1", "video_id": "good0000001"},
                    {"url": "https://www.youtube.com/watch?v=unavail0000", "title": "Removed", "video_id": "unavail0000"},
                    {"url": "https://www.youtube.com/watch?v=member00000", "title": "Members", "video_id": "member00000"},
                    {"url": "https://www.youtube.com/watch?v=good0000002", "title": "Good 2", "video_id": "good0000002"},
                    {"url": "https://www.youtube.com/watch?v=cancel00000", "title": "Cancelled", "video_id": "cancel00000"},
                ],
            )
            cancel_item_id = next(i.item_id for i in job.items if i.video_id == "cancel00000")
            manager.cancel_item(job.job_id, cancel_item_id)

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
            assert state.unavailable_items == 2
            assert state.cancelled_items == 1

            # retry_job() MUST only re-queue 'error' items — never 'done' or 'cancelled'.
            after_retry = manager.retry_job(job.job_id)
            assert after_retry is not None
            by_vid = {i.video_id: i.status for i in after_retry.items}
            assert by_vid["good0000001"] == "done"
            assert by_vid["good0000002"] == "done"
            assert by_vid["cancel00000"] == "cancelled"
            assert by_vid["unavail0000"] in ("queued", "downloading", "error")
            assert by_vid["member00000"] in ("queued", "downloading", "error")
        finally:
            manager.stop()

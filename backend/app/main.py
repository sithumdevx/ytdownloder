from __future__ import annotations

import asyncio
import logging
import subprocess
import sys
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncGenerator

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

logger = logging.getLogger("ytdl.api")

from .config import (
    EXTENSION_ORIGIN_REGEX,
    HOST,
    MAX_PLAYLIST_ITEMS,
    PORT,
    RuntimeConfig,
    is_allowed_extension_origin,
)
from .models import (
    ConfigUpdateRequest,
    DownloadRequest,
    JobState,
    JobsSnapshot,
    OpenFolderRequest,
    ProbeRequest,
    ProbeResponse,
)
from .queue_manager import DownloadQueueManager
from .runtime_checks import check_ffmpeg, get_runtime_status, strip_ansi
from .validators import (
    MIX_UNSUPPORTED_MESSAGE,
    ValidationError,
    parse_media_url,
    resolve_safe_existing_folder,
)
from .ytdlp_service import (
    MixPlaylistUnsupportedError,
    RuntimePrerequisiteError,
    YtdlpOperationError,
    fetch_playlist_entries,
    probe_youtube_url,
    resolve_format_spec,
)


def _api_error(
    status_code: int,
    code: str,
    message: str,
    *,
    install_hint: str | None = None,
    extra: dict[str, Any] | None = None,
) -> JSONResponse:
    """Return consistent JSON error payload with explicit code and ANSI-free message."""
    clean_message = strip_ansi(message) or "Request failed."
    logger.warning("API error %s [%s]: %s", status_code, code, clean_message)
    detail_obj: dict[str, Any] = {"code": code, "message": clean_message}
    if install_hint:
        detail_obj["install_hint"] = install_hint
    if extra:
        detail_obj.update(extra)
    payload: dict[str, Any] = {
        "code": code,
        "message": clean_message,
        "detail": detail_obj,
    }
    if install_hint:
        payload["install_hint"] = install_hint
    if extra:
        payload.update(extra)
    return JSONResponse(status_code=status_code, content=payload)


def _open_directory_in_os(folder: Path) -> None:
    if sys.platform == "win32":
        os.startfile(str(folder))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(folder)], shell=False)
    else:
        subprocess.Popen(["xdg-open", str(folder)], shell=False)


def create_app(
    *,
    runtime_config: RuntimeConfig | None = None,
    queue_manager: DownloadQueueManager | None = None,
) -> FastAPI:
    cfg = runtime_config or RuntimeConfig()
    manager = queue_manager or DownloadQueueManager(cfg)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
        cfg.ensure_output_dir()
        manager.start()
        try:
            yield
        finally:
            manager.stop()

    app = FastAPI(
        title="Downloder Backend",
        version="1.0.0",
        description="Local-only FastAPI backend for Downloder.",
        lifespan=lifespan,
    )
    app.state.config = cfg
    app.state.queue = manager

    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=EXTENSION_ORIGIN_REGEX,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Accept"],
    )

    @app.middleware("http")
    async def enforce_extension_origin(request: Request, call_next: Any) -> Any:
        """Block cross-origin browser requests from ordinary websites (CSRF defense)."""
        origin = request.headers.get("origin")
        if origin is not None and not is_allowed_extension_origin(origin):
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={
                    "detail": "Origin not allowed. Only Chrome and Edge extension origins may access this local API.",
                    "code": "ORIGIN_FORBIDDEN",
                },
            )
        return await call_next(request)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        runtime = get_runtime_status()
        return {
            "status": "ok" if runtime["ready"] else "degraded",
            "host": HOST,
            "port": PORT,
            "runtime": runtime,
            "config": cfg.snapshot(),
            "queue": manager.get_snapshot().summary,
        }

    @app.get("/config")
    async def get_config() -> dict[str, object]:
        return cfg.snapshot()

    @app.post("/config")
    async def update_config(payload: ConfigUpdateRequest) -> dict[str, object]:
        try:
            updated = cfg.update(
                output_dir=payload.output_dir,
                max_concurrency=payload.max_concurrency,
            )
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        manager.notify_config_changed()
        return updated

    @app.post("/probe", response_model=ProbeResponse)
    async def probe(payload: ProbeRequest) -> Any:
        try:
            parsed = parse_media_url(payload.url)
        except ValidationError as exc:
            return _api_error(status.HTTP_400_BAD_REQUEST, "INVALID_URL", str(exc))

        try:
            return await asyncio.to_thread(
                probe_youtube_url,
                parsed,
                include_playlist=payload.include_playlist,
            )
        except MixPlaylistUnsupportedError as exc:
            return _api_error(
                status.HTTP_400_BAD_REQUEST,
                exc.code,
                exc.message,
                extra={"playlist_supported": False, "is_mix": True},
            )
        except RuntimePrerequisiteError as exc:
            return _api_error(status.HTTP_503_SERVICE_UNAVAILABLE, exc.code, exc.message)
        except YtdlpOperationError as exc:
            return _api_error(status.HTTP_502_BAD_GATEWAY, exc.code, exc.message)
        except Exception as exc:
            return _api_error(status.HTTP_502_BAD_GATEWAY, "PROBE_FAILED", str(exc))

    @app.post("/download", response_model=JobState, status_code=status.HTTP_202_ACCEPTED)
    async def enqueue_download(payload: DownloadRequest) -> Any:
        try:
            parsed = parse_media_url(payload.url)
        except ValidationError as exc:
            return _api_error(status.HTTP_400_BAD_REQUEST, "INVALID_URL", str(exc))

        try:
            format_spec = resolve_format_spec(payload.format_id, payload.mode)
        except ValueError as exc:
            return _api_error(status.HTTP_400_BAD_REQUEST, "INVALID_FORMAT", str(exc))

        # Explicit fresh per-request check so ffmpeg availability is never stale or silently dropped.
        if format_spec.requires_ffmpeg:
            ffmpeg = check_ffmpeg()
            if not ffmpeg["available"]:
                return _api_error(
                    status.HTTP_503_SERVICE_UNAVAILABLE,
                    "FFMPEG_MISSING",
                    str(ffmpeg["message"]),
                    install_hint=str(ffmpeg["install_hint"]),
                )

        wants_playlist = payload.download_playlist or parsed.is_playlist_page
        if wants_playlist:
            if not parsed.playlist_url:
                return _api_error(
                    status.HTTP_400_BAD_REQUEST,
                    "PLAYLIST_REQUIRED",
                    "Playlist download requested, but the URL does not contain a valid `list=` parameter.",
                )
            if parsed.is_mix:
                return _api_error(
                    status.HTTP_400_BAD_REQUEST,
                    "MIX_UNSUPPORTED",
                    MIX_UNSUPPORTED_MESSAGE,
                    extra={"playlist_supported": False, "is_mix": True},
                )
            max_items = payload.max_playlist_items or MAX_PLAYLIST_ITEMS
            try:
                playlist_title, entries, _ = await asyncio.to_thread(
                    fetch_playlist_entries,
                    parsed.playlist_url,
                    is_music=parsed.is_music,
                    max_items=max_items,
                    playlist_id=parsed.playlist_id,
                )
            except MixPlaylistUnsupportedError as exc:
                return _api_error(
                    status.HTTP_400_BAD_REQUEST,
                    exc.code,
                    exc.message,
                    extra={"playlist_supported": False, "is_mix": True},
                )
            except RuntimePrerequisiteError as exc:
                return _api_error(status.HTTP_503_SERVICE_UNAVAILABLE, exc.code, exc.message)
            except YtdlpOperationError as exc:
                return _api_error(status.HTTP_502_BAD_GATEWAY, exc.code, exc.message)
            except Exception as exc:
                return _api_error(status.HTTP_502_BAD_GATEWAY, "PLAYLIST_FETCH_FAILED", str(exc))

            if not entries:
                return _api_error(
                    status.HTTP_404_NOT_FOUND,
                    "PLAYLIST_EMPTY",
                    "No downloadable public items were found in this playlist.",
                )

            job_entries = [
                {"url": e.url, "title": e.title, "video_id": e.id} for e in entries
            ]
            job = manager.create_job(
                title=playlist_title,
                source_url=parsed.playlist_url,
                is_playlist=True,
                format_spec=format_spec,
                entries=job_entries,
                subfolder=playlist_title,
            )
            logger.info(
                "Queued playlist job %s (%d items, %s)",
                job.job_id,
                job.total_items,
                job.format_label,
            )
            return job

        if not parsed.video_url or (parsed.platform == "youtube" and not parsed.video_id):
            return _api_error(
                status.HTTP_400_BAD_REQUEST,
                "VIDEO_REQUIRED",
                "URL does not point to a single downloadable video.",
            )

        # Use caller-supplied probed title for instant queueing; fall back to lightweight probe/ID.
        provided_title = (payload.title or "").strip()
        if provided_title:
            item_title = provided_title
        else:
            item_title = parsed.video_id or f"{parsed.platform.title()} media"
            try:
                probe_data = await asyncio.to_thread(
                    probe_youtube_url,
                    parsed,
                    include_playlist=False,
                )
                if probe_data.title:
                    item_title = probe_data.title
            except Exception:
                item_title = parsed.video_id

        job = manager.create_job(
            title=item_title,
            source_url=parsed.video_url,
            is_playlist=False,
            format_spec=format_spec,
            entries=[
                {"url": parsed.video_url, "title": item_title, "video_id": parsed.video_id}
            ],
            subfolder=None,
        )
        logger.info("Queued video job %s (%s, %s)", job.job_id, job.title, job.format_label)
        return job

    @app.get("/jobs", response_model=JobsSnapshot)
    async def list_jobs() -> JobsSnapshot:
        return manager.get_snapshot()

    @app.get("/jobs/{job_id}", response_model=JobState)
    async def get_job(job_id: str) -> JobState:
        job = manager.get_job(job_id)
        if not job:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found.")
        return job

    @app.get("/events")
    async def stream_events(request: Request) -> StreamingResponse:
        loop = asyncio.get_running_loop()
        queue = manager.subscribe(loop)

        async def event_generator() -> AsyncGenerator[str, None]:
            try:
                # Immediately push full current state on connect.
                yield manager.format_sse_snapshot()
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        event_msg = await asyncio.wait_for(queue.get(), timeout=15.0)
                        yield event_msg
                    except asyncio.TimeoutError:
                        yield ": heartbeat\n\n"
            finally:
                manager.unsubscribe(queue)

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/jobs/{job_id}/cancel", response_model=JobState)
    async def cancel_job(job_id: str) -> JobState:
        job = manager.cancel_job(job_id)
        if not job:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found.")
        return job

    @app.post("/jobs/{job_id}/items/{item_id}/cancel", response_model=JobState)
    async def cancel_item(job_id: str, item_id: str) -> JobState:
        job = manager.cancel_item(job_id, item_id)
        if not job:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job or item not found.")
        return job

    @app.post("/jobs/{job_id}/retry", response_model=JobState)
    async def retry_job(job_id: str) -> JobState:
        job = manager.retry_job(job_id)
        if not job:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found.")
        return job

    @app.post("/jobs/{job_id}/items/{item_id}/retry", response_model=JobState)
    async def retry_item(job_id: str, item_id: str) -> JobState:
        job = manager.retry_item(job_id, item_id)
        if not job:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job or item not found.")
        return job

    @app.delete("/jobs/{job_id}")
    async def delete_job(job_id: str) -> dict[str, bool]:
        if not manager.delete_job(job_id):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found.")
        return {"deleted": True}

    @app.post("/jobs/clear-completed")
    async def clear_completed() -> dict[str, int]:
        return {"removed": manager.clear_completed()}

    @app.post("/open-folder")
    async def open_folder(payload: OpenFolderRequest | None = None) -> dict[str, str]:
        requested = payload.path if payload else None
        try:
            folder = resolve_safe_existing_folder(cfg.output_dir, requested)
        except ValidationError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

        try:
            _open_directory_in_os(folder)
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to open folder: {exc}",
            ) from exc
        return {"opened": str(folder)}

    return app


app = create_app()

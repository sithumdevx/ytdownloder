from __future__ import annotations

import asyncio
import datetime as dt
import json
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .config import RuntimeConfig
from .models import (
    DownloadItemState,
    FormatOption,
    JobState,
    JobStatus,
    JobsSnapshot,
)
from .runtime_checks import is_http_403_error, is_unavailable_error_message, strip_ansi
from .validators import sanitize_filename
from .ytdlp_service import (
    DownloadCancelledError,
    RuntimePrerequisiteError,
    YtdlpOperationError,
    download_single_item,
)


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


ItemRunner = Callable[..., Path]


@dataclass
class _InternalItem:
    item_id: str
    index: int
    title: str
    sanitized_name: str
    url: str
    video_id: str | None
    status: str
    created_at: str
    updated_at: str
    progress: float = 0.0
    downloaded_bytes: int = 0
    total_bytes: int | None = None
    speed_bps: float | None = None
    eta_seconds: int | None = None
    output_path: str | None = None
    error: str | None = None
    error_code: str | None = None
    attempts: int = 0
    cancel_event: threading.Event = field(default_factory=threading.Event)

    def to_model(self) -> DownloadItemState:
        return DownloadItemState(
            item_id=self.item_id,
            index=self.index,
            title=self.title,
            sanitized_name=self.sanitized_name,
            url=self.url,
            video_id=self.video_id,
            status=self.status,  # type: ignore[arg-type]
            progress=round(self.progress, 1),
            downloaded_bytes=self.downloaded_bytes,
            total_bytes=self.total_bytes,
            speed_bps=self.speed_bps,
            eta_seconds=self.eta_seconds,
            output_path=self.output_path,
            error=self.error,
            error_code=self.error_code,
            attempts=self.attempts,
            created_at=self.created_at,
            updated_at=self.updated_at,
        )


@dataclass
class _InternalJob:
    job_id: str
    title: str
    source_url: str
    is_playlist: bool
    format_spec: FormatOption
    output_dir: Path
    subfolder: str | None
    items: list[_InternalItem]
    created_at: str
    updated_at: str

    def to_model(self) -> JobState:
        total = len(self.items)
        queued = sum(1 for i in self.items if i.status == "queued")
        downloading = sum(1 for i in self.items if i.status == "downloading")
        merging = sum(1 for i in self.items if i.status == "merging")
        done = sum(1 for i in self.items if i.status == "done")
        error = sum(1 for i in self.items if i.status == "error")
        unavailable = sum(
            1 for i in self.items if i.status == "error" and i.error_code == "UNAVAILABLE"
        )
        cancelled = sum(1 for i in self.items if i.status == "cancelled")
        active = downloading + merging

        if total == 0:
            status: JobStatus = "done"
            progress = 100.0
        else:
            progress = sum(
                100.0 if i.status == "done" else i.progress for i in self.items
            ) / total
            if merging > 0 and downloading == 0:
                status = "merging"
            elif active > 0:
                status = "downloading"
            elif queued > 0:
                status = "queued"
            elif done == total:
                status = "done"
            elif cancelled == total:
                status = "cancelled"
            elif error == total:
                status = "error"
            elif done > 0 and (error > 0 or cancelled > 0):
                status = "partial"
            else:
                status = "error" if error > 0 else "cancelled"

        return JobState(
            job_id=self.job_id,
            title=self.title,
            source_url=self.source_url,
            is_playlist=self.is_playlist,
            mode=self.format_spec.mode,
            format_id=self.format_spec.id,
            format_label=self.format_spec.label,
            container=self.format_spec.container,
            output_dir=str(
                (self.output_dir / self.subfolder) if self.subfolder else self.output_dir
            ),
            status=status,
            progress=round(max(0.0, min(100.0, progress)), 1),
            total_items=total,
            queued_items=queued,
            active_items=active,
            done_items=done,
            error_items=error,
            unavailable_items=unavailable,
            cancelled_items=cancelled,
            items=[item.to_model() for item in self.items],
            created_at=self.created_at,
            updated_at=self.updated_at,
        )


class DownloadQueueManager:
    """Thread-safe download queue with dynamic worker concurrency, cancel, retry, and SSE broadcast."""

    def __init__(
        self,
        config: RuntimeConfig,
        *,
        item_runner: ItemRunner = download_single_item,
    ) -> None:
        self._config = config
        self._item_runner = item_runner
        self._lock = threading.RLock()
        self._condition = threading.Condition(self._lock)
        self._jobs: dict[str, _InternalJob] = {}
        self._job_order: list[str] = []
        self._pending: list[tuple[str, str]] = []
        self._active_workers = 0
        self._shutdown = False
        self._dispatcher_thread: threading.Thread | None = None
        self._subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[str]]] = []
        self._last_emit_ts = 0.0

    def start(self) -> None:
        with self._lock:
            if self._dispatcher_thread and self._dispatcher_thread.is_alive():
                return
            self._shutdown = False
            self._dispatcher_thread = threading.Thread(
                target=self._dispatch_loop,
                name="ytdl-queue-dispatcher",
                daemon=True,
            )
            self._dispatcher_thread.start()

    def stop(self) -> None:
        with self._condition:
            self._shutdown = True
            for job in self._jobs.values():
                for item in job.items:
                    if item.status in ("queued", "downloading", "merging"):
                        item.cancel_event.set()
            self._condition.notify_all()
        if self._dispatcher_thread and self._dispatcher_thread.is_alive():
            self._dispatcher_thread.join(timeout=3.0)

    def create_job(
        self,
        *,
        title: str,
        source_url: str,
        is_playlist: bool,
        format_spec: FormatOption,
        entries: list[dict[str, str | None]],
        subfolder: str | None = None,
    ) -> JobState:
        allowed_containers = {"mp4", "mkv", "webm", "mov", "mp3", "wav"}
        if format_spec.container not in allowed_containers:
            raise ValueError(f"Unsupported output container: {format_spec.container}")
        if format_spec.mode == "video" and format_spec.container not in {"mp4", "mkv", "webm", "mov"}:
            raise ValueError("Video downloads must use MP4, MKV, WEBM, or MOV.")
        if format_spec.mode == "audio" and format_spec.container not in {"mp3", "wav"}:
            raise ValueError("Audio downloads must use MP3 or WAV.")
        now = _utc_now_iso()
        job_id = uuid.uuid4().hex[:12]
        output_dir = self._config.ensure_output_dir()
        safe_subfolder = (
            sanitize_filename(subfolder, max_length=80, fallback="playlist")
            if subfolder
            else None
        )

        items: list[_InternalItem] = []
        for idx, entry in enumerate(entries, start=1):
            raw_title = (entry.get("title") or f"Item {idx}").strip()
            item_id = uuid.uuid4().hex[:10]
            items.append(
                _InternalItem(
                    item_id=item_id,
                    index=idx,
                    title=raw_title,
                    sanitized_name=sanitize_filename(raw_title, fallback=f"item-{idx}"),
                    url=str(entry["url"]),
                    video_id=entry.get("video_id"),
                    status="queued",
                    created_at=now,
                    updated_at=now,
                )
            )

        job = _InternalJob(
            job_id=job_id,
            title=title.strip() or "Download",
            source_url=source_url,
            is_playlist=is_playlist,
            format_spec=format_spec,
            output_dir=output_dir,
            subfolder=safe_subfolder,
            items=items,
            created_at=now,
            updated_at=now,
        )

        with self._condition:
            self._jobs[job_id] = job
            self._job_order.insert(0, job_id)
            for item in items:
                self._pending.append((job_id, item.item_id))
            self._condition.notify_all()
            model = job.to_model()

        self._broadcast_snapshot(force=True)
        return model

    def get_job(self, job_id: str) -> JobState | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.to_model() if job else None

    def get_snapshot(self) -> JobsSnapshot:
        with self._lock:
            jobs = [self._jobs[jid].to_model() for jid in self._job_order if jid in self._jobs]

        total_items = sum(j.total_items for j in jobs)
        queued_items = sum(j.queued_items for j in jobs)
        active_items = sum(j.active_items for j in jobs)
        done_items = sum(j.done_items for j in jobs)
        error_items = sum(j.error_items for j in jobs)
        cancelled_items = sum(j.cancelled_items for j in jobs)
        in_flight_jobs = [
            j for j in jobs if j.status in ("queued", "downloading", "merging")
        ]
        if in_flight_jobs:
            in_flight_total = sum(j.total_items for j in in_flight_jobs)
            overall_progress = (
                sum(j.progress * j.total_items for j in in_flight_jobs) / in_flight_total
                if in_flight_total
                else 0.0
            )
        elif total_items > 0:
            overall_progress = (done_items / total_items) * 100.0
        else:
            overall_progress = 0.0

        return JobsSnapshot(
            jobs=jobs,
            summary={
                "total_jobs": len(jobs),
                "total_items": total_items,
                "queued_items": queued_items,
                "active_items": active_items,
                "done_items": done_items,
                "error_items": error_items,
                "cancelled_items": cancelled_items,
                "overall_progress": round(overall_progress, 1),
            },
            config=self._config.snapshot(),
        )

    def cancel_item(self, job_id: str, item_id: str) -> JobState | None:
        with self._condition:
            job = self._jobs.get(job_id)
            if not job:
                return None
            item = next((i for i in job.items if i.item_id == item_id), None)
            if not item:
                return None
            now = _utc_now_iso()
            item.cancel_event.set()
            if item.status == "queued":
                item.status = "cancelled"
                item.speed_bps = None
                item.eta_seconds = None
                item.error = None
                item.updated_at = now
                job.updated_at = now
                self._pending = [
                    pair for pair in self._pending if pair != (job_id, item_id)
                ]
            model = job.to_model()
        self._broadcast_snapshot(force=True)
        return model

    def cancel_job(self, job_id: str) -> JobState | None:
        with self._condition:
            job = self._jobs.get(job_id)
            if not job:
                return None
            now = _utc_now_iso()
            for item in job.items:
                if item.status in ("queued", "downloading", "merging"):
                    item.cancel_event.set()
                    if item.status == "queued":
                        item.status = "cancelled"
                        item.speed_bps = None
                        item.eta_seconds = None
                        item.error = None
                        item.updated_at = now
            self._pending = [pair for pair in self._pending if pair[0] != job_id]
            job.updated_at = now
            model = job.to_model()
        self._broadcast_snapshot(force=True)
        return model

    def retry_item(self, job_id: str, item_id: str) -> JobState | None:
        with self._condition:
            job = self._jobs.get(job_id)
            if not job:
                return None
            item = next((i for i in job.items if i.item_id == item_id), None)
            if not item:
                return None
            if item.status not in ("error", "cancelled"):
                return job.to_model()
            self._requeue_item_locked(job, item)
            self._condition.notify_all()
            model = job.to_model()
        self._broadcast_snapshot(force=True)
        return model

    def retry_job(self, job_id: str) -> JobState | None:
        """Retry only items in 'error' state (never re-queue done or cancelled items)."""
        with self._condition:
            job = self._jobs.get(job_id)
            if not job:
                return None
            retried = False
            for item in job.items:
                if item.status == "error":
                    self._requeue_item_locked(job, item)
                    retried = True
            if retried:
                self._condition.notify_all()
            model = job.to_model()
        self._broadcast_snapshot(force=True)
        return model

    def _requeue_item_locked(self, job: _InternalJob, item: _InternalItem) -> None:
        now = _utc_now_iso()
        item.cancel_event = threading.Event()
        item.status = "queued"
        item.progress = 0.0
        item.downloaded_bytes = 0
        item.total_bytes = None
        item.speed_bps = None
        item.eta_seconds = None
        item.error = None
        item.error_code = None
        item.updated_at = now
        job.updated_at = now
        if (job.job_id, item.item_id) not in self._pending:
            self._pending.append((job.job_id, item.item_id))

    def delete_job(self, job_id: str) -> bool:
        with self._condition:
            job = self._jobs.pop(job_id, None)
            if not job:
                return False
            self._job_order = [jid for jid in self._job_order if jid != job_id]
            self._pending = [pair for pair in self._pending if pair[0] != job_id]
            for item in job.items:
                if item.status in ("queued", "downloading", "merging"):
                    item.cancel_event.set()
        self._broadcast_snapshot(force=True)
        return True

    def clear_completed(self) -> int:
        removed = 0
        with self._condition:
            for job_id in list(self._job_order):
                job = self._jobs.get(job_id)
                if not job:
                    continue
                if all(i.status in ("done", "cancelled") for i in job.items):
                    self._jobs.pop(job_id, None)
                    self._job_order.remove(job_id)
                    removed += 1
        if removed:
            self._broadcast_snapshot(force=True)
        return removed

    def notify_config_changed(self) -> None:
        with self._condition:
            self._condition.notify_all()
        self._broadcast_snapshot(force=True)

    def subscribe(self, loop: asyncio.AbstractEventLoop) -> asyncio.Queue[str]:
        queue: asyncio.Queue[str] = asyncio.Queue(maxsize=20)
        with self._lock:
            self._subscribers.append((loop, queue))
        return queue

    def unsubscribe(self, queue: asyncio.Queue[str]) -> None:
        with self._lock:
            self._subscribers = [sub for sub in self._subscribers if sub[1] is not queue]

    def format_sse_snapshot(self) -> str:
        payload = self.get_snapshot().model_dump()
        return f"event: snapshot\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n"

    def _broadcast_snapshot(self, *, force: bool = False) -> None:
        now = time.monotonic()
        with self._lock:
            if not self._subscribers:
                return
            if not force and (now - self._last_emit_ts) < 0.2:
                return
            self._last_emit_ts = now
            subscribers = list(self._subscribers)

        message = self.format_sse_snapshot()
        dead: list[asyncio.Queue[str]] = []
        for loop, queue in subscribers:
            def _push(q: asyncio.Queue[str] = queue, msg: str = message) -> None:
                try:
                    if q.full():
                        try:
                            q.get_nowait()
                        except asyncio.QueueEmpty:
                            pass
                    q.put_nowait(msg)
                except Exception:
                    pass

            try:
                loop.call_soon_threadsafe(_push)
            except RuntimeError:
                dead.append(queue)

        if dead:
            with self._lock:
                self._subscribers = [sub for sub in self._subscribers if sub[1] not in dead]

    def _dispatch_loop(self) -> None:
        while True:
            job_ref: _InternalJob | None = None
            item_ref: _InternalItem | None = None
            with self._condition:
                while not self._shutdown:
                    max_workers = self._config.max_concurrency
                    if self._pending and self._active_workers < max_workers:
                        job_id, item_id = self._pending.pop(0)
                        job = self._jobs.get(job_id)
                        if not job:
                            continue
                        item = next((i for i in job.items if i.item_id == item_id), None)
                        if not item or item.status != "queued":
                            continue
                        if item.cancel_event.is_set():
                            item.status = "cancelled"
                            item.updated_at = _utc_now_iso()
                            job.updated_at = item.updated_at
                            continue
                        item.status = "downloading"
                        item.attempts += 1
                        item.progress = 0.0
                        item.error = None
                        item.error_code = None
                        item.updated_at = _utc_now_iso()
                        job.updated_at = item.updated_at
                        self._active_workers += 1
                        job_ref = job
                        item_ref = item
                        break
                    self._condition.wait(timeout=0.5)

                if self._shutdown:
                    return

            if job_ref and item_ref:
                self._broadcast_snapshot(force=True)
                worker = threading.Thread(
                    target=self._run_item,
                    args=(job_ref, item_ref),
                    name=f"ytdl-worker-{item_ref.item_id}",
                    daemon=True,
                )
                worker.start()

    def _run_item(self, job: _InternalJob, item: _InternalItem) -> None:
        def on_progress(update: dict[str, Any]) -> None:
            status_changed = False
            with self._lock:
                if item.cancel_event.is_set():
                    return
                new_status = update.get("status")
                if new_status in ("downloading", "merging") and new_status != item.status:
                    item.status = new_status
                    status_changed = True
                if "progress" in update and update["progress"] is not None:
                    item.progress = float(update["progress"])
                if "downloaded_bytes" in update and update["downloaded_bytes"] is not None:
                    item.downloaded_bytes = int(update["downloaded_bytes"])
                if "total_bytes" in update:
                    item.total_bytes = update["total_bytes"]
                if "speed_bps" in update:
                    item.speed_bps = update["speed_bps"]
                if "eta_seconds" in update:
                    item.eta_seconds = update["eta_seconds"]
                item.updated_at = _utc_now_iso()
                job.updated_at = item.updated_at
            self._broadcast_snapshot(force=status_changed)

        try:
            final_path = self._item_runner(
                url=item.url,
                title=item.title,
                video_id=item.video_id,
                format_spec=job.format_spec,
                output_dir=job.output_dir,
                subfolder=job.subfolder,
                cancel_event=item.cancel_event,
                on_progress=on_progress,
            )
            with self._condition:
                now = _utc_now_iso()
                if item.cancel_event.is_set():
                    item.status = "cancelled"
                    item.speed_bps = None
                    item.eta_seconds = None
                else:
                    item.status = "done"
                    item.progress = 100.0
                    item.speed_bps = None
                    item.eta_seconds = 0
                    item.output_path = str(final_path)
                    item.sanitized_name = final_path.stem
                item.updated_at = now
                job.updated_at = now
                self._active_workers = max(0, self._active_workers - 1)
                self._condition.notify_all()
        except DownloadCancelledError:
            with self._condition:
                now = _utc_now_iso()
                item.status = "cancelled"
                item.speed_bps = None
                item.eta_seconds = None
                item.error = None
                item.updated_at = now
                job.updated_at = now
                self._active_workers = max(0, self._active_workers - 1)
                self._condition.notify_all()
        except (RuntimePrerequisiteError, YtdlpOperationError) as exc:
            with self._condition:
                now = _utc_now_iso()
                item.status = "error"
                item.speed_bps = None
                item.eta_seconds = None
                item.error_code = exc.code
                item.error = strip_ansi(exc.message)[:400]
                item.updated_at = now
                job.updated_at = now
                self._active_workers = max(0, self._active_workers - 1)
                self._condition.notify_all()
        except Exception as exc:
            with self._condition:
                now = _utc_now_iso()
                clean_error = strip_ansi(str(exc))[:400] or "Download failed."
                item.status = "error"
                item.speed_bps = None
                item.eta_seconds = None
                if is_http_403_error(clean_error):
                    item.error_code = "HTTP_403_FORBIDDEN"
                elif is_unavailable_error_message(clean_error):
                    item.error_code = "UNAVAILABLE"
                else:
                    item.error_code = "DOWNLOAD_FAILED"
                item.error = clean_error
                item.updated_at = now
                job.updated_at = now
                self._active_workers = max(0, self._active_workers - 1)
                self._condition.notify_all()

        self._broadcast_snapshot(force=True)

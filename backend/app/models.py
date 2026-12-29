from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

ItemStatus = Literal["queued", "downloading", "merging", "done", "error", "cancelled"]
JobStatus = Literal["queued", "downloading", "merging", "done", "error", "partial", "cancelled"]
MediaMode = Literal["video", "audio"]
ContainerFormat = Literal["mp4", "mkv", "webm", "mov", "mp3", "wav"]
VideoContainerFormat = Literal["mp4", "mkv", "webm", "mov"]
AudioContainerFormat = Literal["mp3", "wav"]


class ProbeRequest(BaseModel):
    url: str = Field(..., min_length=1, max_length=2048)
    include_playlist: bool = True


class FormatOption(BaseModel):
    id: str
    mode: MediaMode
    label: str
    container: ContainerFormat
    height: int | None = None
    fps: float | None = None
    audio_bitrate_kbps: int | None = None
    estimated_size_bytes: int | None = None
    size_is_estimated: bool = True
    requires_ffmpeg: bool = False
    format_selector: str
    codec_hint: str | None = None


class PlaylistEntryPreview(BaseModel):
    index: int
    id: str
    title: str
    url: str
    duration_seconds: float | None = None
    uploader: str | None = None


class ProbeResponse(BaseModel):
    normalized_url: str
    kind: Literal["video", "playlist", "video_in_playlist"]
    is_music: bool
    title: str
    uploader: str | None = None
    duration_seconds: float | None = None
    thumbnail_url: str | None = None
    has_playlist: bool = False
    is_mix: bool = False
    playlist_supported: bool = True
    playlist_message: str | None = None
    playlist_id: str | None = None
    playlist_title: str | None = None
    playlist_item_count: int = 0
    playlist_truncated: bool = False
    playlist_items: list[PlaylistEntryPreview] = Field(default_factory=list)
    video_options: list[FormatOption] = Field(default_factory=list)
    audio_options: list[FormatOption] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    ffmpeg_available: bool = False
    yt_dlp_version: str | None = None


class DownloadRequest(BaseModel):
    url: str = Field(..., min_length=1, max_length=2048)
    mode: MediaMode = "video"
    format_id: str = Field(..., min_length=1, max_length=64)
    download_playlist: bool = False
    max_playlist_items: int | None = Field(default=None, ge=1, le=200)
    title: str | None = Field(default=None, max_length=300)


class ConfigUpdateRequest(BaseModel):
    output_dir: str | None = None
    max_concurrency: int | None = Field(default=None, ge=1, le=6)


class OpenFolderRequest(BaseModel):
    path: str | None = None


class DownloadItemState(BaseModel):
    item_id: str
    index: int
    title: str
    sanitized_name: str
    url: str
    video_id: str | None = None
    status: ItemStatus
    progress: float = 0.0
    downloaded_bytes: int = 0
    total_bytes: int | None = None
    speed_bps: float | None = None
    eta_seconds: int | None = None
    output_path: str | None = None
    error: str | None = None
    error_code: str | None = None
    attempts: int = 0
    created_at: str
    updated_at: str


class JobState(BaseModel):
    job_id: str
    title: str
    source_url: str
    is_playlist: bool
    mode: MediaMode
    format_id: str
    format_label: str
    container: ContainerFormat
    output_dir: str
    status: JobStatus
    progress: float = 0.0
    total_items: int = 0
    queued_items: int = 0
    active_items: int = 0
    done_items: int = 0
    error_items: int = 0
    unavailable_items: int = 0
    cancelled_items: int = 0
    items: list[DownloadItemState] = Field(default_factory=list)
    created_at: str
    updated_at: str


class JobsSnapshot(BaseModel):
    jobs: list[JobState]
    summary: dict[str, int | float]
    config: dict[str, object]

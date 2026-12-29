# Local YouTube & YouTube Music Downloader

A local-only two-part workspace combining:

1. **`backend/`** — Python FastAPI server bound strictly to `127.0.0.1:8765`, using `yt-dlp` and `ffmpeg` for probing, downloading, merging, and audio conversion with configurable concurrency, cancel/retry queues, safe filename sanitization, and SSE + polling progress updates.
2. **`extension/`** — Manifest V3 browser extension for Chrome and Edge that injects a non-duplicating **Download** button on `youtube.com/watch`, `music.youtube.com/watch`, and playlist views, plus a full queue popup with per-item progress bars, retry controls, and copy/open folder actions.

---

## Security & Scope

- **Localhost only:** Server binds exclusively to `127.0.0.1:8765` (never `0.0.0.0`).
- **Restricted CORS & Origin guard:** Only `chrome-extension://` and `edge-extension://` origins are allowed; arbitrary websites sending `Origin: https://...` receive `403 Forbidden`.
- **URL allowlist:** Only `http`/`https` URLs on `youtube.com`, `music.youtube.com`, `youtu.be`, and `youtube-nocookie.com` are accepted.
- **No shell injection:** Uses the `yt_dlp.YoutubeDL` Python API directly and safe OS folder opening (`os.startfile` / `subprocess.Popen(..., shell=False)`).
- **Safe filenames & paths:** Strips illegal Windows/POSIX characters, control chars, path traversal (`..`), and reserved device names (`CON`, `NUL`, `COM1`, etc.); verifies all file/folder operations stay strictly inside the configured output directory.
- **Trusted Types & XSS safe DOM:** Extension builds UI exclusively with `document.createElement` and `textContent` (zero `innerHTML` with dynamic data).
- **No DRM or CAPTCHA bypass:** Standard `yt-dlp` public stream access only.

---

## Prerequisites

- **Python 3.10+** (verified on Python 3.14)
- **ffmpeg** (required for merging adaptive HD video/audio streams and converting audio to MP3/M4A)
- **Google Chrome** or **Microsoft Edge** (Chromium)

### Install `ffmpeg`

**Windows (PowerShell):**
```powershell
winget install Gyan.FFmpeg
```
After installing, **restart your terminal** so `PATH` refreshes, then verify:
```powershell
ffmpeg -version
```

**macOS:**
```bash
brew install ffmpeg
```

**Linux (Ubuntu/Debian):**
```bash
sudo apt update && sudo apt install ffmpeg
```

---

## Backend Setup (`backend/`)

**Windows (PowerShell):**
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
python run.py
```

**macOS / Linux:**
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt
python run.py
```

Optional environment variables:
- `YTDL_OUTPUT_DIR` — default download folder (defaults to `~/Downloads/YouTubeDownloader`)
- `YTDL_MAX_CONCURRENCY` — worker count `1`–`6` (defaults to `2`)

### Backend API Endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Server health, `yt-dlp` version/outdated check, `ffmpeg` check, config & queue summary |
| `GET` / `POST` | `/config` | Read or update `output_dir` and `max_concurrency` (1–6) |
| `POST` | `/probe` | Probe a video or playlist URL for video qualities, MP3/M4A options, estimated sizes, and playlist metadata |
| `POST` | `/download` | Queue a single video or playlist job (`download_playlist: true`) |
| `GET` | `/jobs` | Poll all jobs, overall progress, and per-item states |
| `GET` | `/jobs/{job_id}` | Poll a single job |
| `GET` | `/events` | SSE stream emitting `event: snapshot` updates + heartbeats |
| `POST` | `/jobs/{job_id}/cancel` | Cancel queued/active items in a job |
| `POST` | `/jobs/{job_id}/items/{item_id}/cancel` | Cancel a single item |
| `POST` | `/jobs/{job_id}/retry` | Retry failed/cancelled items in a job |
| `POST` | `/jobs/{job_id}/items/{item_id}/retry` | Retry a single item |
| `DELETE` | `/jobs/{job_id}` | Remove a job from the queue list |
| `POST` | `/jobs/clear-completed` | Remove all completed/cancelled jobs |
| `POST` | `/open-folder` | Open the output folder (validated to remain inside `output_dir`) |

---

## Loading the Unpacked Extension (`extension/`)

1. Start the backend first (`python backend/run.py`).
2. Open Chrome (`chrome://extensions`) or Edge (`edge://extensions`).
3. Enable **Developer mode** (toggle in the top-right on Chrome / left sidebar on Edge).
4. Click **Load unpacked**.
5. Select the **`extension/`** directory inside this workspace.
6. Pin **Local YouTube Downloader** to the toolbar for quick access to the queue popup.

### Usage
- Visit any `youtube.com/watch`, `music.youtube.com/watch`, or playlist page.
- Click the injected **Download** button to open the inline quality popover.
- When `list=` is present, toggle **Download All in Playlist** to queue the playlist (up to 200 items per job).
- Open the extension popup to view live SSE progress bars, filter jobs (`All`, `Active`, `Done`, `Failed`), cancel/retry individual items, adjust concurrency/output folder, or **Copy Path** / **Open Folder**.

---

## Running Tests

**Backend unit & integration tests:**
```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest -v
```

**Extension URL parsing & SPA/DOM non-duplication tests (Node 18+):**
```powershell
node --test extension/tests/extension.test.js
node --check extension/shared/url-utils.js
node --check extension/content.js
node --check extension/background.js
node --check extension/popup.js
```

---

## Troubleshooting

- **"ffmpeg was not found on PATH" / HD or MP3 fails:**
  Install `ffmpeg` (`winget install Gyan.FFmpeg`), restart your terminal and backend, and verify `GET http://127.0.0.1:8765/health` reports `runtime.ffmpeg.available: true`.
- **Outdated `yt-dlp` / HTTP 403 / `nsig` extraction errors:**
  Update `yt-dlp` inside your venv and restart the backend:
  ```powershell
  .\backend\.venv\Scripts\python.exe -m pip install -U yt-dlp
  ```
- **Extension popup shows "Offline":**
  Ensure `python backend/run.py` is running and listening on `127.0.0.1:8765`. Check whether another process is already using port `8765`.
- **Download button does not appear after SPA navigation:**
  Reload the tab once after loading/reloading the unpacked extension (`chrome://extensions` reload disconnects existing content scripts).
- **Large playlists:**
  Playlists are capped at 200 items per job (`MAX_PLAYLIST_ITEMS`) for responsiveness. Private/deleted entries are skipped automatically.
- **Bot check / "Sign in to confirm you're not a bot":**
  This tool does not bypass CAPTCHAs or interactive verification challenges. Try again later or with a different network/video.

---

## Dry-Run Verification Checklist

- [ ] Backend installs cleanly in `backend/.venv` and starts on `127.0.0.1:8765`.
- [ ] `GET /health` reports `yt-dlp` version and `ffmpeg` availability accurately.
- [ ] Requests with non-extension `Origin` headers (e.g., `https://evil.example.com`) return `403`.
- [ ] `POST /probe` rejects non-YouTube domains with `400`.
- [ ] `POST /open-folder` rejects paths outside the configured output directory with `400`.
- [ ] Backend `pytest` suite passes (URL/playlist parsing, filename sanitization, CORS/security, concurrency cap, cancel, retry, SSE format).
- [ ] Extension `node --test` suite passes (URL parsing, formatting, non-duplicating button across `pushState` & `yt-navigate-finish`, cleanup on non-watch routes).
- [ ] All extension JS files pass `node --check` and contain no `innerHTML` usage.
- [ ] Unpacked extension loads cleanly in Chrome/Edge without Manifest V3 errors.

# Downloder

A local Chrome/Edge extension and FastAPI backend for selecting and downloading media from YouTube, YouTube Music, TikTok, Facebook, Instagram, X (Twitter), and supported direct post/video pages. The extension runs the UI in the browser; the backend in `backend/` accepts those requests, passes them to `yt-dlp`, and uses `ffmpeg` for muxing or audio/video conversion.

The backend binds strictly to `127.0.0.1:8765`. It does not expose a public server.

## Architecture

```mermaid
flowchart LR
    SITES["YouTube / YT Music / TikTok / Facebook / Instagram / X"]
    EXT["extension/<br/>MV3 content script + popup + service worker"]
    HOST["native-host/<br/>com.ytdl.companion (stdio)"]
    TASK["Windows Task Scheduler<br/>at logon · hidden · restart on failure"]
    API["FastAPI backend<br/>127.0.0.1:8765"]
    YTDLP["yt-dlp"]
    FF["ffmpeg + ffprobe"]

    SITES <--> |in-page UI & SPA navigation| EXT
    EXT <--> |HTTP JSON + SSE at /events| API
    EXT -.-> |ping / start_backend| HOST
    HOST -.-> |detached pythonw.exe spawn| API
    TASK -.-> |silent auto-start| API
    API --> YTDLP
    YTDLP --> FF
```

- `extension/` (Manifest V3): injects a non-duplicating **Download** button and popover on YouTube/YouTube Music and supported TikTok, Facebook, Instagram, X/Twitter pages, manages the queue popup, and routes API + Native Messaging calls through `extension/background.js`.
- `backend/run.py`: starts the Uvicorn/FastAPI application on `127.0.0.1:8765`. When launched silently via `pythonw.exe` (no console), stdout/stderr are automatically redirected to `%LOCALAPPDATA%\LocalYouTubeDownloader\backend.log`.
- `backend/app/ytdlp_service.py` & `backend/app/queue_manager.py`: handle probing, HTTP 403 fallback profiles, concurrent download workers, and SSE progress updates.
- `installer/install-windows.ps1` & `installer/uninstall-windows.ps1`: automate desktop Python 3.13 detection (skipping `WindowsApps` Store aliases), `.venv` setup, `ffmpeg` discovery, per-user Scheduled Task registration, and Native Messaging host registration for Chrome & Edge.
- `native-host/`: minimal stdlib-only Chrome/Edge Native Messaging host (`com.ytdl.companion`) supporting `ping` and `start_backend` so the extension can wake the local backend from the UI if it isn't running yet.

## Key Features

- **Silent Auto-Start Local Companion** on Windows via a per-user Scheduled Task (`at logon`, hidden window, restart-on-failure, no admin required).
- **One-Click Recovery ("Start Helper")** in both the popup and the in-page popover when `127.0.0.1:8765` is offline—wakes the backend via Native Messaging if registered, polls until `ONLINE`, and displays a copyable setup command fallback.
- Download button injected on YouTube/YouTube Music and supported TikTok, Facebook, Instagram, X/Twitter post, reel, video, and watch views without duplicates across SPA navigation.
- YouTube and YouTube Music keep the button anchored in their inline action-bar flow. TikTok, Facebook, Instagram, and X use a pointer-draggable floating button; position is remembered per hostname in `chrome.storage.local`.
- Dark and Light themes are available from the popup header and Settings drawer.
- The popup keeps `yt-dlp <version>` and `ffmpeg ready` / `ffmpeg missing` pills below the header, plus a clear **Activity** block for active, queued, done, and failed items with overall progress and folder/clear actions.
- Quality and audio popover with MP4, MKV, WEBM, and MOV video containers plus MP3 and WAV audio outputs. Formats that need muxing or conversion are marked when `ffmpeg` is unavailable.
- Playlist batch queues (up to 200 entries per job) with partial-success status, per-item progress, cancel/retry controls, and **Retry Failed** scoped strictly to error items.
- Live progress through `GET /events` Server-Sent Events, with a 2-second polling fallback in the popup.
- HTTP 403 fallback profiles (`visionos`, `web_safari`, `mweb`, `android_vr`) with partial-download cleanup before retries.
- Windows-aware `ffmpeg` discovery through `PATH`, `YTDL_FFMPEG_PATH`, WinGet Links/packages, Scoop, Chocolatey, and standard install folders.

## Silent Auto-Start Setup (Windows)

## One-Command Windows Manager

The repository root includes `Downloder-Setup.cmd`. From File Explorer, double-click it or run it from CMD:

```bat
Downloder-Setup.cmd
```

The menu provides:

1. **Install / Repair** — detects Chrome, Edge, Brave, Opera, and Vivaldi, lets you select one/several/All, copies the extension folder path to the clipboard, runs the installer, and opens the selected browser extension pages.
2. **Uninstall All** — confirms, stops the backend/EXE, removes the Scheduled Task and Native Messaging registrations, removes the local helper data/logs/`.venv`, and prints the final manual extension-removal reminder.
3. **Check Status** — reports port `8765` health, `LocalYouTubeDownloaderBackend` state, and detected browsers.
4. **Open Repo / README** — opens the GitHub repository and local `README.md`.
0. **Exit** — closes the manager.

Automation examples:

```bat
Downloder-Setup.cmd install all
Downloder-Setup.cmd install chrome,edge <EXTENSION_ID>
Downloder-Setup.cmd uninstall
Downloder-Setup.cmd status
```

The CMD manager delegates installation and removal to `installer\install-windows.ps1` and `installer\uninstall-windows.ps1`; do not maintain separate browser/task state in a second script.

### Prerequisites

- Desktop **Python 3.13** (not the Microsoft Store `WindowsApps` alias):
  ```powershell
  winget install -e --id Python.Python.3.13
  ```
- **`ffmpeg`**:
  ```powershell
  winget install Gyan.FFmpeg
  ```
- **Google Chrome** or **Microsoft Edge**
- **Node.js** (only needed to run extension tests)

Close and reopen PowerShell after installing Python or `ffmpeg`.

### Step 1: Load the extension

1. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this repository's `extension/` directory.
4. Copy the extension's **ID** (32 lowercase letters shown under the extension name).
5. Open the extension's **Details** page and verify **Site access** covers YouTube, YouTube Music, TikTok, Facebook, Instagram, X, and Twitter.
6. Pin **Downloder** to the toolbar.

### Step 2: Run the Windows installer

From the repository root, run:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\install-windows.ps1 -ExtensionId <YOUR_EXTENSION_ID>
```

What the installer does:
1. Detects and verifies a real desktop Python 3.13 executable (explicitly skipping `WindowsApps` aliases).
2. Locates and checks `ffmpeg` (or accepts `-FfmpegPath "C:\path\to\ffmpeg\bin"`).
3. Creates or repairs `backend\.venv` cleanly and installs `backend\requirements.txt`.
4. Registers a per-user Scheduled Task named `LocalYouTubeDownloaderBackend`:
   - Runs at logon under your user account (no admin elevation).
   - Executes `backend\.venv\Scripts\pythonw.exe` against `backend\run.py` silently (hidden window, no console flash).
   - Restarts automatically on failure (up to 3 times, 1-minute interval) and ignores duplicate instances.
5. Generates `%LOCALAPPDATA%\LocalYouTubeDownloader\com.ytdl.companion.json` (UTF-8 without BOM) and `native-host-launcher.cmd`, and registers `HKCU` Native Messaging keys for both **Google Chrome** and **Microsoft Edge**.
6. Starts the backend immediately and checks `http://127.0.0.1:8765/health`.

Optional installer flags:

| Flag | Purpose |
| --- | --- |
| `-ExtensionId <ID>` | Authorizes your Chrome/Edge extension ID in `allowed_origins`. |
| `-FfmpegPath <PATH>` | Explicit path to `ffmpeg.exe` or its `bin\` directory to verify. |
| `-ExePath <PATH>` | Prefer a standalone `DownloderBackend.exe` instead of setting up `.venv`. |
| `-TaskName <NAME>` | Override the default Scheduled Task name (`LocalYouTubeDownloaderBackend`). |
| `-SkipPipInstall` | Skip `pip install` when only updating the task or Native Messaging registration. |
| `-SkipTask` | Skip Scheduled Task creation. |
| `-SkipNativeHost` | Skip Native Messaging host registration. |
| `-NoStart` | Register everything without starting the backend immediately. |

> **Note:** Both Chrome and Edge use the `chrome-extension://<ID>/` format in Native Messaging `allowed_origins`. If you ran the installer without `-ExtensionId`, re-run it later with `-ExtensionId <YOUR_ID> -SkipPipInstall`.

### Uninstall

To cleanly remove the Scheduled Task, stop any running backend launched from this repo, and unregister the Native Messaging host for Chrome and Edge:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\uninstall-windows.ps1
```

To also remove a standalone companion copy, pass `-RemoveExe`:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\uninstall-windows.ps1 -RemoveExe
```

Optional flags: `-RemoveVenv` (also delete `backend\.venv`) and `-RemoveLogs` (also delete `%LOCALAPPDATA%\LocalYouTubeDownloader\backend.log`).

The uninstaller also removes legacy downloader tasks and startup launchers, stops repo-bound `python.exe`, `pythonw.exe`, and `DownloderBackend.exe` processes, and removes known companion Native Messaging host keys/manifests across Chrome, Edge, Brave, Opera, and Vivaldi.

### Native Messaging host (`native-host/`)

The repository includes clean template files:
- `native-host/com.ytdl.companion.json` — manifest template with `allowed_origins` placeholder (`chrome-extension://YOUR_EXTENSION_ID_HERE/`).
- `native-host/host.cmd` — launcher invoking `backend\.venv\Scripts\python.exe -u native_host.py`.
- `native-host/native_host.py` — stdio JSON framing host supporting:
  - `{"action": "ping"}` → returns `{ ok, action, host, port, url, backend_running }`.
  - `{"action": "start_backend"}` → checks `/health`; if offline, spawns `backend/run.py` detached with no window, briefly checks `/health`, and returns `status: "already_running" | "started" | "starting"`.

When the installer runs, it writes the machine-specific manifest and launcher into `%LOCALAPPDATA%\LocalYouTubeDownloader\` so tracked files in the repo stay clean.

### Manual start (without auto-start)

If you prefer running the backend in a visible terminal:

```powershell
cd backend
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe run.py
```

If PowerShell blocks `.venv\Scripts\Activate.ps1`, either invoke `.\.venv\Scripts\python.exe` directly or run `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`.

### Standalone `DownloderBackend.exe` (recommended for releases)

Build the Windows companion from a real desktop Python 3.13 installation:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\build-companion-exe.ps1
```

The build:

- Uses `backend/run.py` and bundles FastAPI, Uvicorn, Pydantic, `yt-dlp`, and their required runtime modules.
- Creates `dist\DownloderBackend.exe`.
- Optionally bundles `ffmpeg.exe` and `ffprobe.exe` from `release\ffmpeg.exe`, `release\ffmpeg\ffmpeg.exe`, or `release\bin\ffmpeg.exe`.
- Can be reproduced with `.\installer\build-companion-exe.ps1 -Clean -Python313 C:\path\to\Python313\python.exe`.

To prepare a GitHub Release, include at least:

- `DownloderBackend.exe`
- `extension/` as an unpacked extension ZIP
- Optional `ffmpeg.exe` and `ffprobe.exe` in the release folder/archive

For a one-folder release layout:

```text
release/
  DownloderBackend.exe
  ffmpeg/
    ffmpeg.exe
    ffprobe.exe
```

Install or upgrade a Release companion without creating or managing `backend\.venv`:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\install-windows.ps1 `
  -ExePath C:\path\to\DownloderBackend.exe `
  -ExtensionId <YOUR_EXTENSION_ID>
```

The installer first prefers `DownloderBackend.exe` from `-ExePath`, `release\`, `dist\`, or `%LOCALAPPDATA%\LocalYouTubeDownloader\`. It copies the executable and optional bundled `ffmpeg.exe`/`ffprobe.exe` into that companion data folder, registers the Scheduled Task to run the EXE directly, and keeps `backend\.venv` as a source-development fallback.

## Configuration

### Environment variables

These variables are read by `backend/app/config.py`, `backend/app/ytdlp_service.py`, or `backend/app/runtime_checks.py`.

| Variable | Default / accepted values | Purpose |
| --- | --- | --- |
| `YTDL_OUTPUT_DIR` | `%USERPROFILE%\Downloads\YouTubeDownloader` | Absolute download directory. The popup can also update it through `POST /config`. |
| `YTDL_MAX_CONCURRENCY` | `2`; range `1-6` | Maximum number of queue workers. |
| `YTDL_FFMPEG_PATH` | Automatic detection | Directory or exact `ffmpeg.exe` path. |
| `YTDL_CONCURRENT_FRAGMENTS` | `2`; range `1-8` | Number of yt-dlp concurrent fragments. |
| `YTDL_PLAYER_CLIENTS` | None | Comma-separated YouTube player clients prepended as a custom fallback profile (e.g. `tv_downgraded,web`). This is ignored for TikTok, Facebook, Instagram, and X routing. |
| `YTDL_COOKIES_FILE` | None | Path to a Netscape-format cookies file (takes precedence over `YTDL_COOKIES_FROM_BROWSER`). |
| `YTDL_COOKIES_FROM_BROWSER` | None | Browser/profile in yt-dlp form (e.g. `edge` or `chrome:Default`). |
| `YTDL_USER_AGENT` | None | Replaces the `User-Agent` HTTP header sent by yt-dlp. |
| `YTDL_REMOTE_COMPONENTS` | None | Comma-separated list passed to yt-dlp (e.g. `ejs:github,ejs:npm`). |

## Troubleshooting

### Offline card / **Start Helper** button

- **"Native helper host is not registered yet"**: Run `installer\install-windows.ps1 -ExtensionId <YOUR_ID>` once in PowerShell.
- **"This extension ID is not authorized"**: Re-run `installer\install-windows.ps1 -ExtensionId <YOUR_ID> -SkipPipInstall` using the exact ID shown in `chrome://extensions` or `edge://extensions`.
- **Helper stays offline after clicking Start Helper**: Check `%LOCALAPPDATA%\LocalYouTubeDownloader\backend.log` for startup errors, and verify the Scheduled Task `LocalYouTubeDownloaderBackend` in **Task Scheduler**. You can also test `http://127.0.0.1:8765/health` directly.

### Mix / RD playlists

YouTube Mix/radio playlist IDs start with `RD` (including `RDMM` and `RDAM`). These are dynamic and cannot be batch-downloaded. The popover hides the playlist toggle and downloads the current single track instead.

### `HTTP_403_FORBIDDEN`

YouTube requests retry across fallback player profiles; non-YouTube domains use the platform extractor without YouTube-specific player overrides. The backend returns `HTTP_403_FORBIDDEN` for stream/CDN denial and separate auth/private messages when login or restricted-account access is required. Recommended checks:

1. Upgrade `yt-dlp`:
   ```powershell
   cd backend
   .\.venv\Scripts\python.exe -m pip install -U yt-dlp
   ```
2. Restart the backend (stop/start `LocalYouTubeDownloaderBackend` in Task Scheduler or restart `backend/run.py`).
3. Configure `YTDL_COOKIES_FILE` or `YTDL_COOKIES_FROM_BROWSER` if authentication or a browser session is required.
4. Wait and retry if platform/CDN access is temporarily restricted.

### Stale `PATH` after installing `ffmpeg`

Restart PowerShell and the backend after installing `ffmpeg`, then verify with `ffmpeg -version`. Alternatively set `YTDL_FFMPEG_PATH` to `C:\path\to\ffmpeg\bin` or `ffmpeg.exe`.

### Windows Defender or Microsoft Store Python alias

- If `py -3.13` opens the Microsoft Store or resolves under `WindowsApps`, install real desktop Python 3.13 via `winget install -e --id Python.Python.3.13`, reopen PowerShell, and check `py -0p`.
- `installer\install-windows.ps1` automatically skips `WindowsApps` aliases when searching for Python.
- If Windows Security quarantines or blocks `.venv\Scripts\python.exe`, verify the file belongs to this local repo, restore it only if permitted by your policy, and recreate `.venv`. Do not disable Windows Security for this project.

## Running Tests

Backend tests (including `test_native_host.py`):

```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest -v
```

Extension tests and syntax checks (from repo root):

```powershell
node --test extension/tests/extension.test.js
node --check extension/shared/url-utils.js
node --check extension/content.js
node --check extension/background.js
node --check extension/popup.js
```

## Personal Use and Terms

This project is intended for personal use and for material you are authorized to download. Respect YouTube, YouTube Music, TikTok, Facebook, Instagram, X/Twitter terms, applicable copyright rules, creator/channel restrictions, private/restricted content, and local laws. The software does not bypass DRM, CAPTCHA, or authentication challenges.

# Local YouTube & YouTube Music Downloader

A local Chrome/Edge extension and FastAPI backend for selecting and downloading YouTube or YouTube Music media. The extension runs the user interface in the browser; the backend in `backend/` accepts those requests, passes them to `yt-dlp`, and uses `ffmpeg` for formats that require merging or audio conversion.

The backend binds only to `127.0.0.1:8765`. It does not expose a public server.

## Architecture

```mermaid
flowchart LR
    YT["YouTube / YouTube Music page"]
    EXT["extension/<br/>Manifest V3 content script + popup"]
    API["FastAPI backend<br/>127.0.0.1:8765"]
    YTDLP["yt-dlp"]
    FF["ffmpeg + ffprobe"]

    YT <--> |in-page UI and SPA navigation| EXT
    EXT <--> |HTTP JSON + SSE at /events| API
    API --> YTDLP
    YTDLP --> FF
```

- `extension/manifest.json` is Manifest V3. It injects `shared/url-utils.js` and `content.js` into YouTube and YouTube Music pages and supplies a toolbar popup.
- `extension/background.js` owns requests to the backend and forwards probe, download, queue, retry, cancel, and health operations.
- `backend/run.py` starts the Uvicorn/FastAPI application on `127.0.0.1:8765`.
- `backend/app/ytdlp_service.py` performs probing and downloads. `backend/app/queue_manager.py` manages concurrent workers and queue state.

## Key Features

- Download button injected on YouTube and YouTube Music watch pages and playlist views.
- SPA navigation support for `pushState`, `yt-navigate-finish`, and YouTube Music track changes, without duplicate injected buttons.
- Quality and audio popover with video resolutions and MP3/M4A options. Formats that need merging or conversion are marked when `ffmpeg` is unavailable.
- Playlist batch queues, up to 200 entries per job. A failed item does not stop the rest of the playlist.
- Queue jobs in the popup with partial-success status, per-item progress, cancel/retry controls, and **Retry Failed** for error items only.
- Live progress through `GET /events` Server-Sent Events, with a 2-second polling fallback in the popup.
- HTTP 403 fallback profiles: `visionos`, `web_safari`, `mweb`, and `android_vr` are tried after the default yt-dlp profile. Partial downloads are cleaned before a fallback retry.
- Windows-aware `ffmpeg` discovery through `PATH`, the explicit `YTDL_FFMPEG_PATH`, WinGet Links/packages, Scoop, Chocolatey, and common install folders.
- Windows Security and Python Store-alias guidance below for environments that block `.venv` executables or place `python.exe` under `WindowsApps`.

## Quick Start

### Windows prerequisites

- Python 3.13
- `ffmpeg`
- Google Chrome or Microsoft Edge
- Node.js only if running the extension tests

Install `ffmpeg` with WinGet:

```powershell
winget install Gyan.FFmpeg
```

Close and reopen PowerShell after installation. Verify it and Python:

```powershell
ffmpeg -version
py -3.13 --version
```

If `YTDL_FFMPEG_PATH` is needed instead of changing `PATH`, set it to either the `ffmpeg.exe` file or the directory containing `ffmpeg.exe` and `ffprobe.exe`:

```powershell
$env:YTDL_FFMPEG_PATH = "C:\path\to\ffmpeg\bin"
```

### Create and run the backend

Run these commands from the repository root:

```powershell
cd backend
py -3.13 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
python run.py
```

Keep this terminal running. The backend should report:

- Host: `127.0.0.1`
- Port: `8765`
- Output directory: `%USERPROFILE%\Downloads\YouTubeDownloader` by default
- A current `yt-dlp` version and an available `ffmpeg`

If PowerShell blocks virtual-environment activation, allow the activation script only for the current process:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\.venv\Scripts\Activate.ps1
```

You can start the backend without activation by using the virtual environment executable directly:

```powershell
cd backend
.\.venv\Scripts\python.exe run.py
```

### Load the extension

1. Start `backend/run.py`.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select this repository's `extension/` directory.
6. Open the extension's **Details** page and enable **Site access** for YouTube and YouTube Music (for example, **On all sites** or the matching specific-site option).
7. Pin **Local YouTube Downloader** to the browser toolbar.

If Chrome or Edge was open before the extension was loaded or changed, reload the unpacked extension and reload the YouTube tab.

### Use the downloader

Open a YouTube/YouTube Music watch page or playlist, click the injected **Download** button, choose a quality or audio format, and optionally enable **Download All in Playlist**. Open the extension popup to track or control the queue.

## Configuration

### Environment variables

Set variables in PowerShell before starting `backend/run.py`. These variables are read by `backend/app/ytdlp_service.py`, `backend/app/config.py`, or `backend/app/runtime_checks.py`.

| Variable | Default / accepted values | Purpose |
| --- | --- | --- |
| `YTDL_OUTPUT_DIR` | `%USERPROFILE%\Downloads\YouTubeDownloader` | Absolute download directory. The popup can also update it through `POST /config`. |
| `YTDL_MAX_CONCURRENCY` | `2`; range `1-6` | Maximum number of queue workers. |
| `YTDL_FFMPEG_PATH` | Automatic detection | Directory or exact `ffmpeg.exe` path. |
| `YTDL_CONCURRENT_FRAGMENTS` | `2`; range `1-8` | Number of yt-dlp concurrent fragments. |
| `YTDL_PLAYER_CLIENTS` | None | Comma-separated player clients prepended as a custom fallback profile, for example `tv_downgraded,web`. |
| `YTDL_COOKIES_FILE` | None | Path to a Netscape-format cookies file. yt-dlp uses it only when the file exists. |
| `YTDL_COOKIES_FROM_BROWSER` | None | Browser/profile in yt-dlp form, for example `edge` or `chrome:Default`. |
| `YTDL_USER_AGENT` | None | Replaces the `User-Agent` HTTP header sent by yt-dlp. |
| `YTDL_REMOTE_COMPONENTS` | None | Comma-separated list passed to yt-dlp, for example `ejs:github,ejs:npm`. |

Example PowerShell session:

```powershell
$env:YTDL_FFMPEG_PATH = "C:\ffmpeg\bin"
$env:YTDL_CONCURRENT_FRAGMENTS = "4"
$env:YTDL_PLAYER_CLIENTS = "tv_downgraded,web"
$env:YTDL_COOKIES_FROM_BROWSER = "edge"
$env:YTDL_USER_AGENT = "Mozilla/5.0"
$env:YTDL_REMOTE_COMPONENTS = "ejs:github"
python run.py
```

`YTDL_COOKIES_FILE` takes precedence if both cookie settings are present.

## Troubleshooting

### Mix / RD playlists

YouTube Mix/radio playlist IDs start with `RD`, including `RDMM` and `RDAM` IDs. The validator marks these as unsupported for full batch download because they are dynamic. The popover clears the playlist toggle and downloads the current single track instead.

### `HTTP_403_FORBIDDEN`

The backend retries probes and downloads across fallback player profiles and returns `HTTP_403_FORBIDDEN` if the stream remains rejected. Recommended checks:

1. Upgrade yt-dlp in the backend environment:

   ```powershell
   cd backend
   .\.venv\Scripts\python.exe -m pip install -U yt-dlp
   ```

2. Restart `backend/run.py`.
3. Configure a cookies file or browser cookies if your account/session is required.
4. Wait and retry if YouTube/CDN access is temporarily restricted.

The backend does not bypass DRM or CAPTCHA challenges.

### Stale `PATH` after installing `ffmpeg`

The backend re-checks `ffmpeg` on requests and searches common WinGet, Scoop, Chocolatey, and standard install locations. It does not help if the process inherited an old terminal environment. Restart PowerShell, restart the backend, and run `ffmpeg -version`. As a direct override:

```powershell
$env:YTDL_FFMPEG_PATH = "C:\path\to\ffmpeg.exe"
```

### Windows Defender or Microsoft Store Python alias

- If `py -3.13` opens a Store prompt or resolves to a `WindowsApps` alias, install or repair the normal Python 3.13 launcher/interpreter, for example with `winget install -e --id Python.Python.3.13`, then reopen PowerShell.
- Use `py -0p` or `where.exe python` to confirm that `py` and `python` resolve to a real installed interpreter rather than a Store alias.
- If Windows Security quarantines or blocks `.venv\Scripts\python.exe`, confirm the file is from the local virtual environment, restore it only if your organization permits it, and recreate the environment:

  ```powershell
  cd backend
  Remove-Item -Recurse -Force .venv
  py -3.13 -m venv .venv
  ```

- Defender-controlled-folder or antivirus policy may block `.venv` file creation or DLL loading. Ask your administrator before adding the repository or `.venv` to exclusions. Do not disable Windows Security for this project.

### Run tests

Backend tests use the backend virtual environment:

```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest -v
```

Extension tests use Node.js from the repository root:

```powershell
node --test extension/tests/extension.test.js
```

You can also syntax-check the extension JavaScript:

```powershell
node --check extension/shared/url-utils.js
node --check extension/content.js
node --check extension/background.js
node --check extension/popup.js
```

## Personal Use and Terms

This project is intended for personal use and for material you are authorized to download. Respect YouTube and YouTube Music terms, applicable copyright rules, channel restrictions, member-only/private content, and local laws. The software does not bypass DRM, CAPTCHA, or authentication challenges.

[CmdletBinding()]
param(
    [string]$TaskName = "LocalYouTubeDownloaderBackend",
    [switch]$RemoveVenv,
    [switch]$RemoveLogs
)

$ErrorActionPreference = "Stop"

$NativeHostName = "com.ytdl.companion"
$InstallerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $InstallerDir
$BackendDir = Join-Path $RepoRoot "backend"
$RunPy = Join-Path $BackendDir "run.py"
$VenvDir = Join-Path $BackendDir ".venv"

$CompanionDataDir = Join-Path $env:LOCALAPPDATA "LocalYouTubeDownloader"
$InstalledManifestPath = Join-Path $CompanionDataDir "$NativeHostName.json"
$InstalledLauncherPath = Join-Path $CompanionDataDir "native-host-launcher.cmd"
$LogFilePath = Join-Path $CompanionDataDir "backend.log"

$ChromeRegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$NativeHostName"
$EdgeRegKey = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$NativeHostName"

function Write-Step([string]$Message) {
    Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

Write-Host "Local YouTube Downloader - Windows Companion Uninstaller" -ForegroundColor White

# Step 1: Stop and remove Scheduled Task
Write-Step "Removing Scheduled Task '$TaskName'"
$ExistingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($ExistingTask) {
    try {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    } catch {
        # task may already be stopped
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Ok "Removed Scheduled Task '$TaskName'."
} else {
    Write-Warn "Scheduled Task '$TaskName' was not registered."
}

# Step 2: Stop any running backend/run.py processes launched from this repo
Write-Step "Stopping running backend processes"
$RunPyEscaped = [regex]::Escape($RunPy)
$StoppedCount = 0
try {
    $Processes = Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction SilentlyContinue
    foreach ($Proc in $Processes) {
        if ($Proc.CommandLine -and ($Proc.CommandLine -match $RunPyEscaped)) {
            try {
                Stop-Process -Id $Proc.ProcessId -Force -ErrorAction Stop
                $StoppedCount++
            } catch {
                Write-Warn "Could not stop PID $($Proc.ProcessId): $($_.Exception.Message)"
            }
        }
    }
} catch {
    Write-Warn "Could not enumerate running Python processes: $($_.Exception.Message)"
}
if ($StoppedCount -gt 0) {
    Write-Ok "Stopped $StoppedCount backend process(es)."
} else {
    Write-Ok "No lingering backend processes found."
}

# Step 3: Remove Native Messaging host registry keys and launcher files
Write-Step "Removing Native Messaging host registration ($NativeHostName)"
foreach ($RegPath in @($ChromeRegKey, $EdgeRegKey)) {
    if (Test-Path -LiteralPath $RegPath) {
        Remove-Item -LiteralPath $RegPath -Recurse -Force
        Write-Ok "Removed registry key: $RegPath"
    }
}

foreach ($FilePath in @($InstalledManifestPath, $InstalledLauncherPath)) {
    if (Test-Path -LiteralPath $FilePath) {
        Remove-Item -LiteralPath $FilePath -Force
        Write-Ok "Removed file: $FilePath"
    }
}

if ($RemoveLogs -and (Test-Path -LiteralPath $LogFilePath)) {
    Remove-Item -LiteralPath $LogFilePath -Force
    Write-Ok "Removed log file: $LogFilePath"
}

if (Test-Path -LiteralPath $CompanionDataDir) {
    $Remaining = Get-ChildItem -LiteralPath $CompanionDataDir -Force -ErrorAction SilentlyContinue
    if (-not $Remaining) {
        Remove-Item -LiteralPath $CompanionDataDir -Force
        Write-Ok "Removed empty directory: $CompanionDataDir"
    }
}

# Step 4: Optionally remove backend/.venv
if ($RemoveVenv) {
    Write-Step "Removing virtual environment ($VenvDir)"
    if (Test-Path -LiteralPath $VenvDir) {
        Remove-Item -LiteralPath $VenvDir -Recurse -Force
        Write-Ok "Removed $VenvDir"
    } else {
        Write-Warn "No virtual environment found at $VenvDir"
    }
}

Write-Host "`nUninstall complete." -ForegroundColor Green
if (-not $RemoveVenv -and (Test-Path -LiteralPath $VenvDir)) {
    Write-Host "  Note: backend\.venv was kept. Re-run with -RemoveVenv to delete it." -ForegroundColor DarkGray
}
if (-not $RemoveLogs -and (Test-Path -LiteralPath $LogFilePath)) {
    Write-Host "  Note: Logs were kept at $LogFilePath. Re-run with -RemoveLogs to delete them." -ForegroundColor DarkGray
}

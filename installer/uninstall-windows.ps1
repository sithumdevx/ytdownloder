[CmdletBinding()]
param(
    [string]$TaskName = "LocalYouTubeDownloaderBackend",
    [switch]$RemoveVenv,
    [switch]$RemoveLogs,
    [switch]$RemoveExe,
    [string[]]$Browsers = @()
)

$ErrorActionPreference = "Stop"

$NativeHostName = "com.ytdl.companion"
$InstallerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $InstallerDir
$BackendDir = Join-Path $RepoRoot "backend"
$RunPy = Join-Path $BackendDir "run.py"
$VenvDir = Join-Path $BackendDir ".venv"
$NativeHostDir = Join-Path $RepoRoot "native-host"

$CompanionDataDir = Join-Path $env:LOCALAPPDATA "LocalYouTubeDownloader"
$CompanionExe = Join-Path $CompanionDataDir "DownloderBackend.exe"
$InstalledManifestPath = Join-Path $CompanionDataDir "$NativeHostName.json"
$InstalledLauncherPath = Join-Path $CompanionDataDir "native-host-launcher.cmd"
$LogFilePath = Join-Path $CompanionDataDir "backend.log"

$ChromeRegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$NativeHostName"
$EdgeRegKey = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$NativeHostName"
$BraveRegKey = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$NativeHostName"
$OperaRegKey = "HKCU:\Software\Opera Software\Opera Stable\NativeMessagingHosts\$NativeHostName"
$VivaldiRegKey = "HKCU:\Software\Vivaldi\NativeMessagingHosts\$NativeHostName"
$LegacyHostNames = @(
    "com.ytdl.companion",
    "com.downloder.companion",
    "com.downloderbackend.companion",
    "com.localyoutubedownloader.companion",
    "com.ytdownloader.companion",
    "com.youtube.downloader"
)

function Write-Step([string]$Message) {
    Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

Write-Host "Downloder - Windows Companion Uninstaller" -ForegroundColor White

# Step 1: Stop and remove current and legacy downloader Scheduled Tasks
Write-Step "Removing current and legacy Scheduled Tasks"
$LegacyTaskNames = @(
    $TaskName,
    "LocalYouTubeDownloaderBackend",
    "DownloderBackend",
    "DownloderBackendTask",
    "Downloder",
    "YouTubeDownloaderBackend",
    "LocalYouTubeDownloader"
)
$RemovedTaskCount = 0
$KnownTasks = Get-ScheduledTask -ErrorAction SilentlyContinue
foreach ($Task in $KnownTasks) {
    $IsKnownName = $LegacyTaskNames -contains $Task.TaskName
    $IsDownloaderName = $Task.TaskName -match "(?i)(downloder|youtube.*downloader|local.*youtube.*downloader)"
    if ($IsKnownName -or $IsDownloaderName) {
        try {
            Stop-ScheduledTask -TaskName $Task.TaskName -ErrorAction SilentlyContinue
        } catch {
            # task may already be stopped
        }
        try {
            Unregister-ScheduledTask -TaskName $Task.TaskName -Confirm:$false -ErrorAction Stop
            $RemovedTaskCount++
            Write-Ok "Removed Scheduled Task '$($Task.TaskName)'."
        } catch {
            Write-Warn "Could not remove Scheduled Task '$($Task.TaskName)': $($_.Exception.Message)"
        }
    }
}
if ($RemovedTaskCount -eq 0) {
    Write-Warn "No downloader Scheduled Task was registered."
}

# Step 2: Stop any running backend/run.py processes launched from this repo
Write-Step "Stopping running backend processes"
$RunPyEscaped = [regex]::Escape($RunPy)
$StoppedCount = 0
try {
    $Processes = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
    foreach ($Proc in $Processes) {
        $IsPythonBackend = $Proc.CommandLine -and ($Proc.CommandLine -match $RunPyEscaped)
        $IsRepoPython = $Proc.CommandLine -and (
            $Proc.CommandLine -match [regex]::Escape($RepoRoot) -or
            $Proc.CommandLine -match "127\.0\.0\.1:8765"
        )
        $IsExeBackend = $Proc.Name -eq "DownloderBackend.exe"
        $IsV1V2Name = $Proc.Name -match "(?i)(downloder|ytdownloader|youtube.*downloader)"
        if (($Proc.Name -match "(python\.exe|pythonw\.exe)") -and ($IsPythonBackend -or $IsRepoPython)) {
            try {
                Stop-Process -Id $Proc.ProcessId -Force -ErrorAction Stop
                $StoppedCount++
            } catch {
                Write-Warn "Could not stop PID $($Proc.ProcessId): $($_.Exception.Message)"
            }
        } elseif ($IsExeBackend -or $IsV1V2Name) {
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

Write-Step "Removing legacy Startup shortcuts and launchers"
$StartupDirs = @()
if ($env:APPDATA) {
    $StartupDirs += Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
}
if ($env:ALLUSERSPROFILE) {
    $StartupDirs += Join-Path $env:ALLUSERSPROFILE "Microsoft\Windows\Start Menu\Programs\Startup"
}
$LegacyStartupPattern = "(?i)(downloder|ytdownloader|youtube.*downloader)"
$RemovedStartupCount = 0
foreach ($StartupDir in $StartupDirs | Select-Object -Unique) {
    if (Test-Path -LiteralPath $StartupDir -PathType Container) {
        foreach ($File in Get-ChildItem -LiteralPath $StartupDir -File -Force -ErrorAction SilentlyContinue) {
            if ($File.Name -match $LegacyStartupPattern -and $File.Name -match "(?i)(\.lnk|\.cmd|\.bat|\.vbs)$") {
                try {
                    Remove-Item -LiteralPath $File.FullName -Force -ErrorAction Stop
                    $RemovedStartupCount++
                    Write-Ok "Removed Startup launcher '$($File.FullName)'."
                } catch {
                    Write-Warn "Could not remove Startup launcher '$($File.FullName)': $($_.Exception.Message)"
                }
            }
        }
    }
}
$LegacyRepoLaunchers = @(
    (Join-Path $RepoRoot "start-downloder.vbs"),
    (Join-Path $RepoRoot "start-downloader.vbs"),
    (Join-Path $RepoRoot "DownloderBackend.vbs"),
    (Join-Path $RepoRoot "start-backend.vbs"),
    (Join-Path $NativeHostDir "start-downloder.vbs"),
    (Join-Path $NativeHostDir "start-downloader.vbs")
)
foreach ($Launcher in $LegacyRepoLaunchers) {
    if (Test-Path -LiteralPath $Launcher -PathType Leaf) {
        try {
            Remove-Item -LiteralPath $Launcher -Force -ErrorAction Stop
            $RemovedStartupCount++
            Write-Ok "Removed legacy launcher '$Launcher'."
        } catch {
            Write-Warn "Could not remove legacy launcher '$Launcher': $($_.Exception.Message)"
        }
    }
}

# Step 3: Remove Native Messaging host registry keys and launcher files
Write-Step "Removing Native Messaging host registration ($NativeHostName)"
if ($Browsers.Count -eq 0) {
    $Browsers = @("Chrome", "Edge", "Brave", "Opera", "Vivaldi")
}
$BrowserRegKeys = @()
foreach ($Browser in $Browsers) {
    switch ($Browser.Trim()) {
        "Chrome" {
            foreach ($HostName in $LegacyHostNames) {
                $BrowserRegKeys += "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
            }
        }
        "Edge" {
            foreach ($HostName in $LegacyHostNames) {
                $BrowserRegKeys += "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
            }
        }
        "Brave" {
            foreach ($HostName in $LegacyHostNames) {
                $BrowserRegKeys += "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName"
            }
        }
        "Opera" {
            foreach ($HostName in $LegacyHostNames) {
                $BrowserRegKeys += "HKCU:\Software\Opera Software\Opera Stable\NativeMessagingHosts\$HostName"
                $BrowserRegKeys += "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
            }
        }
        "Vivaldi" {
            foreach ($HostName in $LegacyHostNames) {
                $BrowserRegKeys += "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HostName"
            }
        }
    }
}
$BrowserRegKeys = $BrowserRegKeys | Select-Object -Unique

foreach ($RegPath in $BrowserRegKeys) {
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

    foreach ($HostName in $LegacyHostNames) {
        foreach ($LegacyFile in @(
            (Join-Path $CompanionDataDir "$HostName.json"),
            (Join-Path $CompanionDataDir "$HostName.cmd"),
            (Join-Path $CompanionDataDir "$HostName-launcher.cmd")
        )) {
            if (Test-Path -LiteralPath $LegacyFile -PathType Leaf) {
                try {
                    Remove-Item -LiteralPath $LegacyFile -Force -ErrorAction Stop
                    Write-Ok "Removed legacy host file '$LegacyFile'."
                } catch {
                    Write-Warn "Could not remove legacy host file '$LegacyFile': $($_.Exception.Message)"
                }
            }
        }
    }
}

if ($RemoveLogs -and (Test-Path -LiteralPath $LogFilePath)) {
    try {
        Remove-Item -LiteralPath $LogFilePath -Force -ErrorAction Stop
        Write-Ok "Removed log file: $LogFilePath"
    } catch {
        Write-Warn "Log file is locked or could not be removed; skipping: $LogFilePath"
    }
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
        try {
            Remove-Item -LiteralPath $VenvDir -Recurse -Force -ErrorAction Stop
            Write-Ok "Removed $VenvDir"
        } catch {
            Write-Warn "Virtual environment is locked or could not be removed; skipping: $VenvDir"
        }
    } else {
        Write-Warn "No virtual environment found at $VenvDir"
    }
}

if ($RemoveExe) {
    Write-Step "Removing standalone companion executable"
    $ExeCandidates = @(
        $CompanionExe,
        (Join-Path $RepoRoot "release\DownloderBackend.exe"),
        (Join-Path $RepoRoot "dist\DownloderBackend.exe")
    )
    foreach ($ExePath in $ExeCandidates) {
        if ($ExePath -and (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
            try {
                Remove-Item -LiteralPath $ExePath -Force -ErrorAction Stop
                Write-Ok "Removed $ExePath"
            } catch {
                Write-Warn "Executable is running or locked; could not remove: $ExePath"
            }
        }
    }
}

Write-Host "`nUninstall complete." -ForegroundColor Green
if (-not $RemoveVenv -and (Test-Path -LiteralPath $VenvDir)) {
    Write-Host "  Note: backend\.venv was kept. Re-run with -RemoveVenv to delete it." -ForegroundColor DarkGray
}
if (-not $RemoveLogs -and (Test-Path -LiteralPath $LogFilePath)) {
    Write-Host "  Note: Logs were kept at $LogFilePath. Re-run with -RemoveLogs to delete them." -ForegroundColor DarkGray
}

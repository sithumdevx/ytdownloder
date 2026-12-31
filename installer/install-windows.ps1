[CmdletBinding()]
param(
    [string]$ExtensionId = "",
    [string]$TaskName = "LocalYouTubeDownloaderBackend",
    [string]$FfmpegPath = "",
    [string]$ExePath = "",
    [string[]]$Browsers = @(),
    [switch]$SkipPipInstall,
    [switch]$SkipTask,
    [switch]$SkipNativeHost,
    [switch]$NoStart
)

$ErrorActionPreference = "Stop"

$NativeHostName = "com.ytdl.companion"
$BackendUrl = "http://127.0.0.1:8765"
$HealthUrl = "$BackendUrl/health"

$InstallerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $InstallerDir
$BackendDir = Join-Path $RepoRoot "backend"
$RunPy = Join-Path $BackendDir "run.py"
$RequirementsTxt = Join-Path $BackendDir "requirements.txt"
$VenvDir = Join-Path $BackendDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$VenvPythonw = Join-Path $VenvDir "Scripts\pythonw.exe"
$NativeHostDir = Join-Path $RepoRoot "native-host"
$NativeHostPy = Join-Path $NativeHostDir "native_host.py"
 $CompanionExeCandidates = @()

$CompanionDataDir = Join-Path $env:LOCALAPPDATA "LocalYouTubeDownloader"
$InstalledManifestPath = Join-Path $CompanionDataDir "$NativeHostName.json"
$InstalledLauncherPath = Join-Path $CompanionDataDir "native-host-launcher.cmd"
$LogFilePath = Join-Path $CompanionDataDir "backend.log"

$ChromeRegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$NativeHostName"
$EdgeRegKey = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$NativeHostName"
$BraveRegKey = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$NativeHostName"
$OperaRegKey = "HKCU:\Software\Opera Software\Opera Stable\NativeMessagingHosts\$NativeHostName"
$VivaldiRegKey = "HKCU:\Software\Vivaldi\NativeMessagingHosts\$NativeHostName"

function Write-Step([string]$Message) {
    Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

function Test-IsWindowsAppsAlias([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $true }
    return ($Path -match "\\WindowsApps\\")
}

function Test-Python313Executable([string]$Candidate) {
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $null }
    if (Test-IsWindowsAppsAlias $Candidate) { return $null }
    if (-not (Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $null }

    try {
        $probe = & $Candidate -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}|{sys.executable}')" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $probe) { return $null }
        $parts = ($probe | Select-Object -First 1).ToString().Trim().Split("|", 2)
        if ($parts.Length -eq 2 -and $parts[0] -eq "3.13") {
            $resolvedExe = $parts[1].Trim()
            if (-not (Test-IsWindowsAppsAlias $resolvedExe) -and (Test-Path -LiteralPath $resolvedExe -PathType Leaf)) {
                return $resolvedExe
            }
        }
    } catch {
        return $null
    }
    return $null
}

function Find-DesktopPython313 {
    $candidates = New-Object System.Collections.Generic.List[string]

    # 1. Try py.exe launcher (skipping WindowsApps aliases)
    $pyCommands = Get-Command py -All -ErrorAction SilentlyContinue
    foreach ($cmd in $pyCommands) {
        $pyPath = $cmd.Source
        if (-not (Test-IsWindowsAppsAlias $pyPath) -and (Test-Path -LiteralPath $pyPath -PathType Leaf)) {
            try {
                $fromPy = & $pyPath -3.13 -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $fromPy) {
                    $resolved = ($fromPy | Select-Object -First 1).ToString().Trim()
                    if ($resolved) { $candidates.Add($resolved) }
                }
            } catch {
                # continue checking other candidates
            }
        }
    }

    # 2. Check standard desktop Python 3.13 install locations
    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\Python\Python313\python.exe"))
    }
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles "Python313\python.exe"))
    }
    $candidates.Add("C:\Python313\python.exe")

    # 3. Check any python.exe on PATH that is NOT a WindowsApps Store alias
    $pythonCommands = Get-Command python -All -ErrorAction SilentlyContinue
    foreach ($cmd in $pythonCommands) {
        if ($cmd.Source -and -not (Test-IsWindowsAppsAlias $cmd.Source)) {
            $candidates.Add($cmd.Source)
        }
    }

    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($cand in $candidates) {
        if ([string]::IsNullOrWhiteSpace($cand)) { continue }
        if (-not $seen.Add($cand)) { continue }
        $verified = Test-Python313Executable $cand
        if ($verified) {
            return $verified
        }
    }
    return $null
}

function Find-FfmpegExecutable([string]$ExplicitPath) {
    $candidates = New-Object System.Collections.Generic.List[string]

    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        if (Test-Path -LiteralPath $ExplicitPath -PathType Container) {
            $candidates.Add((Join-Path $ExplicitPath "ffmpeg.exe"))
        } else {
            $candidates.Add($ExplicitPath)
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($env:YTDL_FFMPEG_PATH)) {
        if (Test-Path -LiteralPath $env:YTDL_FFMPEG_PATH -PathType Container) {
            $candidates.Add((Join-Path $env:YTDL_FFMPEG_PATH "ffmpeg.exe"))
        } else {
            $candidates.Add($env:YTDL_FFMPEG_PATH)
        }
    }

    $cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        $candidates.Add($cmd.Source)
    }

    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\ffmpeg.exe"))
        $wingetPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
        if (Test-Path -LiteralPath $wingetPkgs -PathType Container) {
            $pkgDirs = Get-ChildItem -LiteralPath $wingetPkgs -Directory -Filter "*FFmpeg*" -ErrorAction SilentlyContinue
            foreach ($pkg in $pkgDirs) {
                $hits = Get-ChildItem -LiteralPath $pkg.FullName -Recurse -Filter "ffmpeg.exe" -File -ErrorAction SilentlyContinue
                foreach ($hit in $hits) {
                    $candidates.Add($hit.FullName)
                }
            }
        }
    }

    if ($env:USERPROFILE) {
        $candidates.Add((Join-Path $env:USERPROFILE "scoop\shims\ffmpeg.exe"))
        $candidates.Add((Join-Path $env:USERPROFILE "scoop\apps\ffmpeg\current\bin\ffmpeg.exe"))
    }

    $candidates.Add("C:\ProgramData\chocolatey\bin\ffmpeg.exe")
    $candidates.Add("C:\ffmpeg\bin\ffmpeg.exe")
    $candidates.Add("C:\Program Files\ffmpeg\bin\ffmpeg.exe")

    foreach ($cand in $candidates) {
        if ([string]::IsNullOrWhiteSpace($cand)) { continue }
        if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
        try {
            $verLine = & $cand -version 2>$null | Select-Object -First 1
            if ($LASTEXITCODE -eq 0 -and $verLine) {
                return [PSCustomObject]@{
                    Path = (Resolve-Path -LiteralPath $cand).Path
                    Version = $verLine.ToString().Trim()
                }
            }
        } catch {
            continue
        }
    }
    return $null
}

function Test-BackendHealth {
    try {
        $resp = Invoke-WebRequest -Uri $HealthUrl -Method GET -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
        return ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500)
    } catch {
        return $false
    }
}

Write-Host "Local YouTube Downloader - Windows Companion Installer" -ForegroundColor White
Write-Host "Repo root: $RepoRoot"

if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
    $ExtensionId = $ExtensionId.Trim()
    if ($ExtensionId -notmatch "^[a-zA-Z0-9-]{8,64}$") {
        throw "Invalid ExtensionId '$ExtensionId'. Copy the extension ID from chrome://extensions or edge://extensions."
    }
}

# Prefer a standalone companion executable. Python/.venv is only a source-development fallback.
$CompanionExeCandidates = @()
if (-not [string]::IsNullOrWhiteSpace($ExePath)) {
    $CompanionExeCandidates += $ExePath
}
$CompanionExeCandidates += @(
    (Join-Path $RepoRoot "release\DownloderBackend.exe"),
    (Join-Path $RepoRoot "dist\DownloderBackend.exe"),
    (Join-Path $CompanionDataDir "DownloderBackend.exe")
)

$CompanionExe = $null
foreach ($candidate in $CompanionExeCandidates) {
    if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        $CompanionExe = (Resolve-Path -LiteralPath $candidate).Path
        break
    }
}

$DesktopPython = $null
if ($CompanionExe) {
    Write-Step "Using standalone companion executable"
    Write-Ok "Found DownloderBackend.exe: $CompanionExe"
} else {
    # Step 1: Detect real desktop Python 3.13 (skipping WindowsApps aliases)
    Write-Step "Checking Python 3.13 installation"
    $DesktopPython = Find-DesktopPython313
    if (-not $DesktopPython) {
        Write-Host ""
        Write-Host "Desktop Python 3.13 was not found (Microsoft Store WindowsApps aliases are skipped)." -ForegroundColor Red
        Write-Host "Install Python 3.13 with:" -ForegroundColor Yellow
        Write-Host "  winget install -e --id Python.Python.3.13" -ForegroundColor White
        Write-Host "Then reopen PowerShell and re-run this script." -ForegroundColor Yellow
        exit 1
    }
    Write-Ok "Found Python 3.13: $DesktopPython"
}

# Step 2: Verify/locate ffmpeg
Write-Step "Checking ffmpeg"
$FfmpegInfo = Find-FfmpegExecutable -ExplicitPath $FfmpegPath
if ($FfmpegInfo) {
    Write-Ok "Found ffmpeg: $($FfmpegInfo.Path)"
    Write-Host "       $($FfmpegInfo.Version)" -ForegroundColor DarkGray
} else {
    Write-Warn "ffmpeg was not found on PATH or standard install locations."
    Write-Host "       High-quality merged video and MP3/M4A conversions need ffmpeg." -ForegroundColor Yellow
    Write-Host "       Install it with: winget install Gyan.FFmpeg" -ForegroundColor White
    Write-Host "       (Or pass -FfmpegPath 'C:\path\to\ffmpeg\bin' / set YTDL_FFMPEG_PATH.)" -ForegroundColor DarkGray
}

if ($CompanionExe) {
    $LauncherExe = $CompanionExe
    $LauncherArgument = ""
    $LauncherWorkingDirectory = $RepoRoot
} else {
    if (-not (Test-Path -LiteralPath $RunPy -PathType Leaf)) {
        throw "Backend entrypoint not found at $RunPy"
    }
    if (-not (Test-Path -LiteralPath $RequirementsTxt -PathType Leaf)) {
        throw "requirements.txt not found at $RequirementsTxt"
    }
    # Step 3: Set up backend/.venv cleanly for local source development only.
    Write-Step "Setting up backend virtual environment ($VenvDir)"
    $NeedRecreate = $false
    if (Test-Path -LiteralPath $VenvDir) {
        $VenvVerified = Test-Python313Executable $VenvPython
        if (-not $VenvVerified) {
            Write-Warn "Existing .venv is missing, broken, or not Python 3.13. Recreating cleanly..."
            $NeedRecreate = $true
        } else {
            Write-Ok "Existing .venv is valid Python 3.13."
        }
    } else {
        $NeedRecreate = $true
    }

    if ($NeedRecreate) {
        if (Test-Path -LiteralPath $VenvDir) {
            Remove-Item -LiteralPath $VenvDir -Recurse -Force
        }
        & $DesktopPython -m venv $VenvDir
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $VenvPython -PathType Leaf)) {
            throw "Failed to create virtual environment at $VenvDir"
        }
        Write-Ok "Created fresh .venv."
    }

    if (-not $SkipPipInstall) {
        Write-Host "  Installing/updating backend dependencies..." -ForegroundColor DarkGray
        & $VenvPython -m pip install --upgrade pip
        if ($LASTEXITCODE -ne 0) { throw "Failed to upgrade pip inside .venv." }
        & $VenvPython -m pip install -r $RequirementsTxt
        if ($LASTEXITCODE -ne 0) { throw "Failed to install packages from $RequirementsTxt." }
        Write-Ok "Dependencies installed."
    } else {
        Write-Warn "Skipped pip install (-SkipPipInstall)."
    }

    $LauncherExe = if (Test-Path -LiteralPath $VenvPythonw -PathType Leaf) { $VenvPythonw } else { $VenvPython }
    $LauncherArgument = "`"$RunPy`""
    $LauncherWorkingDirectory = $BackendDir
}

if (-not (Test-Path -LiteralPath $CompanionDataDir)) {
    New-Item -ItemType Directory -Path $CompanionDataDir -Force | Out-Null
}
if ($CompanionExe) {
    $InstalledCompanionExe = Join-Path $CompanionDataDir "DownloderBackend.exe"
    $SourceResolved = (Resolve-Path -LiteralPath $CompanionExe).Path
    $DestinationResolved = if (Test-Path -LiteralPath $InstalledCompanionExe -PathType Leaf) { (Resolve-Path -LiteralPath $InstalledCompanionExe).Path } else { "" }
    if ($SourceResolved -ne $DestinationResolved) {
        Copy-Item -LiteralPath $CompanionExe -Destination $InstalledCompanionExe -Force
    }
    $LauncherExe = $InstalledCompanionExe
    $LauncherArgument = ""
    $LauncherWorkingDirectory = $CompanionDataDir
}
if ($CompanionExe -and $FfmpegInfo) {
    Copy-Item -LiteralPath $FfmpegInfo.Path -Destination (Join-Path $CompanionDataDir "ffmpeg.exe") -Force
    $SourceFfprobe = Join-Path (Split-Path -Parent $FfmpegInfo.Path) "ffprobe.exe"
    if (Test-Path -LiteralPath $SourceFfprobe -PathType Leaf) {
        Copy-Item -LiteralPath $SourceFfprobe -Destination (Join-Path $CompanionDataDir "ffprobe.exe") -Force
    }
}

# Step 4: Register per-user Scheduled Task (at logon, hidden window, restart-on-failure)
if (-not $SkipTask) {
    Write-Step "Registering per-user Scheduled Task '$TaskName'"
    $UserId = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }

    $ActionParams = @{
        Execute = $LauncherExe
        WorkingDirectory = $LauncherWorkingDirectory
    }
    if (-not [string]::IsNullOrWhiteSpace($LauncherArgument)) {
        $ActionParams.Argument = $LauncherArgument
    }
    $Action = New-ScheduledTaskAction @ActionParams

    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $UserId

    $Principal = New-ScheduledTaskPrincipal `
        -UserId $UserId `
        -LogonType Interactive `
        -RunLevel Limited

    $Settings = New-ScheduledTaskSettingsSet `
        -Hidden `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
        -MultipleInstances IgnoreNew

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $Action `
        -Trigger $Trigger `
        -Principal $Principal `
        -Settings $Settings `
        -Description "Silently runs the Local YouTube Downloader FastAPI backend (127.0.0.1:8765) at logon." `
        -Force | Out-Null

    Write-Ok "Registered Scheduled Task '$TaskName' (at logon, hidden, restart on failure)."
    Write-Host "       Executable : $LauncherExe" -ForegroundColor DarkGray
    Write-Host "       Log file   : $LogFilePath" -ForegroundColor DarkGray
} else {
    Write-Warn "Skipped Scheduled Task registration (-SkipTask)."
}

# Step 5: Register Chrome & Edge Native Messaging host
if (-not $SkipNativeHost) {
    Write-Step "Registering Chrome & Edge Native Messaging host ($NativeHostName)"

    if (-not (Test-Path -LiteralPath $NativeHostPy -PathType Leaf)) {
        throw "Native messaging host script not found at $NativeHostPy"
    }

    $NativeHostPython = $VenvPython
    if (-not (Test-Path -LiteralPath $NativeHostPython -PathType Leaf)) {
        $NativeHostPython = "python.exe"
        $pyCommand = Get-Command python -ErrorAction SilentlyContinue
        if ($pyCommand -and $pyCommand.Source) {
            $NativeHostPython = $pyCommand.Source
        }
    }
    $LauncherLines = @(
        "@echo off",
        "setlocal",
        "`"$NativeHostPython`" -u `"$NativeHostPy`"",
        "exit /b %ERRORLEVEL%"
    )
    [System.IO.File]::WriteAllLines($InstalledLauncherPath, $LauncherLines, [System.Text.Encoding]::ASCII)

    $AllowedOrigin = if ($ExtensionId) {
        "chrome-extension://$ExtensionId/"
    } else {
        "chrome-extension://YOUR_EXTENSION_ID_HERE/"
    }

    $ManifestObj = [ordered]@{
        name = $NativeHostName
        description = "Local YouTube Downloader Companion native messaging host (ping and wake local backend)."
        path = $InstalledLauncherPath
        type = "stdio"
        allowed_origins = @($AllowedOrigin)
    }
    $ManifestJson = $ManifestObj | ConvertTo-Json -Depth 4
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($InstalledManifestPath, $ManifestJson, $Utf8NoBom)

    if ($Browsers.Count -eq 0) {
        $Browsers = @("Chrome", "Edge")
    }
    $BrowserRegKeys = @()
    foreach ($Browser in $Browsers) {
        switch ($Browser.Trim()) {
            "Chrome" { $BrowserRegKeys += $ChromeRegKey }
            "Edge" { $BrowserRegKeys += $EdgeRegKey }
            "Brave" { $BrowserRegKeys += $BraveRegKey }
            "Opera" { $BrowserRegKeys += @($OperaRegKey, $ChromeRegKey) }
            "Vivaldi" { $BrowserRegKeys += $VivaldiRegKey }
        }
    }
    $BrowserRegKeys = $BrowserRegKeys | Select-Object -Unique

    foreach ($RegPath in $BrowserRegKeys) {
        if (-not (Test-Path -LiteralPath $RegPath)) {
            New-Item -Path $RegPath -Force | Out-Null
        }
        Set-ItemProperty -Path $RegPath -Name "(default)" -Value $InstalledManifestPath | Out-Null
    }

    Write-Ok "Wrote manifest: $InstalledManifestPath"
    Write-Ok "Registered HKCU Native Messaging keys for: $($Browsers -join ', ')."

    if (-not $ExtensionId) {
        Write-Warn "No -ExtensionId supplied; allowed_origins uses a placeholder."
        Write-Host "       Load the unpacked extension in chrome://extensions or edge://extensions," -ForegroundColor Yellow
        Write-Host "       copy its Extension ID, and re-run:" -ForegroundColor Yellow
        Write-Host "         powershell -ExecutionPolicy Bypass -File .\installer\install-windows.ps1 -ExtensionId <YOUR_ID> -SkipPipInstall" -ForegroundColor White
    } else {
        Write-Ok "Authorized extension origin: $AllowedOrigin"
    }
} else {
    Write-Warn "Skipped Native Messaging host registration (-SkipNativeHost)."
}

# Step 6: Start the backend now and verify /health
if (-not $NoStart -and -not $SkipTask) {
    Write-Step "Starting backend and checking $HealthUrl"
    if (Test-BackendHealth) {
        Write-Ok "Backend is already responding at $BackendUrl."
    } else {
        Start-ScheduledTask -TaskName $TaskName
        $Online = $false
        for ($i = 0; $i -lt 20; $i++) {
            Start-Sleep -Milliseconds 500
            if (Test-BackendHealth) {
                $Online = $true
                break
            }
        }
        if ($Online) {
            Write-Ok "Backend is ONLINE at $BackendUrl."
        } else {
            Write-Warn "Backend did not respond within 10s. Check $LogFilePath and Task Scheduler ('$TaskName')."
        }
    }
}

Write-Host "`nDone!" -ForegroundColor Green
Write-Host "  Health URL : $HealthUrl"
Write-Host "  Log file   : $LogFilePath"
Write-Host "  Uninstall  : powershell -ExecutionPolicy Bypass -File .\installer\uninstall-windows.ps1"

[CmdletBinding()]
param(
    [string]$Python313 = "",
    [string]$ReleaseDir = "",
    [switch]$Clean
)

$ErrorActionPreference = "Stop"

$InstallerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $InstallerDir
$BackendDir = Join-Path $RepoRoot "backend"
$RunPy = Join-Path $BackendDir "run.py"
$Requirements = Join-Path $BackendDir "requirements.txt"
$VenvDir = Join-Path $BackendDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$BuildDir = Join-Path $RepoRoot "build"
$DistDir = Join-Path $RepoRoot "dist"
$OutputExe = Join-Path $DistDir "DownloderBackend.exe"

if ([string]::IsNullOrWhiteSpace($ReleaseDir)) {
    $ReleaseDir = Join-Path $RepoRoot "release"
}

if (-not (Test-Path -LiteralPath $RunPy -PathType Leaf)) {
    throw "Backend entrypoint not found: $RunPy"
}
if (-not (Test-Path -LiteralPath $Requirements -PathType Leaf)) {
    throw "Backend requirements not found: $Requirements"
}

function Test-DesktopPython313([string]$Candidate) {
    if ([string]::IsNullOrWhiteSpace($Candidate) -or $Candidate -match "\\WindowsApps\\") {
        return $null
    }
    if (-not (Test-Path -LiteralPath $Candidate -PathType Leaf)) {
        return $null
    }
    try {
        $probe = & $Candidate -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}|{sys.executable}')" 2>$null
        if ($LASTEXITCODE -eq 0 -and $probe) {
            $first = ($probe | Select-Object -First 1).ToString().Trim()
            $parts = $first.Split("|", 2)
            if ($parts.Length -eq 2 -and $parts[0] -eq "3.13" -and $parts[1] -notmatch "\\WindowsApps\\") {
                return $Candidate
            }
        }
    } catch {}
    return $null
}

if ($Clean) {
    foreach ($path in @($BuildDir, $DistDir)) {
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Recurse -Force
        }
    }
}

if ([string]::IsNullOrWhiteSpace($Python313)) {
    $Python313 = $VenvPython
    if (-not (Test-DesktopPython313 $Python313)) {
        $py = Get-Command py -ErrorAction SilentlyContinue
        if ($py) {
            try {
                $resolved = & $py.Source -3.13 -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $resolved) {
                    $Python313 = ($resolved | Select-Object -First 1).ToString().Trim()
                }
            } catch {}
        }
    }
}

$Python313 = Test-DesktopPython313 $Python313
if (-not $Python313) {
    throw "Desktop Python 3.13 is required to build DownloderBackend.exe. Pass -Python313 C:\path\to\python.exe."
}

Write-Host "Creating build environment with Python 3.13..."
if (-not (Test-Path -LiteralPath $VenvDir -PathType Container)) {
    & $Python313 -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to create backend build environment."
    }
}

& $VenvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Failed to upgrade pip." }
& $VenvPython -m pip install -r $Requirements
if ($LASTEXITCODE -ne 0) { throw "Failed to install backend dependencies." }
& $VenvPython -m pip install pyinstaller
if ($LASTEXITCODE -ne 0) { throw "Failed to install PyInstaller." }

$PyInstallerArgs = @(
    "-m", "PyInstaller",
    "--noconfirm",
    "--clean",
    "--onefile",
    "--noconsole",
    "--name", "DownloderBackend",
    "--distpath", $DistDir,
    "--workpath", $BuildDir,
    "--specpath", $BuildDir,
    "--paths", $BackendDir,
    "--hidden-import", "uvicorn.logging",
    "--hidden-import", "uvicorn.protocols.http.auto",
    "--hidden-import", "uvicorn.protocols.websockets.auto",
    "--hidden-import", "uvicorn.lifespan.on",
    "--hidden-import", "yt_dlp",
    "--collect-all", "yt_dlp",
    "--collect-all", "pydantic",
    "--collect-all", "uvicorn",
    $RunPy
)

$ReleaseCandidates = @(
    (Join-Path $ReleaseDir "ffmpeg.exe"),
    (Join-Path $ReleaseDir "ffmpeg\ffmpeg.exe"),
    (Join-Path $ReleaseDir "bin\ffmpeg.exe")
)
foreach ($candidate in $ReleaseCandidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $PyInstallerArgs += @("--add-binary", "$candidate;.")
        $ffprobe = Join-Path (Split-Path -Parent $candidate) "ffprobe.exe"
        if (Test-Path -LiteralPath $ffprobe -PathType Leaf) {
            $PyInstallerArgs += @("--add-binary", "$ffprobe;.")
        }
        break
    }
}

Push-Location $BackendDir
try {
    & $VenvPython @PyInstallerArgs
    if ($LASTEXITCODE -ne 0) {
        throw "PyInstaller build failed."
    }
} finally {
    Pop-Location
}

if (-not (Test-Path -LiteralPath $OutputExe -PathType Leaf)) {
    throw "PyInstaller did not create $OutputExe"
}

Write-Host ""
Write-Host "Built: $OutputExe"

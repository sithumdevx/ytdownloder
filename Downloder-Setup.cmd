@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"
set "INSTALLER=%ROOT%\installer\install-windows.ps1"
set "UNINSTALLER=%ROOT%\installer\uninstall-windows.ps1"
set "GITHUB_URL=https://github.com/sithumdevx/ytdownloder"

set "ESC="
if /i not "%TERM%"=="dumb" (
  for /F "delims=" %%E in ('powershell.exe -NoProfile -Command "Write-Output ([char]27)"') do set "ESC=%%E"
)

if /i "%~1"=="--status" (
  set "CLI_MODE=1"
  goto cli_status
)
if /i "%~1"=="--uninstall" (
  set "CLI_MODE=1"
  goto cli_uninstall
)
if /i "%~1"=="--install" goto cli_install

if /i "%~1"=="status" goto cli_status
if /i "%~1"=="uninstall" goto cli_uninstall
if /i "%~1"=="install" goto cli_install

:menu
cls
call :print_header
echo.
echo ================================================================================
echo.
echo   !ESC![94m[1]!ESC![0m Install / Repair              ^(Browser scan, EXE companion, task ^& host^)
echo   !ESC![94m[2]!ESC![0m Uninstall All                 ^(Clean removal; keeps repo ^& browser extensions^)
echo   !ESC![94m[3]!ESC![0m Check Status                  ^(Port 8765 health, task ^& detected browsers^)
echo   !ESC![94m[4]!ESC![0m Open Repo / README            ^(GitHub repo or local README^)
echo   !ESC![90m[0]!ESC![0m Exit
echo.
echo ================================================================================
set "CHOICE="
set /p "CHOICE=!ESC![92mSelect an option [1-4, 0 to exit]: !ESC![0m"

if "%CHOICE%"=="1" goto menu_install
if "%CHOICE%"=="2" goto menu_uninstall
if "%CHOICE%"=="3" goto cli_status
if "%CHOICE%"=="4" goto open_repo_readme
if "%CHOICE%"=="0" goto eof
if /i "%CHOICE%"=="q" goto eof
goto menu

:print_header
echo ================================================================================
echo.
echo !ESC![96m  DDDD   OOO   W   W  N   N  L      OOO   DDDD  EEEE  RRR   !ESC![0m
echo !ESC![96m D    D O   O  W   W  NN  N  L     O   O D   D E     R  R  !ESC![0m
echo !ESC![96m D    D O   O  W W W  N N N  L     O   O D   D EEE   RRR   !ESC![0m
echo !ESC![96m D    D O   O  WW WW  N  NN  L     O   O D   D E     R R   !ESC![0m
echo !ESC![96m  DDDD   OOO   W   W  N   N  LLLL   OOO   DDDD  EEEE  R  RR !ESC![0m
echo.
echo !ESC![96mDownloder V2 - Local Media Downloader Installer!ESC![0m
echo !ESC![96mRepo:!ESC![0m %GITHUB_URL%
echo !ESC![96mBackend:!ESC![0m 127.0.0.1:8765
echo ================================================================================
exit /b 0

:menu_install
set "CLI_MODE="
call :detect_browsers
call :display_detected_browsers
set "BROWSER_PICK="
set /p "BROWSER_PICK=Choose browser numbers separated by commas, or A: "
call :build_browser_selection "%BROWSER_PICK%"
goto install_selected

:cli_install
set "CLI_MODE=1"
set "BROWSER_PICK=%~2"
if not defined BROWSER_PICK set "BROWSER_PICK=all"
set "EXTENSION_ID=%~3"
call :detect_browsers
call :build_browser_selection "%BROWSER_PICK%"
goto install_selected

:build_browser_selection
set "PICK=%~1"
set "SELECTED_NAMES="

if /i "%PICK%"=="all" set "PICK=A"
if /i "%PICK%"=="a" (
  for %%K in (Chrome Edge Brave Opera Vivaldi) do (
    if defined DETECTED_%%K (
      if defined SELECTED_NAMES (
        set "SELECTED_NAMES=!SELECTED_NAMES!,%%K"
      ) else (
        set "SELECTED_NAMES=%%K"
      )
    )
  )
) else (
  set "PICK=%PICK:,= %"
  set "INDEX=0"
  for %%K in (Chrome Edge Brave Opera Vivaldi) do (
    if defined DETECTED_%%K (
      set /a INDEX+=1
      for %%P in (%PICK%) do (
        if /i "%%P"=="!INDEX!" (
          if defined SELECTED_NAMES (
            set "SELECTED_NAMES=!SELECTED_NAMES!,%%K"
          ) else (
            set "SELECTED_NAMES=%%K"
          )
        )
        if /i "%%P"=="%%K" (
          if defined SELECTED_NAMES (
            set "SELECTED_NAMES=!SELECTED_NAMES!,%%K"
          ) else (
            set "SELECTED_NAMES=%%K"
          )
        )
      )
    )
  )
)

if not defined SELECTED_NAMES (
  echo No supported browser was selected.
  exit /b 1
)
exit /b 0

:display_detected_browsers
echo.
echo Detected browsers:
set "BROWSER_COUNT=0"
for %%K in (Chrome Edge Brave Opera Vivaldi) do (
  if defined DETECTED_%%K (
    set /a BROWSER_COUNT+=1
    echo   [!BROWSER_COUNT!] %%K
  )
)
if "%BROWSER_COUNT%"=="0" echo   No supported Chromium browser detected.
echo   [A] All detected browsers
echo.
exit /b 0

:install_selected
echo.
echo !ESC![96mInstall / Repair!ESC![0m
echo Selected browsers: %SELECTED_NAMES%

if not defined EXTENSION_ID (
  set "EXTENSION_ID="
  set /p "EXTENSION_ID=Optional extension ID (leave blank if loading first): "
)

set "POWERSHELL_BROWSERS="
for %%B in (%SELECTED_NAMES:,= %) do (
  if defined POWERSHELL_BROWSERS (
    set "POWERSHELL_BROWSERS=!POWERSHELL_BROWSERS!,'%%B'"
  ) else (
    set "POWERSHELL_BROWSERS='%%B'"
  )
)

echo.
echo Installing / repairing Downloder companion...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%INSTALLER%" -Browsers %POWERSHELL_BROWSERS% -ExtensionId "%EXTENSION_ID%"
if errorlevel 1 (
  echo.
  echo Installation failed. Review the PowerShell output above.
  if defined CLI_MODE exit /b 1
  pause
  goto menu
)

echo.
echo Copying extension path to clipboard...
echo %ROOT%\extension| clip >nul 2>&1
echo Extension folder: %ROOT%\extension
echo.
echo Loading instructions:
echo   1. Open the selected browser extension page.
echo   2. Enable Developer mode.
echo   3. Click Load unpacked.
echo   4. Select: %ROOT%\extension
echo   5. Copy the extension ID and rerun Install / Repair if needed.
echo.

for %%B in (%SELECTED_NAMES:,= %) do (
  if /i "%%B"=="Chrome" start "" "chrome://extensions"
  if /i "%%B"=="Edge" start "" "edge://extensions"
  if /i "%%B"=="Brave" start "" "brave://extensions"
  if /i "%%B"=="Opera" start "" "opera://extensions"
  if /i "%%B"=="Vivaldi" start "" "vivaldi://extensions"
)

if defined CLI_MODE exit /b 0
pause
goto menu

:menu_uninstall
echo.
set "CONFIRM="
set /p "CONFIRM=Remove task, backend/EXE, helper files, logs, .venv and native hosts? [y/N]: "
if /i not "%CONFIRM%"=="y" goto menu
goto uninstall_all

:cli_uninstall
goto uninstall_all

:uninstall_all
call :detect_browsers
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%UNINSTALLER%" -RemoveVenv -RemoveLogs -RemoveExe -Browsers "Chrome","Edge","Brave","Opera","Vivaldi"
if errorlevel 1 (
  echo.
  echo Uninstall failed. Review the PowerShell output above.
  if defined CLI_MODE exit /b 1
  pause
  goto menu
)

echo.
echo Native Messaging and helper components removed.
echo IMPORTANT: Remove the unpacked Downloder extension from each browser manually.
if defined CLI_MODE exit /b 0
pause
goto menu

:cli_status
cls
call :print_header
echo.
echo ================================================================================
echo.
echo Backend health (127.0.0.1:8765):
powershell.exe -NoProfile -Command "try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:8765/health' -TimeoutSec 3; Write-Output ('ONLINE: ' + $r.status) } catch { Write-Output 'OFFLINE' }"

echo.
echo Scheduled Task:
powershell.exe -NoProfile -Command "$t=Get-ScheduledTask -TaskName 'LocalYouTubeDownloaderBackend' -ErrorAction SilentlyContinue; if ($t) { Write-Output ('State: ' + $t.State) } else { Write-Output 'NOT REGISTERED' }"

echo.
echo Detected Chromium browsers:
call :detect_browsers
set "FOUND=0"
for %%K in (Chrome Edge Brave Opera Vivaldi) do (
  if defined DETECTED_%%K (
    echo   - %%K
    set "FOUND=1"
  )
)
if "%FOUND%"=="0" echo   None detected
echo.
echo ================================================================================

if defined CLI_MODE exit /b 0
pause
goto menu

:open_repo_readme
echo.
echo Opening GitHub repository and local README...
start "" "%GITHUB_URL%"
if exist "%ROOT%\README.md" start "" "%ROOT%\README.md"
pause
goto menu

:detect_browsers
set "DETECTED_Chrome="
set "DETECTED_Edge="
set "DETECTED_Brave="
set "DETECTED_Opera="
set "DETECTED_Vivaldi="

if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "DETECTED_Chrome=1"
if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "DETECTED_Chrome=1"
if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "DETECTED_Chrome=1"

if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "DETECTED_Edge=1"
if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "DETECTED_Edge=1"
if exist "%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe" set "DETECTED_Edge=1"

if exist "%ProgramFiles%\BraveSoftware\Brave-Browser\Application\brave.exe" set "DETECTED_Brave=1"
if exist "%LOCALAPPDATA%\BraveSoftware\Brave-Browser\Application\brave.exe" set "DETECTED_Brave=1"

if exist "%LOCALAPPDATA%\Programs\Opera\opera.exe" set "DETECTED_Opera=1"
if exist "%ProgramFiles%\Opera\opera.exe" set "DETECTED_Opera=1"

if exist "%LOCALAPPDATA%\Vivaldi\Application\vivaldi.exe" set "DETECTED_Vivaldi=1"
if exist "%ProgramFiles%\Vivaldi\Application\vivaldi.exe" set "DETECTED_Vivaldi=1"
exit /b 0

:eof
endlocal

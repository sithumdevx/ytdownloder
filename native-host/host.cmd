@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "VENV_PYTHON=%SCRIPT_DIR%..\backend\.venv\Scripts\python.exe"
set "HOST_PY=%SCRIPT_DIR%native_host.py"

if exist "%VENV_PYTHON%" (
  "%VENV_PYTHON%" -u "%HOST_PY%"
  exit /b %ERRORLEVEL%
)

where py >nul 2>&1
if %ERRORLEVEL% equ 0 (
  py -3.13 -u "%HOST_PY%"
  exit /b %ERRORLEVEL%
)

echo {"ok":false,"code":"PYTHON_NOT_FOUND","error":"Could not locate backend virtual environment or Python 3.13."} >&2
exit /b 1

@echo off
REM ============================================================
REM  JobHunter - one-click start (Windows)
REM
REM  Put this file in the project root. Double-click it and it will:
REM
REM    1) check the source files
REM    2) run every unit test
REM    3) build dist\extension
REM    4) start the desktop console (the local hub window)
REM    5) launch Opera GX with JobHunter already loaded
REM    6) keep the dev watcher running, so saving a file rebuilds
REM       dist\extension and the loaded extension reloads itself
REM
REM  Opera GX runs on its own profile (extension\opera-gx-profile),
REM  so your everyday Opera GX tabs, logins and extensions are never
REM  touched. To use the extension in your normal Opera GX instead:
REM  chrome://extensions -> Developer mode -> Load unpacked ->
REM  select the folder printed below.
REM
REM  If Opera GX is installed somewhere else, set OPERA_GX_PATH
REM  before running this file, or edit the "where opera.exe" note
REM  in extension\scripts\open-gx.js.
REM
REM  Close this window (Ctrl+C) to stop the watcher.
REM ============================================================
setlocal
cd /d "%~dp0"

echo ==============================================
echo  JobHunter - check + test + build + start
echo ==============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH.
  echo Install Node 20+ from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" if not exist "extension\node_modules" (
  echo First run: installing dependencies ^(npm run install:all^)...
  echo.
  call npm run install:all
  if errorlevel 1 goto :fail
  echo.
)

echo [1/6] Checking source files...
call npm run check
if errorlevel 1 goto :fail

echo.
echo [2/6] Running unit tests ^(extension + desktop^)...
call npm test
if errorlevel 1 goto :fail

echo.
echo [3/6] Building the extension package...
call npm run build
if errorlevel 1 goto :fail

echo.
echo [4/6] Starting the desktop console...
start "JobHunter Console" cmd /c "npm run desktop"

echo.
echo [5/6] Launching Opera GX with JobHunter loaded...
echo Extension folder: %CD%\extension\dist\extension
echo Profile folder:   %CD%\extension\opera-gx-profile
echo.
call npm run gx -- --no-build
if errorlevel 1 (
  echo.
  echo Could not launch Opera GX automatically.
  echo Open Opera GX yourself, then chrome://extensions -^> Developer mode -^>
  echo Load unpacked -^> %CD%\extension\dist\extension
  echo.
)

echo.
echo [6/6] Starting the dev watcher - every save rebuilds and hot-reloads.
echo.
echo  Desktop console : the "JobHunter Console" window (or npm run desktop)
echo  Extension       : chrome://extensions in the Opera GX window
echo  Quick check     : popup icon - Numbers should be non-zero on a form page
echo  If a tab shows  "Could not connect to this page - ..." the reason is
echo  printed in the popup; "Refresh tab" fixes a page opened before a reload.
echo  Ctrl+C here stops the watcher.
echo.
call npm run dev
exit /b 0

:fail
echo.
echo *** JobHunter startup FAILED - see the errors above. ***
pause
exit /b 1

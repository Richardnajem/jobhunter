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
REM  It loads into YOUR OWN Opera GX by default (option 1) - the window you
REM  are already signed into. The extension can read the tabs you have open
REM  (LinkedIn, Indeed, Bayt, ...) and apply there, because it runs in the
REM  profile that holds those logins. Opera GX must not be running when it
REM  starts; it says exactly what to do if it is.
REM
REM  There is no prompt: one double-click always means "my own GX". To use the
REM  isolated test profile (extension\opera-gx-profile) instead - your everyday
REM  GX is never touched, but it has none of your tabs or logins - pass an
REM  argument:
REM
REM    start.bat test       (or: start.bat 2)
REM
REM  To have JobHunter in your own GX permanently, load it once:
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

REM Default is option 1: your own Opera GX. "test" / "2" picks the isolated
REM profile; anything else keeps the default. No interactive prompt, so a
REM double-click (or a scheduled run) never waits on a countdown.
set "JH_MODE=mine"
if /I "%~1"=="test" set "JH_MODE=test"
if "%~1"=="2" set "JH_MODE=test"

echo ==============================================
echo  JobHunter - check + test + build + start
echo ==============================================
echo.
if "%JH_MODE%"=="mine" (
  echo Profile: your own Opera GX ^(option 1, default^) - your open tabs and logins
) else (
  echo Profile: isolated test profile - no tabs, no logins ^(start.bat test^)
)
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
if "%JH_MODE%"=="mine" (
  echo Profile:          your own Opera GX (tabs + logins visible)
  echo.
  call npm run gx:mine -- --no-build
) else (
  echo Profile:          %CD%\extension\opera-gx-profile (isolated - no tabs, no logins)
  echo.
  call npm run gx -- --no-build
)
if errorlevel 1 (
  echo.
  echo Could not load JobHunter into Opera GX automatically.
  echo A GX window that is already open ignores the extension flag - close it
  echo ^(GX reopens your tabs^) and run this file again, or let this do it:
  echo   npm run gx:mine -- --no-build --restart
  echo Or load it by hand, once and for good: chrome://extensions -^> Developer
  echo mode -^> Load unpacked -^> %CD%\extension\dist\extension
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

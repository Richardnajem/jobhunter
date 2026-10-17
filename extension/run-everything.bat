@echo off
REM ============================================================
REM  JobHunter - check + test + build + start Opera GX (Windows)
REM
REM  1) check source files
REM  2) run unit tests
REM  3) build dist\extension
REM  4) start Opera GX with a private profile that can load
REM     dist\extension as an "unpacked" extension, then keep the
REM     dev watcher running in this window so the extension reloads
REM     itself on every save.
REM
REM  This is the dev flow only. It uses its own Opera GX profile folder
REM  (opera-profile) so it does not disturb your normal Opera GX profile.
REM  Close this window (Ctrl+C) when you are done.
REM
REM  Opera GX path resolved from the registry for this machine:
REM    C:\Users\richa\AppData\Local\Programs\Opera GX\opera.exe
REM  If that stops matching your install, update OPERA_CMD below.
REM ============================================================
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ==============================================
echo  JobHunter - check + test + build + Opera GX
echo ==============================================
echo.

echo [1/4] Checking files (npm run check)...
call npm run check
if errorlevel 1 goto :fail

echo.
echo [2/4] Running tests (npm test)...
call npm test
if errorlevel 1 goto :fail

echo.
echo [3/4] Building extension package (npm run build)...
call npm run build
if errorlevel 1 goto :fail

echo.
echo [4/4] Starting Opera GX with a private dev profile...
echo Extension folder: %CD%\dist\extension
echo Profile folder:   %CD%\opera-profile
echo.
echo While this window stays open, the dev watcher keeps rebuilding
echo dist\extension on every save and the loaded extension reloads itself.
echo.
echo Opera should open to chrome://extensions in the dev profile.
echo In there: enable Developer mode, then "Load unpacked" and select:
echo     %CD%\dist\extension
echo.

set "OPERA_CMD=C:\Users\richa\AppData\Local\Programs\Opera GX\opera.exe"
if not exist "!OPERA_CMD!" (
  echo Opera GX was not found at: !OPERA_CMD!
  echo.
  echo Either install Opera GX there, or edit this batch file and set
  echo OPERA_CMD to the path of your opera.exe.
  echo.
  pause
  exit /b 1
)

set "PROFILE_DIR=opera-profile"
if not exist "!PROFILE_DIR!" md "!PROFILE_DIR!"

start "" "!OPERA_CMD!" --user-data-dir="!CD!\!PROFILE_DIR!" --extensions-dir="!CD!\!PROFILE_DIR!\Extensions" --no-first-run --disable-default-apps --disable-sync --disable-background-networking

echo Opera GX launched in the background.
echo.
echo If it did not open automatically, run this manually:
echo   "!OPERA_CMD!" --user-data-dir="!CD!\!PROFILE_DIR!" ^
echo       --extensions-dir="!CD!\!PROFILE_DIR!\Extensions" ^
echo       --no-first-run --disable-default-apps --disable-sync --disable-background-networking
echo.
echo Then load the extension from:
echo     chrome://extensions -> Developer mode -> Load unpacked
echo     -> %CD%\dist\extension
echo.
echo Press Ctrl+C here when you are done.
echo.

call npm run dev
if errorlevel 1 goto :fail

exit /b 0

:fail
echo.
echo *** JobHunter setup FAILED - see errors above. ***
pause
exit /b 1

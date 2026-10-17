@echo off
REM ============================================================
REM  JobHunter - one-click build (Windows)
REM
REM  Checks every JS file, runs the unit tests, then assembles a
REM  clean extension package in dist\extension ready to load via
REM  chrome://extensions -> "Load unpacked".
REM
REM  Usage:
REM    build.bat            check + test + build
REM    build.bat zip        same, plus dist\jobhunter-<version>.zip
REM    build.bat quick      skip tests (just check + build)
REM ============================================================
setlocal
cd /d "%~dp0"
set STEP=0

echo ==============================================
echo  JobHunter build
echo ==============================================

REM --- 1. syntax + manifest + icons check ---------------------
set /a STEP+=1
echo.
echo [1/3] Checking files (npm run check)...
call npm run check
if errorlevel 1 goto :fail

REM --- 2. unit tests ------------------------------------------
if /i "%~1"=="quick" goto :build
set /a STEP+=1
echo.
echo [2/3] Running tests (npm test)...
call npm test
if errorlevel 1 goto :fail

REM --- 3. build the clean package -----------------------------
:build
set /a STEP+=1
echo.
echo [3/3] Building extension package...
if /i "%~1"=="zip" (
  node scripts\build.js --zip
) else (
  node scripts\build.js
)
if errorlevel 1 goto :fail

echo.
echo ==============================================
echo  DONE - load the extension from dist\extension
echo ==============================================
pause
exit /b 0

:fail
echo.
echo *** Build FAILED at step %STEP% - see errors above. ***
pause
exit /b 1

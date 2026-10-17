@echo off
REM ============================================================
REM  JobHunter - dev mode (Windows)
REM
REM  Starts the watcher: every time you save a source file it
REM  rebuilds dist\extension and the loaded extension reloads
REM  itself (open tabs are not refreshed — filled fields stay).
REM
REM  First time: chrome://extensions -> Developer mode ->
REM  "Load unpacked" -> select dist\extension. After that, just
REM  leave dev.bat running while you edit.
REM ============================================================
setlocal
cd /d "%~dp0"

echo Starting JobHunter dev watcher...
node scripts\watch.js
pause

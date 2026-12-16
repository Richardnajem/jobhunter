@echo off
REM ============================================================
REM  JobHunter - extension auto-update (Opera GX / Chrome / Edge)
REM
REM  The extension is loaded unpacked from extension\dist\extension.
REM  Browsers do not update unpacked extensions, so this checks the
REM  latest GitHub release and updates that folder; the extension
REM  then reloads itself.
REM
REM  Usage:
REM    auto-update.bat            check and update now
REM    auto-update.bat --install  install a scheduled task (every 30 min)
REM    auto-update.bat --remove   remove the scheduled task
REM ============================================================
setlocal
cd /d "%~dp0"
set "TASK=JobHunterAutoUpdate"
if /I "%~1"=="--install" goto :install
if /I "%~1"=="--remove" goto :remove

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH.
  pause
  exit /b 1
)
node tools\auto-update.js --once
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%

:install
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH.
  pause
  exit /b 1
)
schtasks /Create /TN "%TASK%" /TR "wscript.exe //B //Nologo \"%CD%\tools\auto-update-hidden.vbs\"" /SC MINUTE /MO 30 /RL LIMITED /F
if errorlevel 1 (
  echo Could not create the scheduled task.
  pause
  exit /b 1
)
schtasks /Run /TN "%TASK%" >nul 2>nul
echo Scheduled task "%TASK%" installed - checks every 30 minutes while you are logged in.
pause
exit /b 0

:remove
schtasks /Delete /TN "%TASK%" /F
echo Scheduled task "%TASK%" removed.
pause
exit /b 0

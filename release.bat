@echo off
REM ===========================================================================
REM  JobHunter - release
REM  bump (root + extension + desktop + manifest) -> map -> verify -> package
REM    -> commit + push
REM  The shippable artifact is extension\dist\jobhunter-<version>.zip; the
REM  console runs from source.
REM
REM  Usage:  release.bat [--yes] [--build-only] [--check]
REM ===========================================================================
setlocal EnableExtensions
pushd "%~dp0" >nul
title JobHunter - release
set "NAME=JobHunter"
set "BRANCH=main"
set "YES=0"
set "BUILDONLY=0"
set "CHECK=0"
if "%~1"=="" goto :args_done
:args
if /i "%~1"=="--yes"        set "YES=1"
if /i "%~1"=="-y"           set "YES=1"
if /i "%~1"=="--build-only" set "BUILDONLY=1"
if /i "%~1"=="--check"      set "CHECK=1"
if /i "%~1"=="--help"       goto :help
shift
if not "%~1"=="" goto :args
:args_done

for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version" 2^>nul`) do set "VER=%%v"
if not defined VER set "VER=(unknown)"

echo ===============================================================
echo   %NAME%  -  release
echo ===============================================================
echo   version: %VER% (root, extension, desktop and the manifest move together)
echo   branch : %BRANCH%
echo.

where node >nul 2>nul || goto :no_node
where git  >nul 2>nul || goto :no_git
node -e "const s=require('./package.json').scripts||{};const need=['map','verify','package'];const miss=need.filter(k=>!s[k]);if(miss.length){console.error('missing npm scripts: '+miss.join(', '));process.exit(1)}"
if errorlevel 1 goto :fail
if not exist "extension\manifest.json" goto :no_manifest

if "%CHECK%"=="1" (
  echo [check] scripts present: map, verify, package
  echo [check] outputs: extension\dist\jobhunter-^<version^>.zip and extension\dist\extension\
  echo [check] nothing was bumped, built, committed or pushed.
  goto :built
)

if "%BUILDONLY%"=="1" goto :no_bump
call npm version patch --no-git-tag-version >nul
pushd extension >nul
call npm version patch --no-git-tag-version >nul
popd >nul
pushd desktop >nul
call npm version patch --no-git-tag-version >nul
popd >nul
node -e "const fs=require('fs');const m=JSON.parse(fs.readFileSync('extension/manifest.json','utf8'));m.version=require('./package.json').version;fs.writeFileSync('extension/manifest.json',JSON.stringify(m,null,2)+'\n');"
for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "VER=%%v"
echo      bumped to %VER%
:no_bump

echo.
echo [1/3] code map + verify (syntax, manifest, tests, build)
call npm run map
if errorlevel 1 goto :fail
call npm run verify
if errorlevel 1 goto :fail

echo.
echo [2/3] package the extension zip
call npm run package
if errorlevel 1 goto :fail
dir /b "extension\dist\*.zip" 2>nul

if "%BUILDONLY%"=="1" goto :built

echo.
echo [3/3] commit + push
git rev-parse --is-inside-work-tree >nul 2>nul || goto :no_repo
git status --short
git status --porcelain | findstr /I /C:"/data/" /C:"ud-" /C:"opera-profile" /C:".env" >nul 2>nul
if not errorlevel 1 goto :secret_guard
if "%YES%"=="1" goto :do_push
echo.
set /p OK="Commit and push to origin %BRANCH%? [y/N] "
if /i not "%OK%"=="y" goto :built
:do_push
git add -A
git commit -m "chore(release): %VER%"
if errorlevel 1 echo      (nothing to commit - pushing the current tree)
git push origin %BRANCH%
if errorlevel 1 goto :fail

:built
echo.
echo ===============================================================
echo   DONE - %NAME% %VER%
if "%BUILDONLY%"=="1" echo   (build only: nothing was committed or pushed)
echo ===============================================================
popd >nul
if "%CHECK%"=="1" exit /b 0
if "%YES%"=="1" exit /b 0
pause
exit /b 0

:help
echo Usage: release.bat [--yes] [--build-only] [--check]
popd >nul
exit /b 0
:no_node
echo [x] Node.js is not on PATH.
goto :fail
:no_git
echo [x] git is not on PATH.
goto :fail
:no_manifest
echo [x] extension\manifest.json is missing - wrong folder?
goto :fail
:no_repo
echo [x] This folder is not a git repository - cannot push.
goto :fail
:secret_guard
echo [x] Refusing to commit: client data, a browser profile or an .env is staged.
goto :fail
:fail
echo.
echo [x] RELEASE STOPPED. Fix the error above and re-run.
popd >nul
if "%YES%"=="1" exit /b 1
pause
exit /b 1

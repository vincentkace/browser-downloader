@echo off
setlocal EnableExtensions

if "%~1"=="" (
  echo Usage: %~nx0 repo.bundle [output-dir] [branch]
  echo Example: %~nx0 .\isomorphic-git-main.bundle
  echo Example: %~nx0 .\repo-develop.bundle .\repo develop
  exit /b 1
)

where git >nul 2>nul
if errorlevel 1 (
  echo Git was not found. Install Git for Windows first.
  exit /b 1
)

set "BUNDLE=%~f1"
set "DEST=%~dpn1"
if not "%~2"=="" set "DEST=%~f2"
set "BRANCH=%~3"

if defined BRANCH (
  git clone --branch "%BRANCH%" "%BUNDLE%" "%DEST%"
) else (
  git clone "%BUNDLE%" "%DEST%"
)
if errorlevel 1 exit /b %errorlevel%

git -C "%DEST%" fsck --full
if errorlevel 1 exit /b %errorlevel%

echo.
echo Repository ready: %DEST%
echo Run: cd /d "%DEST%"
exit /b 0

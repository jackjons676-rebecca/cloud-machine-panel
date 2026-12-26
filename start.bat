@echo off
chcp 65001 >nul
title Server Control Panel
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js not found. Install Node.js 18+ first: https://nodejs.org
  pause
  exit /b 1
)

rem Usage: start.bat                -> default profile, config.json, port 5055
rem        start.bat work         -> profile "work", config.work.json, own port
rem        start.bat work --port 6050 --no-open
node app.mjs %*
pause

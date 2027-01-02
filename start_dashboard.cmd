@echo off
title GitHub Issues Agent Dashboard
cd /d "%~dp0"
echo Stopping any previous dashboard instance on port 4747...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":4747 " ^| findstr "LISTENING"') do (
  taskkill /PID %%a /F >nul 2>&1
)
timeout /t 1 /nobreak >nul
start "" "http://127.0.0.1:4747"
node "web\server.mjs"
pause


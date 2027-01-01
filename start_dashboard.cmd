@echo off
title GitHub Issues Agent Dashboard
cd /d "%~dp0"
start "" "http://127.0.0.1:4747"
node "web\server.mjs"
pause

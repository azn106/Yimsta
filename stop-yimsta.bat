@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Yimsta - Stop

echo Stopping only the Yimsta service...
docker compose -p yimsta -f compose.yaml stop yimsta
if errorlevel 1 (
  echo [ERROR] Could not stop Yimsta. Check Docker Desktop and Compose.
  pause
  exit /b 1
)
echo Yimsta is stopped. Its data and media folders are preserved.
echo Yimly has not been targeted.
pause
exit /b 0

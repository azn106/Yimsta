@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Yimsta - Logs

docker compose -p yimsta -f compose.yaml logs -f --tail=100 yimsta
if errorlevel 1 (
  echo [ERROR] Could not read Yimsta logs. Is the Yimsta project deployed?
  pause
  exit /b 1
)

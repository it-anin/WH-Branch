@echo off
chcp 65001 > nul
cd /d "%~dp0"

:loop
echo [%date% %time%] Starting WH-Branch SQL Sync Agent...
node wh-sync-agent.mjs
echo [%date% %time%] Agent exited with code %errorlevel%. Restarting in 10 seconds...
ping -n 11 127.0.0.1 > nul
goto loop

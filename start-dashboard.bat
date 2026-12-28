@echo off
cd /d "%~dp0"
echo Starting NIFTY Options Diff Desk at http://localhost:3000 ...
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:3000"
node server.js
if errorlevel 1 pause

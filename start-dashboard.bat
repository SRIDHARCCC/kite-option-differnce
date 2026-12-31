@echo off
setlocal
cd /d "%~dp0"

set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"

if not exist "%NODE_EXE%" (
  for /f "usebackq delims=" %%I in (`"%SystemRoot%\System32\where.exe" node.exe 2^>nul`) do (
    if /i not "%%~dpI"=="%~dp0" (
      if not defined FOUND_NODE set "FOUND_NODE=%%I"
    )
  )
  if defined FOUND_NODE set "NODE_EXE=%FOUND_NODE%"
)

if not exist "%NODE_EXE%" (
  echo ERROR: node.exe not found. Please install Node.js 22 LTS or newer.
  pause
  exit /b 1
)

if exist "%PS_EXE%" (
  "%PS_EXE%" -NoProfile -Command "$p=if($env:PORT){$env:PORT.Trim()}else{'3000'}; if(-not ($p -match '^\d{1,5}$' -and [int]$p -ge 1 -and [int]$p -le 65535)){ exit 1 }"
  if errorlevel 1 (
    echo ERROR: Invalid PORT environment variable. Must be an integer between 1 and 65535.
    pause
    exit /b 1
  )
  if not defined PORT set "PORT=3000"
  start "" /b "%PS_EXE%" -NoProfile -WindowStyle Hidden -Command "$p=[int]$env:PORT; for($i=0;$i -lt 30;$i++){Start-Sleep -Milliseconds 250; try{$c=[Net.Sockets.TcpClient]::new(); $c.Connect('127.0.0.1',$p); $c.Dispose(); Start-Process ('http://localhost:'+$p); break}catch{}}"
) else (
  if not defined PORT set "PORT=3000"
)

echo Starting NIFTY Options Diff Desk ...
"%NODE_EXE%" server.js
if errorlevel 1 pause

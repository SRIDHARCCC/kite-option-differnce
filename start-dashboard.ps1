$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$port = if ($env:PORT) { $env:PORT } else { "3000" }
$url = "http://localhost:$port"

Write-Host "Starting Kite Spread Desk at $url ..." -ForegroundColor Cyan
Start-Job -ScriptBlock {
    param($u)
    Start-Sleep -Milliseconds 1200
    Start-Process $u
} -ArgumentList $url | Out-Null

node server.js

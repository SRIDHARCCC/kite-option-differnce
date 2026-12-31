$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$rawPort = if ($env:PORT) { $env:PORT.Trim() } else { "3000" }
if ($rawPort -notmatch '^\d{1,5}$' -or [int]$rawPort -lt 1 -or [int]$rawPort -gt 65535) {
    throw "Invalid PORT environment variable. Must be an integer between 1 and 65535."
}
$port = [int]$rawPort
$url = "http://localhost:$port"

$scriptDir = $PSScriptRoot.TrimEnd('\', '/')
$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -eq ".exe" -and (Split-Path $_.Source -Parent).TrimEnd('\', '/') -ne $scriptDir } |
    Select-Object -First 1
if (-not $nodeCmd) {
    throw "node.exe not found. Please install Node.js 22 LTS or newer."
}

Write-Host "Starting Kite Spread Desk at $url ..." -ForegroundColor Cyan
Start-Job -ScriptBlock {
    param($p, $u)
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 250
        try {
            $client = [System.Net.Sockets.TcpClient]::new()
            $client.Connect("127.0.0.1", $p)
            $client.Dispose()
            Start-Process $u
            break
        } catch {
            # Server not listening yet
        }
    }
} -ArgumentList $port, $url | Out-Null

& $nodeCmd.Source server.js

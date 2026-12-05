# Starts the whole EduCopilot project on this laptop: checks Ollama and MongoDB,
# starts the backend (FastAPI, port 8001) in its own window, waits until it answers,
# then runs the frontend (Next.js, port 3000) in this window.
#
# Usage (from this folder):  powershell -ExecutionPolicy Bypass -File .\start-educopilot.ps1
# Stop: Ctrl+C here for the frontend, and close the "EduCopilot backend" window.

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$python = Join-Path $root ".venv\Scripts\python.exe"

function Test-Port([int]$port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try { $client.Connect("127.0.0.1", $port); return $true } catch { return $false } finally { $client.Close() }
}

Write-Host "EduCopilot - starting..." -ForegroundColor Cyan

# 1. MongoDB (accounts, workspaces, chat history)
if (-not (Test-Port 27017)) {
    Write-Host "MongoDB is not running. Start it (Administrator PowerShell: net start MongoDB) and run this script again." -ForegroundColor Red
    exit 1
}
Write-Host "  MongoDB      OK (port 27017)"

# 2. Ollama (the AI model)
if (-not (Test-Port 11434)) {
    Write-Host "  Ollama is not running - starting it..."
    Start-Process "ollama" -ArgumentList "serve" -WindowStyle Hidden
    for ($i = 0; $i -lt 30 -and -not (Test-Port 11434); $i++) { Start-Sleep -Seconds 1 }
    if (-not (Test-Port 11434)) {
        Write-Host "Ollama did not start. Open the Ollama app from the Start menu and run this script again." -ForegroundColor Red
        exit 1
    }
}
Write-Host "  Ollama       OK (port 11434)"

# 3. Backend
if (Test-Port 8001) {
    Write-Host "  Backend      already running (port 8001)"
} else {
    Write-Host "  Backend      starting in a new window..."
    $backendCmd = "Set-Location -LiteralPath '$root'; `$host.UI.RawUI.WindowTitle = 'EduCopilot backend'; & '$python' -m uvicorn app.main:app --host 127.0.0.1 --port 8001"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", $backendCmd
    for ($i = 0; $i -lt 90 -and -not (Test-Port 8001); $i++) { Start-Sleep -Seconds 1 }
    if (-not (Test-Port 8001)) {
        Write-Host "The backend did not start within 90 seconds. Read the error in the 'EduCopilot backend' window." -ForegroundColor Red
        exit 1
    }
    Write-Host "  Backend      OK (port 8001)"
}

# 4. Frontend
if (Test-Port 3000) {
    Write-Host "  Frontend     already running (port 3000)"
    Write-Host ""
    Write-Host "Open http://localhost:3000 in Chrome or Edge." -ForegroundColor Green
    exit 0
}
Write-Host ""
Write-Host "Starting the frontend. When it says 'Ready', open http://localhost:3000" -ForegroundColor Green
Set-Location -LiteralPath (Join-Path $root "team4c")
npm run dev

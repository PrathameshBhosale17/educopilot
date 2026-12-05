# Starts an ISOLATED copy of the FastAPI backend for load testing (port 8101).
# Uses its own embedded Qdrant and ingest folders, so the real data/qdrant is never touched.
# All other settings (models, timeouts, limits) come from the normal .env, unchanged.
# Run from anywhere:  powershell -ExecutionPolicy Bypass -File loadtest\start-test-backend.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$env:QDRANT_LOCAL_PATH = "data/loadtest/qdrant"
$env:INGEST_DATA_DIR = "data/loadtest/ingest"
$env:INGEST_ALLOWED_ORIGINS = "http://localhost:3100"
& "$root\.venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port 8101

$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
if (-not (Get-Command ollama -ErrorAction SilentlyContinue)) { throw 'Install Ollama from https://ollama.com/download first.' }
$env:STORAGE_MODE = 'local'
$env:DISTANCE_METRIC = 'Cosine'
$env:QDRANT_LOCAL_PATH = 'data/qdrant'
$env:EMBEDDING_MODEL = 'all-minilm'
$env:VECTOR_SIZE = '384'
try { Invoke-RestMethod 'http://localhost:11434/api/tags' | Out-Null }
catch { Start-Process ollama -ArgumentList 'serve' -WindowStyle Hidden; Start-Sleep -Seconds 3 }
ollama pull all-minilm
if ($LASTEXITCODE -ne 0) { throw 'Embedding model download failed.' }
Write-Host 'Open http://127.0.0.1:8000/#storage'
& .venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000

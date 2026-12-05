# Task 9 diagnostics: replaces ONLY the backend on :8001 with the traced wrapper (ai_eval_server.py --trace), with the
# exact backend environment of start-t9-prod.ps1 (local persistent store data/qdrant). No secret is involved.
param([Parameter(Mandatory)][string]$OutDir, [Parameter(Mandatory)][string]$Jwks)
$ErrorActionPreference = 'Stop'
$Int = 'D:\Accion-Project\integration'; $Py = Join-Path $Int '.venv\Scripts\python.exe'
foreach ($line in (netstat -ano -p TCP)) {
    if ($line -match "^\s*TCP\s+\S+:8001\s+\S+\s+LISTENING\s+(\d+)\s*$") {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($Matches[1])"
        if ($proc.CommandLine -match 'uvicorn app\.main:app|ai_eval_server') { taskkill /T /F /PID $Matches[1] | Out-Null }
    }
}
Start-Sleep -Seconds 2
$backendEnv = @{
    STORAGE_MODE = 'local'; QDRANT_LOCAL_PATH = 'data/qdrant'; DISTANCE_METRIC = 'Cosine'
    EMBEDDING_MODEL = 'all-minilm'; VECTOR_SIZE = '384'; EMBED_API_URL = ''
    OLLAMA_URL = 'http://localhost:11434'; OLLAMA_MODEL = 'llama3:latest'; OLLAMA_ENABLED = 'true'
    OLLAMA_AUTO_START = 'false'; OLLAMA_AUTO_PULL = 'false'; OLLAMA_TIMEOUT_SECONDS = '300'
    OLLAMA_CONTEXT_TOKENS = '8192'; RAG_GENERATION_TIMEOUT_SECONDS = '300'
    SCORE_THRESHOLD_DEFAULT = '0.25'; LAYA_ENABLED = 'false'
    SERVICE_JWT_JWKS_FILE = $Jwks; SERVICE_JWT_ISSUER = 'educopilot-4c-demo'
    INGEST_ALLOWED_ORIGINS = 'http://localhost:3000'; INGEST_DATA_DIR = 'data/ingest'
    INGEST_YOUTUBE_ENABLED = 'true'; MEDIA_MAX_BYTES = '52428800'
}
foreach ($k in $backendEnv.Keys) { Set-Item -Path "Env:\$k" -Value $backendEnv[$k] }
$log = Join-Path $OutDir 'traced-backend.log'
$srv = '<SCRATCH>\t9\ai\ai_eval_server.py'
$p = Start-Process -FilePath 'cmd.exe' -WorkingDirectory $Int -WindowStyle Hidden -PassThru -ArgumentList '/c', "`"`"$Py`" -X utf8 `"$srv`" 8001 --trace > `"$log`" 2>&1`""
foreach ($k in $backendEnv.Keys) { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
for ($i = 0; $i -lt 60; $i++) { try { if ((Invoke-WebRequest -Uri 'http://127.0.0.1:8001/api/v1/foundation' -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { Write-Host "TRACED READY pid $($p.Id)"; exit 0 } } catch {}; Start-Sleep 1 }
throw 'traced backend did not start'

# Scratchpad copy of D:\Accion-Project\.work\demo\start-demo.ps1 for the restoration-race browser check.
# Same backend settings and secret handling (secrets read into this process only, never printed);
# differences: logs/JWKS/pids go to the scratchpad, TEAM_B_STREAM_DRAFTS is set on the frontend
# process only, and the e2e_demo.py step is not run.
param([Parameter(Mandatory)][ValidateSet('true','false')][string]$Drafts, [Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Stop'
$Root  = 'D:\Accion-Project'
$Int   = Join-Path $Root 'integration'
$Fe    = Join-Path $Int 'team4c'
$Orig4C = Join-Path $Root 'team4c'
$Demo  = Join-Path $Root '.work\demo'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$Py = Join-Path $Int '.venv\Scripts\python.exe'
$Kid = 'educopilot-demo-1'; $Issuer = 'educopilot-4c-demo'
$BackendUrl = 'http://127.0.0.1:8001'; $FrontendUrl = 'http://localhost:3000'

function Wait-Http([string]$url, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 10 -MaximumRedirection 0 -ErrorAction Stop; return [int]$r.StatusCode }
        catch { $resp = $_.Exception.Response; if ($resp -ne $null) { return [int]$resp.StatusCode } }
        Start-Sleep -Seconds 3
    }
    return 0
}

foreach ($port in 8001, 3000) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw "port $port already in use" }
}
$models = @((Invoke-RestMethod -Uri 'http://localhost:11434/api/tags' -TimeoutSec 10).models | ForEach-Object { $_.name })
$Embed = 'llama3:latest'
foreach ($m in @('all-minilm:latest', 'all-minilm')) { if ($models -contains $m) { $Embed = 'all-minilm' } }
$probe = Invoke-RestMethod -Uri 'http://localhost:11434/api/embed' -Method Post -ContentType 'application/json' `
    -Body (@{ model = $Embed; input = @('embedding probe') } | ConvertTo-Json) -TimeoutSec 300
$Dims = @($probe.embeddings[0]).Count
Write-Host "embedding model: $Embed ($Dims dims)"

$secret = @{}
foreach ($line in Get-Content -LiteralPath (Join-Path $Orig4C '.env')) {
    if ($line -match '^\s*(MONGODB_URI|AUTH_SECRET)\s*=\s*(.*)$') {
        $value = $Matches[2].Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $secret[$Matches[1]] = $value
    }
}
if (-not $secret['MONGODB_URI']) { throw 'MONGODB_URI missing in original team4c .env' }
# Task 8 variant: route the FRONTEND's MongoDB traffic through the local fault proxy (127.0.0.1:27018 -> 27017).
# The URI is rewritten in memory only and never printed; .env is not modified.
$redirected = [regex]::Replace($secret['MONGODB_URI'], '(localhost|127\.0\.0\.1)(:27017)?(?=[/?,]|$)', '127.0.0.1:27018')
if ($redirected -eq $secret['MONGODB_URI']) { throw 'could not redirect MONGODB_URI to the fault proxy' }
$secret['MONGODB_URI'] = $redirected
Write-Host 'frontend MongoDB traffic redirected to the fault proxy (value not shown)'
if (-not $secret['AUTH_SECRET']) {
    $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $secret['AUTH_SECRET'] = [Convert]::ToBase64String($bytes)
}

$Jwks = Join-Path $OutDir 'service-jwks.json'
$jwksOut = & $Py (Join-Path $Demo 'make_jwks.py') (Join-Path $Orig4C 'service-jwt-private-key.pem') `
    (Join-Path $Orig4C 'service-jwt-public-key.pem') $Kid $Issuer $Jwks 2>&1 | Select-Object -Last 1
if ("$jwksOut" -ne 'ok') { throw 'service JWT key pair check failed' }

$backendEnv = @{
    STORAGE_MODE = 'local'; QDRANT_LOCAL_PATH = 'data/qdrant'; DISTANCE_METRIC = 'Cosine'
    EMBEDDING_MODEL = $Embed; VECTOR_SIZE = "$Dims"; EMBED_API_URL = ''
    OLLAMA_URL = 'http://localhost:11434'; OLLAMA_MODEL = 'llama3:latest'; OLLAMA_ENABLED = 'true'
    OLLAMA_AUTO_START = 'false'; OLLAMA_AUTO_PULL = 'false'; OLLAMA_TIMEOUT_SECONDS = '300'
    OLLAMA_CONTEXT_TOKENS = '8192'; RAG_GENERATION_TIMEOUT_SECONDS = '300'
    SCORE_THRESHOLD_DEFAULT = '0.25'; LAYA_ENABLED = 'false'
    SERVICE_JWT_JWKS_FILE = $Jwks; SERVICE_JWT_ISSUER = $Issuer
    INGEST_ALLOWED_ORIGINS = $FrontendUrl; INGEST_DATA_DIR = 'data/ingest'
    INGEST_YOUTUBE_ENABLED = 'true'; MEDIA_MAX_BYTES = '52428800'
}
foreach ($k in $backendEnv.Keys) { Set-Item -Path "Env:\$k" -Value $backendEnv[$k] }
$beLog = Join-Path $OutDir 'backend.log'
$be = Start-Process -FilePath 'cmd.exe' -WorkingDirectory $Int -WindowStyle Hidden -PassThru `
    -ArgumentList '/c', "`"`"$Py`" -m uvicorn app.main:app --host 127.0.0.1 --port 8001 > `"$beLog`" 2>&1`""
$code = Wait-Http "$BackendUrl/api/v1/foundation" 180
foreach ($k in $backendEnv.Keys) { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
Write-Host "backend /api/v1/foundation -> $code"
if ($code -ne 200) { throw 'backend not ready' }

$env:MONGODB_URI = $secret['MONGODB_URI']; $env:AUTH_SECRET = $secret['AUTH_SECRET']
$env:AUTH_URL = $FrontendUrl; $env:AUTH_TRUST_HOST = 'true'; $env:STORAGE_PROVIDER = ''
$env:USE_MOCK_TEAM_A = 'false'; $env:TEAM_A_API_URL = $BackendUrl
$env:USE_MOCK_TEAM_B = 'false'; $env:TEAM_B_API_URL = $BackendUrl
$env:SERVICE_JWT_PRIVATE_KEY = Get-Content -Raw -LiteralPath (Join-Path $Orig4C 'service-jwt-private-key.pem')
$env:SERVICE_JWT_KID = $Kid; $env:SERVICE_JWT_ISSUER = $Issuer; $env:SERVICE_JWT_TTL_SECONDS = '300'
$env:TEAM_B_STREAM_DRAFTS = $Drafts
$feLog = Join-Path $OutDir 'frontend.log'
$fe = Start-Process -FilePath 'cmd.exe' -WorkingDirectory $Fe -WindowStyle Hidden -PassThru `
    -ArgumentList '/c', "`"npm run dev -- -p 3000 > `"$feLog`" 2>&1`""
foreach ($k in 'MONGODB_URI', 'AUTH_SECRET', 'SERVICE_JWT_PRIVATE_KEY', 'TEAM_B_STREAM_DRAFTS') { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
$secret = $null
@{ backend_cmd_pid = $be.Id; frontend_cmd_pid = $fe.Id; drafts = $Drafts } | ConvertTo-Json | Set-Content (Join-Path $OutDir 'pids.json')
$code = Wait-Http "$FrontendUrl/login" 300
Write-Host "4C /login -> $code (drafts=$Drafts)"
if ($code -ne 200) { throw 'frontend not ready' }

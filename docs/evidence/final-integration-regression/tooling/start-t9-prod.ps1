# Task 9 scratchpad copy of D:\Accion-Project\.work\demo\start-demo-prod.ps1 (the documented PRODUCTION-mode launcher).
# Same backend settings, same secret handling (MONGODB_URI/AUTH_SECRET read from the original team4c\.env into
# THIS process only, never printed; backend gets only a public JWKS), same `next build --webpack` + `next start`.
# Differences (so that nothing under .work is written):
#   - logs, JWKS, pids and the production copy go to -OutDir / -ProdDir (scratchpad), not .work
#   - `next start` is bound to 127.0.0.1 (-H) instead of all interfaces (task requirement: localhost binding)
#   - -SkipBuild reuses an existing production build in -ProdDir (restart without rebuilding)
#   - -MongoProxy routes the FRONTEND's MongoDB traffic through the local fault proxy 127.0.0.1:27018 (Task 8 tooling)
#   - -RelaxIpLimits sets AUTH_SIGNUP_IP_LIMIT/AUTH_LOGIN_IP_LIMIT=200 in the frontend process env only (Task 8 stack5)
#   - e2e_demo.py is run separately by the caller (with --pdf-out in the scratchpad)
param(
    [Parameter(Mandatory)][string]$OutDir,
    [Parameter(Mandatory)][string]$ProdDir,
    [switch]$SkipBuild, [switch]$MongoProxy, [switch]$RelaxIpLimits, [switch]$BackendOnlyRestart
)
$ErrorActionPreference = 'Stop'
$Root  = 'D:\Accion-Project'
$Int   = Join-Path $Root 'integration'
$Fe    = Join-Path $Int 'team4c'
$Orig4C = Join-Path $Root 'team4c'
$Demo  = Join-Path $Root '.work\demo'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$Summary = Join-Path $OutDir 'launch.md'
$Py = Join-Path $Int '.venv\Scripts\python.exe'
$Kid = 'educopilot-demo-1'; $Issuer = 'educopilot-4c-demo'
$BackendUrl = 'http://127.0.0.1:8001'; $FrontendUrl = 'http://localhost:3000'
function Note([string]$t) { $l = "$(Get-Date -Format 'HH:mm:ss') $t"; Write-Host $l; Add-Content -Path $Summary -Value "- $l" }
function Wait-Http([string]$url, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 10 -MaximumRedirection 0 -ErrorAction Stop; return [int]$r.StatusCode }
        catch { $resp = $_.Exception.Response; if ($resp -ne $null) { return [int]$resp.StatusCode } }
        Start-Sleep -Seconds 3
    }
    return 0
}
Set-Content -Path $Summary -Value "# Task 9 production launch $(Get-Date -Format o)`nflags: SkipBuild=$SkipBuild MongoProxy=$MongoProxy RelaxIpLimits=$RelaxIpLimits`n"

foreach ($port in 8001, 3000) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw "port $port already in use" }
}
$models = @((Invoke-RestMethod -Uri 'http://localhost:11434/api/tags' -TimeoutSec 10).models | ForEach-Object { $_.name })
if ($models -notcontains 'llama3:latest') { throw 'llama3:latest missing' }
$Embed = 'llama3:latest'
foreach ($m in @('all-minilm:latest', 'all-minilm')) { if ($models -contains $m) { $Embed = 'all-minilm' } }
$probe = Invoke-RestMethod -Uri 'http://localhost:11434/api/embed' -Method Post -ContentType 'application/json' `
    -Body (@{ model = $Embed; input = @('embedding probe') } | ConvertTo-Json) -TimeoutSec 300
$Dims = @($probe.embeddings[0]).Count
Note "embedding model: $Embed ($Dims dims); answer model llama3:latest"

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
if ($MongoProxy) {
    $redirected = [regex]::Replace($secret['MONGODB_URI'], '(localhost|127\.0\.0\.1)(:27017)?(?=[/?,]|$)', '127.0.0.1:27018')
    if ($redirected -eq $secret['MONGODB_URI']) { throw 'could not redirect MONGODB_URI to the fault proxy' }
    $secret['MONGODB_URI'] = $redirected
    Note 'frontend MongoDB traffic redirected to the fault proxy 127.0.0.1:27018 (value not shown)'
}
if (-not $secret['AUTH_SECRET']) {
    $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $secret['AUTH_SECRET'] = [Convert]::ToBase64String($bytes)
    Note 'AUTH_SECRET not in original .env: random per-run secret'
} else { Note 'AUTH_SECRET found in original team4c\.env (not shown)' }

$Jwks = Join-Path $OutDir 'service-jwks.json'
$ErrorActionPreference = 'Continue'
$jwksOut = & $Py (Join-Path $Demo 'make_jwks.py') (Join-Path $Orig4C 'service-jwt-private-key.pem') `
    (Join-Path $Orig4C 'service-jwt-public-key.pem') $Kid $Issuer $Jwks 2>&1 | Select-Object -Last 1
$ErrorActionPreference = 'Stop'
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
Note "backend /api/v1/foundation -> $code"
foreach ($k in $backendEnv.Keys) { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
if ($code -ne 200) { throw 'backend did not become ready' }

$env:MONGODB_URI = $secret['MONGODB_URI']
$env:AUTH_SECRET = $secret['AUTH_SECRET']
$env:AUTH_URL = $FrontendUrl
$env:AUTH_TRUST_HOST = 'true'
$env:STORAGE_PROVIDER = ''
$env:USE_MOCK_TEAM_A = 'false'; $env:TEAM_A_API_URL = $BackendUrl
$env:USE_MOCK_TEAM_B = 'false'; $env:TEAM_B_API_URL = $BackendUrl
$env:SERVICE_JWT_PRIVATE_KEY = Get-Content -Raw -LiteralPath (Join-Path $Orig4C 'service-jwt-private-key.pem')
$env:SERVICE_JWT_KID = $Kid
$env:SERVICE_JWT_ISSUER = $Issuer
$env:SERVICE_JWT_TTL_SECONDS = '300'
if ($RelaxIpLimits) { $env:AUTH_SIGNUP_IP_LIMIT = '200'; $env:AUTH_LOGIN_IP_LIMIT = '200'; Note 'AUTH_SIGNUP_IP_LIMIT/AUTH_LOGIN_IP_LIMIT=200 (process env only; per-email limits default)' }

if (-not $SkipBuild) {
    if (Test-Path -LiteralPath $ProdDir) { throw "ProdDir exists; use -SkipBuild or a new directory" }
    New-Item -ItemType Directory -Force -Path $ProdDir | Out-Null
    robocopy $Fe $ProdDir /E /XD node_modules .next .local-uploads test-results /XF tsconfig.tsbuildinfo /NFL /NDL /NJH /NJS /NP | Out-Null
    cmd /c "mklink /J `"$ProdDir\node_modules`" `"$Fe\node_modules`"" | Out-Null
    cmd /c "mklink /J `"$ProdDir\.local-uploads`" `"$Fe\.local-uploads`"" | Out-Null
    Note "production copy: $ProdDir (node_modules, .local-uploads junctioned to integration\team4c)"
    $buildLog = Join-Path $OutDir 'frontend-build.log'
    $t0 = Get-Date
    $ErrorActionPreference = 'Continue'
    Push-Location $ProdDir
    cmd /c "npx next build --webpack > `"$buildLog`" 2>&1"
    $buildExit = $LASTEXITCODE
    Pop-Location
    $ErrorActionPreference = 'Stop'
    Note ("next build --webpack exit $buildExit in {0:N0} s" -f ((Get-Date) - $t0).TotalSeconds)
    if ($buildExit -ne 0) {
        foreach ($k in 'MONGODB_URI', 'AUTH_SECRET', 'SERVICE_JWT_PRIVATE_KEY') { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
        throw 'production build failed'
    }
}
$feLog = Join-Path $OutDir 'frontend.log'
$fe = Start-Process -FilePath 'cmd.exe' -WorkingDirectory $ProdDir -WindowStyle Hidden -PassThru `
    -ArgumentList '/c', "`"npx next start -p 3000 -H 127.0.0.1 > `"$feLog`" 2>&1`""
foreach ($k in 'MONGODB_URI', 'AUTH_SECRET', 'SERVICE_JWT_PRIVATE_KEY', 'AUTH_SIGNUP_IP_LIMIT', 'AUTH_LOGIN_IP_LIMIT') { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
$secret = $null
@{ backend_cmd_pid = $be.Id; frontend_cmd_pid = $fe.Id } | ConvertTo-Json | Set-Content (Join-Path $OutDir 'pids.json')
$code = Wait-Http "$FrontendUrl/login" 300
Note "next start /login -> $code"
if ($code -ne 200) { throw 'frontend did not become ready' }
Note 'READY'

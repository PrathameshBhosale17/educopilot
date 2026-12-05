# Task 9 — starts a SECOND Team 4C production instance (next start, same build, same AUTH_SECRET/MongoDB/backend)
# on 127.0.0.1:<Port>, to test multi-instance session revocation. Secret handling identical to start-t9-prod.ps1
# (read from the original team4c\.env into this process only, never printed). Nothing under .work is written.
param([Parameter(Mandatory)][string]$OutDir, [Parameter(Mandatory)][string]$ProdDir, [int]$Port = 3001, [switch]$MongoProxy)
$ErrorActionPreference = 'Stop'
$Orig4C = 'D:\Accion-Project\team4c'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$secret = @{}
foreach ($line in Get-Content -LiteralPath (Join-Path $Orig4C '.env')) {
    if ($line -match '^\s*(MONGODB_URI|AUTH_SECRET)\s*=\s*(.*)$') {
        $value = $Matches[2].Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) { $value = $value.Substring(1, $value.Length - 2) }
        $secret[$Matches[1]] = $value
    }
}
if ($MongoProxy) {
    $r = [regex]::Replace($secret['MONGODB_URI'], '(localhost|127\.0\.0\.1)(:27017)?(?=[/?,]|$)', '127.0.0.1:27018')
    if ($r -eq $secret['MONGODB_URI']) { throw 'could not redirect MONGODB_URI' }
    $secret['MONGODB_URI'] = $r
}
$env:MONGODB_URI = $secret['MONGODB_URI']; $env:AUTH_SECRET = $secret['AUTH_SECRET']
$env:AUTH_URL = "http://localhost:$Port"; $env:AUTH_TRUST_HOST = 'true'; $env:STORAGE_PROVIDER = ''
$env:USE_MOCK_TEAM_A = 'false'; $env:TEAM_A_API_URL = 'http://127.0.0.1:8001'
$env:USE_MOCK_TEAM_B = 'false'; $env:TEAM_B_API_URL = 'http://127.0.0.1:8001'
$env:SERVICE_JWT_PRIVATE_KEY = Get-Content -Raw -LiteralPath (Join-Path $Orig4C 'service-jwt-private-key.pem')
$env:SERVICE_JWT_KID = 'educopilot-demo-1'; $env:SERVICE_JWT_ISSUER = 'educopilot-4c-demo'; $env:SERVICE_JWT_TTL_SECONDS = '300'
$env:AUTH_SIGNUP_IP_LIMIT = '200'; $env:AUTH_LOGIN_IP_LIMIT = '200'
$log = Join-Path $OutDir "frontend-$Port.log"
$fe = Start-Process -FilePath 'cmd.exe' -WorkingDirectory $ProdDir -WindowStyle Hidden -PassThru `
    -ArgumentList '/c', "`"npx next start -p $Port -H 127.0.0.1 > `"$log`" 2>&1`""
foreach ($k in 'MONGODB_URI', 'AUTH_SECRET', 'SERVICE_JWT_PRIVATE_KEY') { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
$secret = $null
@{ frontend_cmd_pid = $fe.Id } | ConvertTo-Json | Set-Content (Join-Path $OutDir "pids-$Port.json")
for ($i = 0; $i -lt 60; $i++) {
    try { $c = (Invoke-WebRequest -Uri "http://127.0.0.1:$Port/login" -UseBasicParsing -TimeoutSec 5).StatusCode; if ($c -eq 200) { Write-Host "READY $Port"; exit 0 } } catch {}
    Start-Sleep -Seconds 2
}
throw "instance $Port did not start"

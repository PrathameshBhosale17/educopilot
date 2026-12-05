param([Parameter(Mandatory)][string]$OutDir)
# Stops exactly the two process trees start-verify.ps1 recorded.
$pids = Get-Content -Raw (Join-Path $OutDir 'pids.json') | ConvertFrom-Json
foreach ($p in @($pids.frontend_cmd_pid, $pids.backend_cmd_pid)) {
    & taskkill.exe /PID $p /T /F 2>$null | Out-Null
}
Start-Sleep -Seconds 2
foreach ($port in 3000, 8001) {
    $listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($listen) { Write-Host "port $port still listening (pid $($listen.OwningProcess))" } else { Write-Host "port $port free" }
}

# Stops servers started by start-t9-prod.ps1 (same logic as .work\demo\stop-demo.ps1, own pids file).
param([Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Continue'
$pids = Join-Path $OutDir 'pids.json'
if (Test-Path -LiteralPath $pids) {
    $p = Get-Content -Raw -LiteralPath $pids | ConvertFrom-Json
    foreach ($id in @($p.backend_cmd_pid, $p.frontend_cmd_pid)) { if ($id) { taskkill /T /F /PID $id 2>$null | Out-Null } }
}
foreach ($port in 8001, 3000) {
    foreach ($line in (netstat -ano -p TCP)) {
        if ($line -match "^\s*TCP\s+\S+:$port\s+\S+\s+LISTENING\s+(\d+)\s*$") {
            $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($Matches[1])"
            if ($proc.CommandLine -match 'uvicorn app\.main:app|next') { taskkill /T /F /PID $Matches[1] 2>$null | Out-Null }
        }
    }
}
Write-Host 'stopped'

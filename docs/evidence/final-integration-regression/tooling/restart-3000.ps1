param([Parameter(Mandatory)][string]$OutDir)
$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'next start -p 3000' }
foreach ($x in $p) { taskkill /T /F /PID $x.ProcessId 2>$null | Out-Null }
Start-Sleep 2
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-t9-fe2.ps1') -OutDir $OutDir -ProdDir 'D:\t9prod\team4c-final' -Port 3000 -MongoProxy

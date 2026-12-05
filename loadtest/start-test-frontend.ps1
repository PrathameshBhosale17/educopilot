# Builds and starts an ISOLATED production copy of the Next.js frontend for load testing (port 3100).
# - Separate MongoDB database (educopilot_loadtest): real accounts and conversations are never touched.
# - Talks to the isolated test backend on port 8101.
# - Sign-up/login rate limits are disabled ONLY for this test instance, as team4c/.env.example documents
#   for automated runs (many synthetic accounts from one machine). The chat rate limit (20/min/user)
#   is left at its default so it can be measured.
# Secrets (AUTH_SECRET, service-token key) are read from team4c/.env.local as usual and never printed.
# Usage:  powershell -ExecutionPolicy Bypass -File loadtest\start-test-frontend.ps1 [-SkipBuild]
param([switch]$SkipBuild)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location "$root\team4c"
$env:MONGODB_URI = "mongodb://127.0.0.1:27017/educopilot_loadtest"
$env:AUTH_URL = "http://localhost:3100"
$env:TEAM_A_API_URL = "http://127.0.0.1:8101"
$env:TEAM_B_API_URL = "http://127.0.0.1:8101"
$env:USE_MOCK_TEAM_A = "false"
$env:USE_MOCK_TEAM_B = "false"
$env:AUTH_SIGNUP_IP_LIMIT = "0"
$env:AUTH_SIGNUP_GLOBAL_LIMIT = "0"
$env:AUTH_SIGNUP_EMAIL_LIMIT = "0"
$env:AUTH_LOGIN_IP_LIMIT = "0"
$env:AUTH_LOGIN_GLOBAL_LIMIT = "0"
$env:AUTH_LOGIN_EMAIL_LIMIT = "0"
npx tsx scripts/ensure-indexes.ts
if (-not $SkipBuild) { npx next build }
npx next start --hostname 127.0.0.1 -p 3100

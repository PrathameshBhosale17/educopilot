# Task 9 production launch 2026-11-19T17:32:47.4243276+05:30
flags: SkipBuild=True MongoProxy=True RelaxIpLimits=True

- 17:32:51 embedding model: all-minilm (384 dims); answer model llama3:latest
- 17:32:51 frontend MongoDB traffic redirected to the fault proxy 127.0.0.1:27018 (value not shown)
- 17:32:51 AUTH_SECRET found in original team4c\.env (not shown)
- 17:32:57 backend /api/v1/foundation -> 200
- 17:32:57 AUTH_SIGNUP_IP_LIMIT/AUTH_LOGIN_IP_LIMIT=200 (process env only; per-email limits default)
- 17:33:00 next start /login -> 200
- 17:33:00 READY

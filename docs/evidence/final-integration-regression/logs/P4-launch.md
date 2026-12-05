# Task 9 production launch 2026-11-19T17:41:08.1066064+05:30
flags: SkipBuild=False MongoProxy=True RelaxIpLimits=True

- 17:41:13 embedding model: all-minilm (384 dims); answer model llama3:latest
- 17:41:13 frontend MongoDB traffic redirected to the fault proxy 127.0.0.1:27018 (value not shown)
- 17:41:13 AUTH_SECRET found in original team4c\.env (not shown)
- 17:41:19 backend /api/v1/foundation -> 200
- 17:41:19 AUTH_SIGNUP_IP_LIMIT/AUTH_LOGIN_IP_LIMIT=200 (process env only; per-email limits default)
- 17:41:19 production copy: D:\t9prod\team4c-final (node_modules, .local-uploads junctioned to integration\team4c)
- 17:41:50 next build --webpack exit 0 in 31 s
- 17:41:53 next start /login -> 200
- 17:41:53 READY

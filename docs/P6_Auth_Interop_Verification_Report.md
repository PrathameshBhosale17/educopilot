# P6 Authentication Interoperability Verification Report

| Item | Value |
|---|---|
| Project | EduCopilot — Team 4C integration with Team 4A/4B backend |
| Repository | `D:\Accion-Project\integration` |
| Branch | `integration/4c-contract` |
| Verification date | 2026-11-18 |
| Scope | Cross-language service-JWT interoperability (`tests/test_service_auth_interop.py`) |
| Outcome | **4 passed, 0 failed, 0 skipped** |

---

## 1. Project and Verification Overview

EduCopilot combines a TypeScript/Next.js application (Team 4C) with a Python FastAPI
retrieval and ingestion backend (Team 4A/4B). Team 4C calls the backend with short-lived
ES256 service JSON Web Tokens (JWTs). The backend verifies them against a JSON Web Key Set
(JWKS) that holds Team 4C's public key.

This report covers the verification of that authentication contract on 2026-11-18. It
followed a full backend pytest run earlier the same day (600 passed, 4 skipped, 0 failed),
where the four interoperability tests in `tests/test_service_auth_interop.py` were skipped
because their input files were not supplied. This verification supplied those inputs and ran
the four tests.

## 2. Purpose of the P6 Authentication Interoperability Verification

P6 is the project phase that introduced service-token authentication, canonical models and
safe error handling. Its interoperability tests check that:

- tokens minted by Team 4C's **actual** TypeScript signing code (`mintServiceJwt` in
  `team4c/lib/serviceJwt.ts`) are accepted by the **actual** Python verifier
  (`ServiceJwtVerifier` in `app/core/auth.py`);
- tampered, expired and unknown-key tokens are rejected;
- wrong-audience and replayed tokens are rejected;
- Team 4C's **real** public key file loads into the backend as a valid, single-key JWKS.

These checks run across two languages and two separate processes, so they need generated
input files. They are skipped in the normal test suite.

## 3. Verification Environment and Branch

| Item | Value |
|---|---|
| Operating system | Windows 11 |
| Python | 3.11.0 (`integration\.venv`) |
| pytest | 8.3.4 (plugins: anyio, hypothesis, asyncio, mock) |
| Node.js tooling | Existing `node` and `team4c\node_modules\.bin\tsx.cmd` |
| Branch | `integration/4c-contract` (confirmed before and after) |
| Dependencies | None installed or upgraded |

### Relationship to the original P6 script

The original P6 script (`D:\Accion-Project\.work\scripts\p6-auth-contract.ps1`) was
reviewed but **not executed**. It was a one-time script that applied changes. It requires a
clean Git working tree and a fixed source fingerprint. It also downloads and installs Python
packages and copies a reviewed payload over production files. Running it against the current
working tree would have stopped at its precondition checks or, if those were bypassed, would
have overwritten later work.

With approval, only the two input-producing steps of that script were reproduced, as
separate commands:

- step 4: the JWKS helper;
- step 5: the Team 4C token generator.

The four interoperability tests were then run directly. The full backend suite was **not**
run again as part of this verification.

## 4. JWKS Generation Procedure and Key-Pair Verification

**Command**

```
node D:\Accion-Project\.work\scripts\p6_team4c_jwks.js D:\Accion-Project\team4c D:\Accion-Project\.work\config\service-jwt
```

**Behaviour of the helper (as reviewed in its source)**

- It reads Team 4C's public key file `service-jwt-public-key.pem` and the key ID and issuer
  from Team 4C's `.env`. It does not modify either file.
- It reads Team 4C's private signing key **in memory only**, to confirm that it pairs with
  the public key file. The private key is never printed, logged, copied or written.
- It writes the output files only if the key pair matches.

**Output (status words only)**

| Check | Result |
|---|---|
| Team 4C `.env` present | true (`.env.local` not present) |
| `SERVICE_JWT_PRIVATE_KEY`, `SERVICE_JWT_KID`, `SERVICE_JWT_ISSUER`, `SERVICE_JWT_TTL_SECONDS` | all reported as `set` (values not shown) |
| Public key type | EC P-256 |
| Public key SPKI SHA-256 fingerprint | `063ac8d531fc5f3fd248465ea510629c56a761f4e0fd073a029d7e7a6c53c4b9` |
| Key-pair check (signing key vs public file) | **MATCH** |
| Exit code | **0** |

The helper replaced the two files in `.work\config\service-jwt` that the earlier P6 run on
2026-10-28 had produced, as expected. That directory is outside the integration repository.

## 5. Fresh Team 4C Interop Token Generation

**Command** (run in `D:\Accion-Project\integration\team4c`)

```
node_modules\.bin\tsx.cmd scripts\interop-generate-tokens.ts
```

The generator writes JSON to standard output. The output went directly into a new file and
was never printed to the terminal.

| Item | Result |
|---|---|
| Exit code | **0** (no standard-error output) |
| Output file | `D:\Accion-Project\.work\p6\interop-tokens-20261118-164238.json` (2474 bytes) |
| Previous token file | `interop-tokens-20261028-151152.json`, kept and not overwritten |
| JSON fields | `publicKeySpkiPem`, `kid`, `issuer`, `ingestToken`, `queryToken`, `modifiedIngestToken`, `expiredIngestToken`, `unknownKidIngestToken` |

The generator signs with Team 4C's real `mintServiceJwt` implementation and a **throwaway**
ES256 key pair created for this run. Only the public half of that key is in the file. The
tokens use the default lifetime of 300 seconds (`DEFAULT_SERVICE_JWT_TTL_SECONDS`), so
the file stops being usable shortly after generation.

## 6. Environment Variables Used

The three variables were set **only for the pytest process**. They were not exported to the
shell or written to any `.env` file.

| Variable | Value |
|---|---|
| `INTEROP_TOKENS_FILE` | `D:\Accion-Project\.work\p6\interop-tokens-20261118-164238.json` |
| `TEAM4C_JWKS_FILE` | `D:\Accion-Project\.work\config\service-jwt\team4c-jwks.json` |
| `TEAM4C_SERVICE_JWT_ISSUER` | Read at run time from the `SERVICE_JWT_ISSUER` line of `D:\Accion-Project\.work\config\service-jwt\backend-service-jwt.env` (value not recorded here) |

## 7. Exact pytest Command

Run from `D:\Accion-Project\integration`:

```
.venv/Scripts/python.exe -m pytest -rA -p no:cacheprovider tests/test_service_auth_interop.py
```

`-p no:cacheprovider` stops pytest from writing a `.pytest_cache` directory into the
repository.

## 8. Results of the Four Tests

| # | Test | What it verifies | Result |
|---|---|---|---|
| 1 | `test_tokens_minted_by_4c_verify` | An ingest token (audience `team4a-ingestion`) and a query token (audience `team4b-query`) minted by Team 4C verify successfully, with the expected workspace, subject and scope claims. | **PASSED** |
| 2 | `test_bad_4c_tokens_are_rejected` | A token with a modified signature, an already-expired token and a token signed by an unknown key are each rejected with HTTP 401. | **PASSED** |
| 3 | `test_4c_token_wrong_audience_and_replay` | A valid ingest token presented to the query audience is rejected with HTTP 403. It is accepted once for its correct audience, and a second use is rejected with HTTP 401 (replay protection). | **PASSED** |
| 4 | `test_team4c_real_public_key_loads` | The JWKS built from Team 4C's real public key loads with exactly one key, the issuer is configured, and the verifier exposes the expected key ID. | **PASSED** |

The run logged these `WARNING app.auth` messages. They are the expected rejection messages
for the negative test cases:

- `invalid token (InvalidSignatureError)`
- `invalid token (ExpiredSignatureError)`
- `unknown or missing kid`
- `wrong audience`
- `token already used`

## 9. Final Results

| Metric | Value |
|---|---|
| Collected | 4 |
| Passed | **4** |
| Failed | **0** |
| Skipped | **0** |
| Errors | 0 |
| Duration | 2.05 s |
| Exit code | 0 |

All four interoperability tests that were skipped in the full-suite run passed.

## 10. Initial Shell Quoting Error and Successful Rerun

The first pytest invocation **did not produce a valid result** because of a quoting mistake in
the shell command used to run it. The value given to `INTEROP_TOKENS_FILE` contained an
unexpanded command-substitution string instead of the file path.

| Attempt | Outcome | Cause |
|---|---|---|
| First invocation (invalid) | 1 passed, 3 errors, exit code 1 | The three token-based tests errored during fixture setup with `OSError: [Errno 22] Invalid argument`, because the token-file path was malformed. Only `test_team4c_real_public_key_loads`, which does not use that variable, ran and passed. |
| Rerun at 16:43:08 (valid) | **4 passed**, exit code 0 | Same command and same files, with the token path given literally. |

The errors happened before any code under test ran, so they say nothing about the
authentication implementation. The tokens had been minted at 16:42:38 with a 300-second
lifetime, so the same token file was still valid for the rerun. No new tokens were needed.
Section 8 and Section 9 report only the valid rerun.

## 11. Security Checks — No Private Key Material Exposed

- The JWKS helper printed only `set` / `NOT set` status words, the public key fingerprint
  and the result line. No key ID, issuer, private key or other secret value appeared in the
  terminal.
- `team4c-jwks.json` contains one key with only the public fields
  `alg, crv, kid, kty, use, x, y`. It has no private `d` component.
- A search of both files in `.work\config\service-jwt` for `PRIVATE KEY` or a JSON `"d":`
  field found **0** matches in each file.
- The issuer line in `backend-service-jwt.env` was checked with its value masked.
- A check of the new token file found no `PRIVATE` key material. Its tokens were never
  printed.
- This report contains no keys, tokens, credentials or secret values.

## 12. Integration Repository Unchanged — Git Status and SHA-256 Verification

A baseline was recorded before the earlier full-suite run on the same day:

- the `git status --porcelain` output;
- the SHA-256 hash of every tracked and untracked (non-ignored) file outside `.venv`,
  307 files in total.

After this verification:

| Check | Result |
|---|---|
| Branch | `integration/4c-contract` (unchanged) |
| `git status --porcelain` vs baseline | Identical |
| SHA-256 of all 307 files vs baseline | Identical |

No file in the integration repository was created, modified or deleted by the verification
steps. Nothing was staged, committed, pushed, reset, stashed or cleaned. This report is the
only file added to the repository afterwards.

## 13. Team 4AB Original Code Untouched

| Check | Result |
|---|---|
| `D:\Accion-Project\team4ab` HEAD | `2ae4ae23e120d161cc58e6461ecd0dbda71cbdcd`, the commit the P6 script expects |
| `D:\Accion-Project\team4ab` working tree | Clean (0 entries in `git status --porcelain`) |
| Original Team 4C `.env` and `service-jwt-public-key.pem` | SHA-256 unchanged before and after |

## 14. Generated External Files

All generated files are outside the integration repository, under `D:\Accion-Project\.work`:

| File | Content |
|---|---|
| `D:\Accion-Project\.work\config\service-jwt\team4c-jwks.json` | Public JWKS (one EC P-256 key) |
| `D:\Accion-Project\.work\config\service-jwt\backend-service-jwt.env` | `SERVICE_JWT_JWKS_FILE` path and `SERVICE_JWT_ISSUER` (public values) |
| `D:\Accion-Project\.work\p6\interop-tokens-20261118-164238.json` | Throwaway public key and short-lived test tokens |

## 15. Scope and Limitations

- **Not the original P6 script.** Only the JWKS helper and the token generator from it were
  reproduced, as separate commands. The script's dependency installation, payload copy,
  verdict calculation and log output were not run.
- **Full backend suite not rerun.** The most recent full-suite result is from the earlier run
  the same day (600 passed, 4 skipped). This verification ran only the four interoperability
  tests.
- **Tests 1–3 use a throwaway key.** They prove that the Team 4C signing code and the Python
  verifier agree, not that Team 4C's production key is used for signing. Test 4 and the
  key-pair `MATCH` check separately confirm that Team 4C's real public key is valid and pairs
  with its configured signing key.
- **Verifier tested in isolation.** The tests exercise `ServiceJwtVerifier` and `load_jwks`
  directly. No running services, HTTP endpoints or network calls were involved.
- **Point-in-time result.** The token file expires within minutes of generation. To repeat
  the verification, new tokens must be generated.

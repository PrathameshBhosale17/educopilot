# Evidence publication sanitisation (2026-11-19)

This evidence set was prepared for publication to the shared Team 4AB repository
(`Bhojraj-D/Accion-Labs-4B`, branch `feature/team4c-integration`). The changes below were applied
before publishing. The pre-sanitisation originals are kept locally by Team 4C and are not published.

## 1. Local user-profile paths replaced

The Windows user-profile prefix of the machine that produced the evidence was replaced with the
placeholder `<USER_HOME>` in 53 evidence and report files (201 occurrences). Both the backslash form
and the forward-slash form were handled. The rest of each path was left unchanged, as were all other
bytes, the encoding and the line endings.

The temporary per-run scratch directory under the user profile was then replaced as a whole with the
placeholder `<SCRATCH>` (194 occurrences in 52 files). The rest of each path below the scratch directory
(for example `<SCRATCH>\task5\e2e`) was left unchanged.

The tooling scripts under `docs/evidence/*/tooling/` point at temporary scratch directories that only
existed during each verification run. They are kept as a record of how the evidence was produced, not
as runnable scripts.

## 1a. Evaluation wording

The reviewer label in `ai-quality-benchmark/baseline-run1/human_review.json` and the matching
limitation in the Team 4AB handover document now say "AI-assisted manual evaluation". The disclosure is
unchanged in substance: the manual verdicts were made by an AI evaluation agent, not by a human
reviewer, and they need confirmation by Team 4C and Team 4AB. No verdict, stage, note or score was
changed.

## 2. Checksums updated

Every SHA-256 reference to a sanitised file was updated to the new hash: the `meta/SHA256SUMS.txt`
files, `history-restoration/SHA256SUMS.txt` and `history-restoration/MANIFEST.md`. All five
`SHA256SUMS.txt` files verify cleanly against the published files.

`*/meta/changed-file-hashes*.txt` are point-in-time hashes of application source files at the end
of the relevant phase. They were left unchanged on purpose, and the source files have changed since
in later phases.

## 3. Withheld files

| File | Reason |
|---|---|
| `history-restoration/failed-attempts/attempt-4-sidebar-selector/trace.zip` | Playwright browser-session trace (cookie values already redacted). Withheld as a precaution. |
| `history-restoration/failed-attempts/attempt-5-reload-assumption/trace.zip` | Same as above |

The original checksum lines for these traces are recorded in `history-restoration/MANIFEST.md`
under "Publication note".

## 4. Scan results at publication

The published files were scanned and none of the following were found: API keys or provider tokens,
JWTs, private keys, MongoDB connection strings, bearer headers, cookie or session-token values, signed
URLs, real email addresses, or local user-profile paths. All email addresses in the evidence are
synthetic test accounts (`@example.com`, `@example.test`, `@x.com`).

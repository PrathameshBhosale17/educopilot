# History-Restoration Browser Verification — Evidence Manifest

Backup of the browser verification evidence for the Team 4C conversation-history restoration fix. See
`docs/Team4C_History_Restoration_Verification_Report.md` for the full report.

| Item | Detail |
|---|---|
| Source | `<SCRATCH>\verify\` (left in place; nothing moved or deleted) |
| Copied | 19 November 2026, with `cp -p` (timestamps preserved) |
| Files | 37 evidence files, plus `SHA256SUMS.txt` and this manifest |
| Verification | Each copy's SHA-256 was compared with its source file: 37/37 identical. `sha256sum -c SHA256SUMS.txt` passes for all 37 |

## Layout

| Folder | Contents |
|---|---|
| `drafts-on/` | **Passing** run with `TEAM_B_STREAM_DRAFTS=true` (source `run-drafts-true-rerun2`): screenshots `01`–`04`, `results.json`, `conversation-messages.json`, `playwright.txt` (1 passed). `server-logs/` holds the drafts-ON server session logs, which cover all drafts-ON attempts |
| `drafts-off/` | **Passing** run with `TEAM_B_STREAM_DRAFTS=false` (source `run-drafts-false`): same files, plus that session's server logs |
| `failed-attempts/attempt-4-sidebar-selector/` | **Failed** attempt 4 (test-selector bug, 10-minute timeout): output, page snapshot at failure, Playwright trace, screenshots `01`–`02` |
| `failed-attempts/attempt-5-reload-assumption/` | **Failed** attempt 5 (test assumed a reload reopens the last conversation): output, page snapshot, trace, screenshots `01`–`03` |
| `tooling/` | Launcher, stopper and Playwright config used for the runs (they read secrets from `.env` at run time and contain none) |
| `meta/` | Git status snapshots and the SHA-256 records of the changed source files |

Not backed up, because no files exist for them: failed attempt 1 (its only record is the `MissingCSRF` stack
trace in `drafts-on/server-logs/frontend.log`), attempt 2 (config error, console output only) and attempt 3
(its folder was overwritten by attempt 4). Deliberately not copied: `pids.json`, `service-jwks.json` (public
key) and Playwright's `.last-run.json`.

## Sensitive content

- **`failed-attempts/*/trace.zip`** originally contained Auth.js session cookies (`authjs.session-token`) and the
  fixed dev-only e2e password (`tests/e2e/helpers.ts`) for throwaway `@example.test` accounts on the local dev
  server. Playwright traces record network headers and typed input.
- **`*/server-logs/frontend.log`** originally contained signed capability tokens in local PDF-storage URLs
  (`/api/local-storage/...?capability=...`).
- A scan found no MongoDB URI, `AUTH_SECRET` or private key in any copied text file.
- **Current state:** the project copies of these four files have been sanitized (see Sanitization below). The
  unsanitized originals exist only in the private verified backup.
- Recommendation: keep the traces out of version control, or delete them once they are no longer needed.

## Sanitization (19 November 2026, Task 3)

The four files below were sanitized in place. The rows for them in the Files table, and `SHA256SUMS.txt`, now give
the sanitized sizes and hashes.

| File | What was redacted |
|---|---|
| `failed-attempts/attempt-4-sidebar-selector/trace.zip` | `authjs.session-token` and `authjs.csrf-token` cookie values, plus the CSRF token in the `/api/auth/csrf` response and sign-in form body → `<REDACTED>`; the e2e password in typed-input actions, the sign-in request bodies and the `helpers.ts` source snapshot → `<REDACTED-E2E-PASSWORD>`; anonymous YouTube visitor cookie values (network log only) → `<REDACTED>` |
| `failed-attempts/attempt-5-reload-assumption/trace.zip` | Same as attempt 4 |
| `drafts-on/server-logs/frontend.log` | 4 signed capability query values → `capability=<REDACTED-expired>` (the tokens had expired; 10-minute lifetime) |
| `drafts-off/server-logs/frontend.log` | 1 signed capability query value → `capability=<REDACTED-expired>` |

- Only those exact values were replaced. In each trace the entry list and order are unchanged and every other entry
  is byte-identical (attempt 4: 7 of 499 entries changed; attempt 5: 7 of 858). Screenshots, DOM snapshots, the
  action timeline and the network log are kept. Both traces were opened in the Playwright 1.62.1 trace viewer:
  same action, network-request and snapshot results as the originals.
- In the logs only the token text changed. URLs, file and workspace IDs, timestamps, status codes and timings remain.
- The unsanitized originals are kept in the private verified backup
  `D:\Accion-Project\backups\integration-backup-20261119-005218\docs\evidence\history-restoration\`, whose own
  `SHA256SUMS.txt` still matches them. That backup still contains the sensitive values, so keep it private.
- **Historical reference only, not the current files:** hash prefixes of the original *unsanitized* versions
  (they match the backup copies): attempt-4 `trace.zip` `c89acb8f…`, attempt-5 `trace.zip` `7bce6d11…`,
  drafts-on `frontend.log` `1c76b5b1…`, drafts-off `frontend.log` `81e542b5…`. The **current sanitized** sizes and
  full hashes are the rows marked "(sanitized)" in the Files table below, and in `SHA256SUMS.txt`.

## Files

| File | Bytes | Source (relative to the scratchpad `verify\` folder) | SHA-256 |
|---|---|---|---|
| `drafts-off/conversation-messages.json` | 1,814 | `run-drafts-false/evidence/conversation-messages.json` | `2f6f2dea221ae97e7090581c4cb30d9c236a6ce94fbe6036937778120c549422` |
| `drafts-off/playwright.txt` | 262 | `run-drafts-false/playwright.txt` | `f34b75151ae322dce3bcd16541d90834b780c097715b2adc0ef97abdb01733a4` |
| `drafts-off/results.json` | 3,889 | `run-drafts-false/evidence/results.json` | `4017462c7ac67d565e345a90f68a4c6b08efa81662d3a9d1492cceace772ce5c` |
| `drafts-off/screenshots/01-restored-ready.png` | 81,016 | `run-drafts-false/evidence/01-restored-ready.png` | `b36493a9e19a1884459dc17241b53ecf69f973bf21345dbd15d528c5a4d7192a` |
| `drafts-off/screenshots/02-answer-with-question.png` | 99,650 | `run-drafts-false/evidence/02-answer-with-question.png` | `f6e496d78947f91bf8ea1b973ebb12617b744989152fdc19e5bfdac696469ba9` |
| `drafts-off/screenshots/03-returned-via-sidebar.png` | 99,787 | `run-drafts-false/evidence/03-returned-via-sidebar.png` | `2249b9df0c2ab29ab1163270b6deae12ed6c574e9c72224ee9ab8fe36698a734` |
| `drafts-off/screenshots/04-after-reload.png` | 99,787 | `run-drafts-false/evidence/04-after-reload.png` | `2249b9df0c2ab29ab1163270b6deae12ed6c574e9c72224ee9ab8fe36698a734` |
| `drafts-off/server-logs/backend.log` | 461 | `run-drafts-false/backend.log` | `04b600f746ddb473fd8acd6c1c76ef1c48c3a6ac53eea321de60fb81aa4ded1a` |
| `drafts-off/server-logs/frontend.log` (sanitized) | 9,341 | `run-drafts-false/frontend.log` | `799f40fcd9333795915eafc502c944fa1832cb08f4fb65e7075f70710b82700f` |
| `drafts-on/conversation-messages.json` | 1,814 | `run-drafts-true-rerun2/evidence/conversation-messages.json` | `a4581ba1b0f180f55c4304ac5f9472f720c3bd3428e71e8b54fc98824d9a1264` |
| `drafts-on/playwright.txt` | 262 | `run-drafts-true-rerun2/playwright.txt` | `c12f7d7cd3bb8ecdae538b44ad8eb60b455f947543b76b2d75c54cc9ede8ccab` |
| `drafts-on/results.json` | 3,882 | `run-drafts-true-rerun2/evidence/results.json` | `23326533806e9b1813f1503e219ef6c1f5622b5375ebd7ababead8ebf403e1d3` |
| `drafts-on/screenshots/01-restored-ready.png` | 81,028 | `run-drafts-true-rerun2/evidence/01-restored-ready.png` | `b5093fcb932704e1eb804494324abf7e80291cb2d68dd7f553187fb47d8b2522` |
| `drafts-on/screenshots/02-answer-with-question.png` | 99,766 | `run-drafts-true-rerun2/evidence/02-answer-with-question.png` | `eaaf3ad7948874f68390875ebf720c9cdea89ecd79f16d2f4fc678e260356030` |
| `drafts-on/screenshots/03-returned-via-sidebar.png` | 100,007 | `run-drafts-true-rerun2/evidence/03-returned-via-sidebar.png` | `c367aa024cd8fd432b238f8cf348a826c6de00e82343daa7e562396b22bf3371` |
| `drafts-on/screenshots/04-after-reload.png` | 100,007 | `run-drafts-true-rerun2/evidence/04-after-reload.png` | `c367aa024cd8fd432b238f8cf348a826c6de00e82343daa7e562396b22bf3371` |
| `drafts-on/server-logs/backend.log` | 1,112 | `run-drafts-true/backend.log` | `c984775e57f4f0650abc94f260aadb52f66c87e22fd3833b9ead5f385ecd233a` |
| `drafts-on/server-logs/frontend.log` (sanitized) | 33,289 | `run-drafts-true/frontend.log` | `bfa9e1f65787e6ad8f88d56e475e4d2f371473d31d0f7d850813305806579457` |
| `failed-attempts/attempt-4-sidebar-selector/error-context.md` | 15,328 | `run-drafts-true/pw-output/history-restoration-Conver-6dede-the-sent-message-and-answer-chromium/error-context.md` | `925dbbcfcb31501c74211c18310f1e58ff44700188397800d5ea5eacb70e9a84` |
| `failed-attempts/attempt-4-sidebar-selector/playwright.txt` | 2,834 | `run-drafts-true/playwright.txt` | `7375741a5b5f142c43a3f85f47656e071995a7b7def751e661b45152ae2b1289` |
| `failed-attempts/attempt-4-sidebar-selector/screenshots/01-restored-ready.png` | 81,090 | `run-drafts-true/evidence/01-restored-ready.png` | `b7eb136872973fe9a4e16c8688aec6aa9ff323940dba0e1b8a30dc349c9ee7b8` |
| `failed-attempts/attempt-4-sidebar-selector/screenshots/02-answer-with-question.png` | 101,354 | `run-drafts-true/evidence/02-answer-with-question.png` | `6b00a9a553b4578ba55e38c9eb616ecc6f4f8099ded2ae6db3e7f7456a2e6e64` |
| `failed-attempts/attempt-4-sidebar-selector/trace.zip` (sanitized) | 10,351,642 | `run-drafts-true/pw-output/history-restoration-Conver-6dede-the-sent-message-and-answer-chromium/trace.zip` | `f5eb6dc85b2965b25f3817475c83bcd69599c9c2d5c9870deed0d9210ffde599` |
| `failed-attempts/attempt-5-reload-assumption/error-context.md` | 11,001 | `run-drafts-true-rerun/pw-output/history-restoration-Conver-6dede-the-sent-message-and-answer-chromium/error-context.md` | `0459cc7fef069bb60fdeefa8b09eecd3006d735bed516c9a3e3dd99e4aea7f77` |
| `failed-attempts/attempt-5-reload-assumption/playwright.txt` | 2,916 | `run-drafts-true-rerun/playwright.txt` | `6168fa6ae5f9642f33a96da48c83a860a7006ef9fa1df93e596a8c1d59d26ca9` |
| `failed-attempts/attempt-5-reload-assumption/screenshots/01-restored-ready.png` | 81,072 | `run-drafts-true-rerun/evidence/01-restored-ready.png` | `ec729f80072c865c9b162765214747b9137ba6395519c4786e6d5c5352e31582` |
| `failed-attempts/attempt-5-reload-assumption/screenshots/02-answer-with-question.png` | 99,774 | `run-drafts-true-rerun/evidence/02-answer-with-question.png` | `77c90b7ffb4dc2600c43d7884ab76f47327380231f546797d2d9b3ac649bdb54` |
| `failed-attempts/attempt-5-reload-assumption/screenshots/03-returned-via-sidebar.png` | 100,053 | `run-drafts-true-rerun/evidence/03-returned-via-sidebar.png` | `2c6c189d1b0d8407a5ebe19180fd204599e76e02e3bed0c5e12d2853c095e96a` |
| `failed-attempts/attempt-5-reload-assumption/trace.zip` (sanitized) | 17,379,155 | `run-drafts-true-rerun/pw-output/history-restoration-Conver-6dede-the-sent-message-and-answer-chromium/trace.zip` | `46ff559a296be1274ef87bb28e7a5faad2a33b589a7e58d8b5d454dbc4356183` |
| `meta/changed-file-hashes.txt` | 716 | `changed-file-hashes.txt` | `37f96d5ef51a8f4cd84d19352cb13e96e21509b8a9bc66f5cca6f623087af882` |
| `meta/changed-file-hashes-final-spec.txt` | 104 | `changed-file-hashes-final-spec.txt` | `1af7d8552ffb0f3ed7f593ad530110a55c60584200c388f67ff832f143007595` |
| `meta/git-status-after-report.txt` | 1,207 | `git-status-after-report.txt` | `71ef1b3bede171ad1a8eccbf24c7b80526d507b1d4fc3e419c0f167e0777bf63` |
| `meta/git-status-before.txt` | 1,149 | `git-status-before.txt` | `0f7ac93348661bfaa928c250cba17168945ab169aa2aced60dc3b119c324b09c` |
| `meta/git-status-final.txt` | 1,149 | `git-status-final.txt` | `0f7ac93348661bfaa928c250cba17168945ab169aa2aced60dc3b119c324b09c` |
| `tooling/pw.verify.config.ts` | 791 | `pw.verify.config.ts` | `3f4e937663f93d55349d1bcc0a2bff0c47f1f6a140426c64942c2380c16b6556` |
| `tooling/start-verify.ps1` | 5,663 | `start-verify.ps1` | `249258a8355ce09235b5c2e06b3a3e802c4109bbc1ef2121f1a126b0abb3acbd` |
| `tooling/stop-verify.ps1` | 590 | `stop-verify.ps1` | `35b3468ff98f03342c96e54b4ec140326dc335321a79e8d23e3ffb01f3a5fef8` |

## Publication note (2026-11-19)

The two Playwright traces under `failed-attempts/*/trace.zip` are **withheld from the GitHub publication**.
Their cookie and CSRF values were already redacted (see above), but full browser-session traces are excluded
as a precaution. They remain in the local evidence folder only. Their checksum lines were moved out of
`SHA256SUMS.txt` so that the published set verifies cleanly; the original lines are recorded here:

```
f5eb6dc85b2965b25f3817475c83bcd69599c9c2d5c9870deed0d9210ffde599 *failed-attempts/attempt-4-sidebar-selector/trace.zip
46ff559a296be1274ef87bb28e7a5faad2a33b589a7e58d8b5d454dbc4356183 *failed-attempts/attempt-5-reload-assumption/trace.zip
```

Local user-profile paths in the published logs were replaced with `<USER_HOME>`; checksums were updated to match.
See `docs/evidence/PUBLICATION_SANITISATION.md`.

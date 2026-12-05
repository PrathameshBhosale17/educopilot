# Team 4C — Task 4: YouTube Ingestion and Timestamp Citation Verification

| Item | Detail |
|---|---|
| Date | 19 November 2026 |
| Branch | `integration/4c-contract` (unchanged; nothing staged, committed, pushed, stashed, reset or cleaned) |
| Scope | Live end-to-end verification through the real Team 4C UI and the integrated backend; fixes limited to Team 4C code (`team4c/`) |
| Evidence | `docs/evidence/youtube-timestamp-verification/` (credential-free; Playwright traces deliberately not kept) |
| Outcome | Happy path **passed** (3 live runs). Three Team 4C defects found, fixed and re-verified live. One shared-backend defect and two quality issues recorded for the owners |

## 1. Flow architecture and ownership

Ownership is taken from the integration handover (`.work/handover/…/EduCopilot_Integration_Technical_Handover_FINAL.pdf` §3.1 and §8.4), checked against the code and against the read-only original `D:\Accion-Project\team4ab`.

| # | Step | Component | Owner |
|---|---|---|---|
| 1 | URL entered | `team4c/components/shared/workspace-files.tsx` ("Add YouTube URL" dialog) | Team 4C |
| 2 | Validation and submission | `team4c/lib/validation.ts` `validateYoutubeUrl`, run server-side by the route; multipart `type=youtube_url`, `youtubeUrl`, `uploadIdempotencyKey` | Team 4C |
| 3 | API request | `POST /api/workspaces/{id}/files` → `team4c/app/api/workspaces/[id]/files/route.ts` (session, `assertOwnership`, `File` row with `storageProvider=youtube`) | Team 4C |
| 4 | Backend call | `team4c/lib/ingestion.ts` `handOffToTeamA` → `services/teamA/client.ts`: `POST {TEAM_A_API_URL}/v1/ingest` `{document_id, file_type:"youtube", file_url}` with an ES256 service JWT | Team 4C |
| 5 | Endpoint and URL check | `app/api/ingest_v1.py` `ingest`, `app/services/source_fetch.py` `youtube_video_id` (https, strict hosts, 11-character ID; only when `INGEST_YOUTUBE_ENABLED=true`) | Integration workstream (Team 4C-facing backend layer, shared code) |
| 6 | Transcript and metadata | `ingest_v1.fetch_youtube_transcript` (youtube-transcript-api 1.2.4: English preferred, otherwise the video's own track) + `app/processors/youtube_processor.py` (`_extract_video_id`, optional yt-dlp title) | Integration layer + Team 4AB |
| 7 | Chunking and storage | `ingest_v1.youtube_chunks` (whole caption segments, `start_seconds`/`end_seconds` per chunk), `_index` → embeddings (`app/api/ingestion.py`) → `app/services/vector_store.py` (tenant collection), `ingest_store.py` | Integration layer + Team 4AB engine |
| 8 | Retrieval | `app/api/canonical_query.py` → `app/services/hybrid_retriever.py` `retrieve_scoped` | Integration layer + Team 4AB |
| 9 | Generation and citations | `app/services/llm_generator.py` (llama3); `canonical_query._attribution` builds `start_timestamp`/`end_timestamp` only from stored chunk metadata | Team 4AB (generation); integration layer (citations) |
| 10 | Rendering and opening | `team4c/app/api/chat/route.ts` `toSourceAttribution` (`location = start_timestamp`); `components/chat/SourceAttribution.tsx` (chip `{url} · m:ss` via `lib/formatTimestamp.ts`, click → `seekVideoCitation`); `components/video/VideoPlayer.tsx` (video.js + videojs-youtube); restoration via `app/api/conversations/[id]/messages/route.ts` | Team 4C |

Following the convention of the earlier Team 4C reports, nothing under `app/` was modified.

## 2. Supported URL formats

Both validators were run on the same 28 URLs (`url-matrix/`).

| Shape | Frontend before | Frontend after | Backend |
|---|---|---|---|
| `https://(www.)youtube.com/watch?v=ID`, with extra parameters (`&t=`, `&list=`, `feature=share&v=`), any letter case in the host | accepted | accepted | accepted |
| `https://youtu.be/ID`, with `?si=`, `?t=`, `?list=`; surrounding spaces (trimmed) | accepted | accepted | accepted |
| `http://…` | **accepted** | rejected | refused |
| ID that is not exactly 11 characters (e.g. `v=abcdef`, `youtu.be/abcdefgh`) | **accepted** | rejected | refused |
| `#fragment` after the query, repeated `v=` | **accepted** | rejected | refused |
| `m.youtube.com`, `/shorts/`, `/embed/`, `/live/` | rejected | rejected (not expanded) | accepted |
| Playlist, channel, other hosts, bare ID, look-alike hosts, empty | rejected | rejected | refused |

Validation message (after the fix): *"Enter a valid YouTube video URL starting with https:// (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...)."* An empty value gives *"A YouTube URL is required."*

## 3. Test video

**`https://www.youtube.com/watch?v=bSrm9RXwBaI`**: a public 66-minute OOP lecture (title card "OOPs in 1 Shot", Apna College). It is a documented fixture (handover §6.5) with saved caption ground truth in `.work/testdata/youtube/bSrm9RXwBaI.hi.json` (1,479 Hindi auto-generated segments) and an earlier recorded result to compare against (copy constructor ≈ 1035.5 s). It is the shortest of the three documented fixtures. The Phase 6D e2e fixture `wdaBwIv7Jso` was probed once: it also has only Hindi auto-captions and is 4.4 hours long (`timestamp-accuracy/wdaBwIv7Jso-caption-probe.json`), so it was not used. No public video with English captions is documented as a fixture, so the documented one was used.

## 4. Results

### 4.1 Happy path (live, three runs: two before the fixes, one after)

| Check | Result | Evidence |
|---|---|---|
| Frontend accepts the URL; request body `type=youtube_url`, `youtubeUrl=<url>` | **Passed** | `e2e-run*/evidence.json` "files POST request" |
| Request reaches the correct endpoint | **Passed**: backend log `POST /v1/ingest 200` for each run | `logs/*-backend.log` |
| Transcript extraction | **Passed**: Hindi auto-captions (the only track); chunk IDs `…:g1:87/88/90/99` match an offline re-chunking of the ground truth exactly, so the live transcript matched the saved one | `timestamp-accuracy/chunk-check.json` |
| Processing completes | **Passed**: 201, `status:"ready"`, `processingError:null` in 17.9–20.9 s; the "Ready" card is shown | screenshots `02-ready.png` |
| Question 1 (Hindi) "कॉपी कंस्ट्रक्टर क्या है?" ("What is a copy constructor?") | **Passed** for grounding. Answer quality varies: run 1 gave a real definition ("…used to copy one object into another object"); runs 2 and 3 copied the cited caption line verbatim ("कॉपी कंस्ट्रक्टर सी प्लस प्लस है कौन से पाया") | `e2e-run1/chat-decoded.json`, stored messages |
| Question 2 (English) "What is a copy constructor according to this lecture?" | **Partially passed**: a citation is correct (19:22, copy-constructor example), but the "answer" is a verbatim Hindi caption fragment, not an English answer | as above |
| Timestamp citations returned | **Passed**: 3 citations (run 1) or 1 (runs 2 and 3) for Q1; 1 for Q2 | chat streams |
| Click-through (correct video and time) | **Passed**: every click loads `youtube.com/embed/bSrm9RXwBaI`; 1.5 s after the click the player is at the cited time or 1 s later (17:15 → 0:17:15; 19:22 → 0:19:23); after 6 s it has advanced by playback | `04-click-*.png`, evidence "click-through" |
| Restoration after reload | **Passed**: the material stays Ready; reload opens an empty "New conversation" (existing behaviour); reopening the conversation from the sidebar restores both citation chips, and a click seeks to 0:17:16; stored citations have `timestampSeconds` 1035.47 / 1162.43, `disabled:false` | `05b-conversation-reopened.png`, "click after reload" |

### 4.2 Timestamp accuracy per citation

Backend value = `start_timestamp` sent by `/api/v1/query/stream` (carried unchanged into `location`). Display = `formatTimestamp` (floor to seconds). Actual = ground-truth caption text inside the chunk's own `start_seconds`–`end_seconds`.

| Backend `start_timestamp` (chunk) | Displayed | Player after click | Chunk range and content (ground truth) | Relevance |
|---|---|---|---|---|
| 1035.47 s (g1:88) | 17:15 | 0:17:15 | 1035.47–1047.38: "…अब तीसरी टाइप ऑफ कंस्ट्रक्टर्स होते हैं **कॉपी कंस्ट्रक्टर**…" (introduces the copy constructor) | Exact |
| 1054.31 s (g1:90) | 17:34 | 17:39 at 6 s (run 1) | 1054.31–1067.54: "…का सिंपल काम होता है कि एक ऑब्जेक्ट को कॉपी करके दूसरे ऑब्जेक्ट में डाल देना" (definition) | Exact |
| 1162.43 s (g1:99) | 19:22 | 0:19:23 | 1162.43–1171.85: copying S1's properties into S2 via a constructor (example) | Relevant |
| 1026.08 s (g1:87) | 17:06 | 17:11 at 6 s (run 1) | 1026.08–1037.81: end of the parameterized-constructor section, just before the topic | Adjacent context, partial |

All four video IDs are correct, all timestamps are valid caption-segment starts inside the 66:27 video, and none are interpolated. The earlier recorded result (1035.5 s) is reproduced.

### 4.3 Failure scenarios

| Scenario | Before fix | After fix | Status |
|---|---|---|---|
| Invalid URL (vimeo, playlist) | 400; dialog stays open with the validation message; no material | same, clearer text | **Passed** |
| `http://` / wrong-length ID (frontend accepted, backend refuses) | 201 `status:"failed"`, material row left behind, green **"Material added"** toast | 400 in the dialog, no material created | **Failed → fixed, Passed** |
| Unavailable video (`watch?v=00000000000`, backend `no_text` 422) | 201 failed; message "This file's source could not be validated…"; green **"Material added"** toast | red toast "Link saved, but processing failed — This YouTube video could not be processed. It may be private, unavailable, or have no captions…"; card shows Failed | **Failed → fixed, Passed** |
| Video without accessible captions | Same backend code (`no_text`) as the unavailable video; covered by backend unit tests | — | **Not tested live** (no known public caption-less fixture) |
| YouTube unreachable (backend restarted with `HTTPS_PROXY` set to a closed local port) | — | Correctly marked failed (no false success), **but classified `no_text`** → "may be private, unavailable, or have no captions" instead of "try again later" (see §6) | **Passed** for UI honesty; backend classification defect recorded |
| Transcript extraction failure / timeout classification | Checked directly on the unmodified function: `ConnectionError`, `ReadTimeout`, `ConnectTimeout` → `fetch_failed` (502); `ProxyError`, `SSLError` → `no_text` | — | **Partially passed** |
| Processing (embedding) failure | Not induced (would mean stopping the user's Ollama); mapping covered by unit tests (`embed_failed` → 502) | — | **Not tested live** |

Each failing URL was submitted once; no retries were made against YouTube.

## 5. Files changed (all Team 4C, under the untracked `team4c/`)

| File | Change |
|---|---|
| `team4c/lib/validation.ts` | `validateYoutubeUrl` now mirrors the backend for the two documented shapes: https only, no port or credentials, exactly one 11-character `[A-Za-z0-9_-]` ID, no `#`, visible ASCII. Clearer message. No new shapes accepted |
| `team4c/components/shared/workspace-files.tsx` | YouTube submit: a 2xx response with `status:"failed"` gives the destructive toast "Link saved, but processing failed" with `processingError`, as the PDF path already did |
| `team4c/lib/ingestion.ts` | `describeIngestionFailure(error, materialType?)`: YouTube-specific fixed messages for 422, 502, 413 and the generic fallback. 404/409/401/403 and every PDF message are unchanged |
| `team4c/tests/unit/material-validation.test.ts` | +20 cases (12 refused shapes, 5 accepted shapes with parameters, 3 "not expanded") |
| `team4c/tests/unit/ingestion.test.ts` | +6 tests (YouTube messages, PDF unchanged, non-specific statuses unchanged, no detail leakage) |
| `team4c/tests/component/workspace-files-youtube-status.test.tsx` | New: failed → destructive toast and Failed card; ready → success toast; 400 → dialog error |

SHA-256 values: `meta/changed-file-hashes.txt`. Also added: this report and `docs/evidence/youtube-timestamp-verification/`.

## 6. Tests executed

| Suite | Result |
|---|---|
| Backend baseline `test_youtube_ingest_v1`, `test_source_fetch`, `test_ingest_v1`, `test_canonical_models` | 112 passed |
| Frontend baseline (5 YouTube-related files) | 94 passed |
| Focused new/updated tests | 58 passed, then 59 after the 409 wording was restored |
| Full Vitest suite after the fixes | **82 files, 1,057 passed, 0 failed**. The first run had 1 failure: an existing test pins the 409 wording for YouTube. Resolved by keeping that wording |
| `tsc --noEmit` | exit 0 |
| ESLint on the 6 changed files | exit 0 |
| Live Playwright: YouTube happy path ×3, failure scenarios ×3 runs, PDF regression ×1 | all passed (PDF: Ready, citations Page 1–3) |

## 7. Team 4AB / shared-backend items (not modified)

1. **Network errors classified as "no captions"** (`app/api/ingest_v1.py` `fetch_youtube_transcript`, `except Exception` branch). The job code is chosen by matching the class *name* (`"Timeout"`/`"Connection"` in `type(exc).__name__`). `requests.exceptions.ProxyError` and `SSLError` are `ConnectionError` subclasses but don't match, so they become `no_text` → 422 and the user is told the video may have no captions. To reproduce: start the backend with `HTTPS_PROXY=http://127.0.0.1:9`, submit any valid video → log `ingest job failed: no_text`. **Suggested fix:** `isinstance(exc, (requests.exceptions.ConnectionError, requests.exceptions.Timeout))` → `fetch_failed`, keeping the name check for the library's own blocked errors.
2. **Answer quality on Hindi captions** (generation: `llm_generator.py`/llama3; the evaluation plan in handover §8.5 is joint). In 2 of 3 runs the Hindi answer was a verbatim copy of the cited caption line, and an English question was answered with a Hindi fragment. Citations stayed correct; usefulness did not.
3. **Optional title lookup fails** (`youtube_processor._fetch_metadata_ytdlp`, yt-dlp 2024.11.4): "Requested format is not available" on every ingest, so the stored title falls back to "YouTube video bSrm9RXwBaI". Team 4C shows the URL as the name, so users don't see this. Already documented as non-fatal in the handover.
4. `ingest_v1` extracts the ID again with Team 4AB's `_extract_video_id` instead of reusing the already-validated `youtube_video_id`. No failure was observed for the accepted shapes; noted only as hardening.

## 8. Limitations and risks

- Captions are Hindi auto-generated, so ground truth is ASR text (e.g. "टॉपिक ट्रैक्टर" for copy constructor). English-caption content was not tested live because no documented fixture exists.
- The frontend shows only the start time; `end_timestamp` is dropped by the 4C adapter and in persistence (design limitation, not changed).
- Player position was read from the video.js control bar 1.5 s after the click; the exact seek instant was not instrumented. The 0–1 s offset matches a seek plus playback start.
- Auth.js `MissingCSRF` on the post-signup auto-login: it happened on the first browser session after each of the 3 dev-server starts (3 of 9 sessions; the account is created and logging in works). The specs then log in through the login form and record that they did. It was seen in the earlier restoration report too. Not YouTube-related and not investigated further. (One of those 3 sessions came from a mistyped case name in my harness: that run created an account and workspace, then stopped before submitting any URL.)
- After reload the app opens an empty "New conversation"; earlier answers are restored by reopening the conversation from the sidebar (existing behaviour, also in the restoration report).
- Live YouTube availability and rate limits are external dependencies.

## 9. Git status and cleanup

`git status --short` before and after the work is identical (`meta/git-status-before.txt`, `meta/git-status-after.txt`), except for this new report file (`?? docs/Team4C_YouTube_Timestamp_Citation_Verification_Report.md`). The code changes and the evidence sit inside the already-untracked `team4c/` and `docs/evidence/`. Ports 3000 and 8001 were freed with the launcher's stop script. `.env`, `.env.local`, `AUTH_SECRET`, `.work` scripts, existing evidence and `D:\Accion-Project\backups` were not touched, and no dependencies were installed. Not cleaned: throwaway `@example.test` accounts, their workspaces, and the ingested video/PDF chunks in local MongoDB, Qdrant (`data/qdrant`) and `team4c/.local-uploads` (as in earlier reports).

# EduCopilot — Demo-readiness fixes (before the industry-mentor demo)

Branch `dev/next-changes` (safe copy: tag `v1.0-guide-demo`). Nothing is committed yet. Deployment work is out of
scope until the mentor's advice.

**No user data was touched.** All live testing ran on a separate test bench: its own backend (port 8100), its own
frontend (port 3100), its own Qdrant and upload folders, and a separate MongoDB database. Nothing in `data/`,
`team4c/.local-uploads` or the real MongoDB database changed (checked by modification times).

## 1. What was fixed

| # | Problem in the demo | Fix | Where |
|---|---|---|---|
| 1 | **A video citation jumped to the start of a ~25-second (sometimes 40+ s) block**, not to the sentence that was cited | Citations now seek to the moment the cited sentence is spoken. New videos store a caption timeline per chunk and get the exact time. Videos already in the app get an estimated time from where the words sit in the chunk, with no re-processing. "Retry processing" on an old video gives exact times. | `app/api/canonical_query.py` (`_citing_sentences`, `_seek_time`), `app/api/ingest_v1.py` (`segment_times`) |
| 2 | **Follow-ups repeated the previous answer word for word** ("Say more", "Summarize the key point") (T4AB-01) | A follow-up carries an instruction to do what it asks. If the answer still copies an earlier answer to a different question, it is generated once more with a firmer instruction. "Summarize the key point" / "main ideas" now count as follow-ups, while real subjects such as "primary key" do not. | `app/api/canonical_query.py`, `app/services/llm_generator.py` |
| 3 | **"What is this document/video about?" was declined or answered from one random chunk** (T4AB-02) | (a) When no keyword matches, all of the meaning-based results stay usable, not only the first. (b) Overview questions also get the opening chunks of each material in scope. | `app/services/hybrid_retriever.py`, `app/api/canonical_query.py` (`_is_overview`) |
| 4 | **Scanned (image-only) PDFs failed** with a misleading message (ING-02) | Pages with no text layer are read with the already-installed RapidOCR (up to 60 pages). English scans now work. Hindi scans are still not readable by this OCR model and fail with a clear message. | `app/api/ingest_v1.py` (`ocr_page_images`), `team4c/lib/ingestion.ts` |
| 5 | Uploads showed "100%" for minutes while the video was being transcribed | After the upload, the bar pulses and shows "Processing" with a message (MP4: "Transcribing the video's speech — this can take several minutes. You can keep working.") | `team4c/components/files/UploadTracker.tsx` |
| 6 | First answer after a pause was slow (model unloaded) | Ollama keeps the model loaded for 30 minutes (`OLLAMA_KEEP_ALIVE`, documented in `.env.example`) | `app/core/config.py`, `app/services/ollama.py` |
| 7 | Adding a YouTube video twice fetched captions twice; titles needed yt-dlp; noisy "format not available" error (T4AB-05) | Captions are cached per video; title from YouTube oEmbed first; yt-dlp told not to require a format | `app/api/ingest_v1.py`, `app/processors/youtube_processor.py` |
| 8 | YouTube blocked-captions message was unclear | "YouTube isn't sharing this video's captions right now. Please try again in a few minutes, or upload the lecture as an MP4 file instead." | `team4c/lib/ingestion.ts` |
| 9 | A decline could not be explained afterwards (T4AB-07) | One log line per answer: outcome, hit count, top scores, support score, citations. No question, answer or document text is logged. | `app/api/canonical_query.py` (`_log_outcome`) |
| 10 | Leftover git conflict markers and a script error on the backend's own test page | Markers removed; null check added | `app/static/index.html`, `app/static/documents.js` |
| 11 | Outdated end-to-end test selector (TM-1); test address hard-coded to port 3000 (TM-5) | Selector updated; `E2E_BASE_URL` lets the suite run against an isolated copy | `team4c/tests/e2e/history-restoration.spec.ts`, `team4c/playwright.config.ts` |

The caption timeline is kept out of the model's prompt, so it never uses up the evidence budget.

Added after the browser check (same session):

| # | Problem found during the check | Fix | Where |
|---|---|---|---|
| 12 | OCR glued English words together ("Valleystationwasfounded"), so correct answers from a scan were withheld (support 0.12–0.25 < 0.25) | Word spaces restored from the OCR character positions (gap > 0.8 × character width). Support for the same answer: **0.62**. On four test scans, lost words went from 19 to 6. | `app/api/ingest_v1.py` (`_spaced_line`) |
| 13 | **Clicking a citation for a different video than the one on screen started that video at 0:00** (seen MP4 → YouTube when the browser blocks autoplay; the YouTube seek was dropped) | If the newly loaded video first plays from the very beginning, the cited time is applied again. Already-correct seeks are untouched. | `team4c/components/chat/SourceAttribution.tsx` (+2 tests) |
| 14 | The diagnostic line from #9 was never printed (the app configures no logging) | That one line has its own console output; all other logging unchanged | `app/api/canonical_query.py` (`outcome_logger`) |

Added after the user tried a new YouTube link in the real app (same day):

| # | Problem | Fix | Where |
|---|---|---|---|
| 15 | **New YouTube links failed** ("YouTube isn't sharing this video's captions"). Cause, measured: YouTube's caption server answered HTTP 429 (IpBlocked) to this laptop after the day's testing. Not a regression: the `v1.0-guide-demo` caption code fails the same way on the same video. The video's audio still downloaded. | When captions are blocked or missing, the app downloads **only the audio** (yt-dlp, temporary file, deleted afterwards), transcribes it with the MP4 speech model, and indexes it like captions; the citation still plays the YouTube video at the right time. Length limit (1 hour) checked before downloading; live streams refused. Result cached, so Retry never repeats it. YouTube links get the MP4 30-minute processing deadline; the add dialog explains the wait. | `app/api/ingest_v1.py` (`_youtube_transcript`, `youtube_audio_transcript`), `team4c/lib/processingRecovery.ts`, `team4c/components/shared/workspace-files.tsx` |
| 16 | **Hindi-only lectures gave weak answers**: the search, the answer check and the citation-time matcher are English-based | Non-English captions are replaced by (a) YouTube's English translation of them (same timestamps), or (b) an English transcript of the audio (Whisper translate mode, used only when the speech is not English). Original captions are still used if neither is possible. English-caption videos are unchanged. **MP4 uploads** (added on the user's request): speech the model detects as non-English is also translated to English with its timestamps; English MP4s are transcribed as before. | `app/api/ingest_v1.py` (`fetch_youtube_transcript`, `_run_video`), `app/services/video_transcriber.py` |
| 17 | **Questions the materials don't cover only got "The available documents do not provide enough context"** (added on the user's request) | When — and only when — the app would give that reply, it now asks the model once more for a short answer from its general knowledge, shown with a bold label: "General answer — not from your uploaded materials… Please check it against your course." No citations, `grounded: false`. Grounded answers, the answer checks and citations are unchanged. If that extra call fails, the old reply is kept and the next question is not affected. Setting `GENERAL_ANSWER_FALLBACK` (default true; false = old behaviour). The AI-quality benchmark keeps it off so its decline scores stay comparable. | `app/services/llm_generator.py` (`general_answer`), `app/api/canonical_query.py` (`_general_fallback`), `app/core/config.py`, `.env.example`, `tests/test_general_answer_fallback.py` |
| 18 | **An off-topic question got citations from the lecture** (found by the user, 2026-12-11): "web development" in the DBMS workspace matched the lecture's opening sponsor message ("full stack development"); the model wrote a relational-model answer that passed the support check, so DBMS citations at 1:26 and 2:03 were shown | Topic check before an answer is shown: more than half of the question's subject words must occur in the evidence the model was given (same lenient matching as the support check, so transcript slips such as "atomacity" still match; the material's title also counts). Otherwise the materials do not cover the question and the labelled general answer (#17) is given. Never applied to follow-ups, whole-material questions ("summarize this lecture"), the suggestion buttons, or questions in another script. Also fixed: the general-answer label could appear twice after an earlier general answer. | `app/api/canonical_query.py` (`_off_topic`), `app/services/llm_generator.py`, `tests/test_off_topic_questions.py` |
| 19 | **"Using all workspace materials" cited only the PDF** (found by the user, 2026-12-11): for "whats ACID properties" the 992-passage DBMS PDF filled all five evidence places, so the Lecture 12 video (ACID Properties & Transactions) was never given to the model | (a) The best passage of up to two further materials (above the score threshold) is added to the evidence. (b) The model is asked to cite each source that supports a point; if it still cites one material, a top passage of another material is cited too, but only when it contains every subject word of the question and at least 15% of the answer's words (the lecture passage introducing ACID shares 21%; a Hindi lecture translated by Whisper is worded differently from the PDF). (c) A citation whose passage never mentions the question's subject is removed and the others renumbered, so no unrelated timestamp is shown. | `app/services/hybrid_retriever.py` (`_other_sources`), `app/api/canonical_query.py` (`_cite_other_materials`, `_unrelated_citations`), `app/services/llm_generator.py`, `tests/test_other_source_citations.py` |
| 20 | **Answers copied the lecture's spoken words** (found by the user, 2026-12-11): "what is referential constraints ??" got the translated transcript of 34:07–34:34 almost word for word, including "Then how will you identify it? Right? Very good. ... We will discuss about this later." | (a) The model is told to explain in its own words, use only the parts about the question, and never copy spoken filler or announcements. (b) Filler caption lines ("Okay?", "Right?", "Very good") are removed from the lecture text the model reads (citations, checks and citation times still use the stored text). (c) Sentences of an answer that are only speech ("Right?", "Now we will discuss X.", "We will discuss this later.", a short question after the first sentence) are removed; their citation markers are kept. PDF answers are unchanged. | `app/services/llm_generator.py` (`_speech_text`), `app/api/canonical_query.py` (`_without_spoken_filler`), `tests/test_spoken_filler.py` |
| 21 | **Main lecture citation missing; citation click on an unplayed YouTube video buffered** (found by the user, 2026-12-11): "what is referential constraints ??" cited only 54:32 (llama3 chose one passage), not 34:23 where the board reads "Referential Constraint"; and clicking a citation before the video had been played left it buffering | (a) When an answer cites a single part of a video, the top-ranked other part of the same video that names every subject word and backs up 15% of the answer is cited too (one, videos only, different time range). On the real transcript: adds 34:07–34:36 to 54:32; no other top passage names "referential". (b) A YouTube video that has never played is started first and seeked when it plays; if it has not started within 3 s it is seeked anyway (the old behaviour). A video that has played, and MP4s, seek exactly as before. Not reproduced outside the app: in a test page with the same libraries the old and new clicks both worked. | `app/api/canonical_query.py` (`_cite_other_materials`), `team4c/components/video/VideoPlayer.tsx`, `tests/test_other_source_citations.py`, `team4c/tests/component/VideoPlayer.test.tsx` |
| 22 | **Citation seconds off by 8–16 s** (checked 2026-12-11 on copies of the user's Lecture 7 YouTube transcript and Lecture 12 MP4, 20 citations): the time was the line best matching the answer's wording, e.g. referential constraint 34:40 (said at 34:25), durability 23:55 (said at 23:39/23:44), degree 4:42 (said at 4:56), domain constraint 33:17 (said at 33:25) | Inside the cited passage, the citation starts on the first line that names the question's subject (the line naming most subject words wins; plurals and one-letter slips match, sound-alikes do not; words of the material's own title count only if nothing more specific is named). Without the subject in the passage, for follow-ups and for Hindi questions, the time is chosen as before. Replayed: referential 34:25, super key 15:17, degree 4:56 and 11:38, domain 33:25, atomicity 11:50, durability 23:39, isolation 23:09, consistency 11:43/14:29. Which passages are cited is unchanged. | `app/api/canonical_query.py` (`_seek_time`, `_subject_time`, `_names`), `tests/test_citation_starts_at_subject.py`, `tests/test_ingest_v1.py` (expected time 0:00 → 0:31, where the fact is said) |

Live check of #15/#16 (separate backend, scratch storage; real YouTube, speech model and llama3; YouTube's caption
block still active): the 56-min Hindi lecture `kUk8PgORTzo` ("Lecture 7: Relational Model") was added in
**6 min 47 s** (1,055 English lines, 111 chunks). Three English questions, all answered (support 1.00 / 1.00 / 0.67):

| Question | Answer | Citation | What is said there |
|---|---|---|---|
| What is the degree and cardinality of a table? | degree 4, cardinality 2 (the lecture's example) | 5:00, 5:15 | "What is the degree of table? How many number of attributes…", "cardinality 2, i.e. 2 tuples" |
| What is a super key? | any combination of attributes that uniquely identifies a tuple | 15:16 | "What is the super key? Any permutation combination of attribute … uniquely identify the tuple" |
| What is a domain constraint? | restricts the values of an attribute, e.g. age ≥ 18 | 33:28, 33:39, 32:15 | "What is domain constraint? … the domain of the roll number will be integer … age of 18" |

## 2. Measured results (test bench, new code)

**Citations (browser, clicked and read the player's real position):**

| Material | Question | Answer | Citation | Where it is actually said |
|---|---|---|---|---|
| YouTube (3Blue1Brown, `aircAruvnKk`) | What number does each neuron hold? | correct ("activation", 0–1 grayscale) | 3:14 | sentence starts 3:14.7 |
| MP4 (`kestrel_lecture.mp4`) | Who is the DB administrator / which year? | correct (Prof. Ilsevarden, 2019) | 0:30 | sentence starts 0:31 |
| Scanned PDF (`kestrel_scan.pdf`) | When was the station founded? | correct (1994, every 15 min) | Page 1 | Page 1 |

- Clicking the MP4 citation: player at 0:34.7 four seconds later (started at 0:30). Clicking the YouTube citation
  while the MP4 was on screen (after fix #13): playing at 3:20.8 eight seconds after pressing play (started at 3:14).
- Citation probe, 2 English lectures, 8 questions: every citation that could be checked (4) landed **1.3–3.7 s** from
  where the cited sentence is spoken (median 2.3 s). The old chunk-start time was up to 12 s off in this sample, and
  these chunks are 23–43 s long.
- Follow-ups: "What is this document about?" is answered (it was declined before); "Can you say more about that?" gave
  a different answer (similarity 0.02 to the first). In the browser, "Can you say more about that?" on the YouTube
  answer added new information instead of repeating.
- Known model limitation seen: in that follow-up the model attached a sentence from 15:22 to the same citation as the
  3:08 material instead of citing it separately. Answer checking was not changed for this before the demo.
- Mobile (375 px): Video / AI Tutor / Materials tabs work; all three materials show Ready. With the conversation list
  open, the chat is very narrow — close the list (button next to "New chat") when showing on a phone.

## 3. Automated checks

| Check | Result |
|---|---|
| Backend pytest, final full run after all fixes incl. #15/#16 (run from an empty folder so `data/` cannot be touched) | **883 passed, 0 failed** (5 skipped, 4 old "known defect" tests now pass; 25 new tests for #15/#16; full rerun after the MP4 translation change: 883 passed) |
| Frontend Vitest, final full run after #15/#16 (in a copy of `team4c` without its uploads folder) | 1645 / 1654 in the full run; the 9 others (6 "timed out in 5000 ms", 3 "element not found yet", all under CPU load) **passed on rerun (49/49)**; the YouTube dialog tests passed again on a second rerun (40/40). Lease tests 46/46 with the YouTube deadline. |
| TypeScript `tsc --noEmit`, ESLint on changed files | clean |
| `next build` (in the test copy) | succeeded, no warnings |
| `npm audit --omit=dev` / `pip check` | 0 vulnerabilities / no broken requirements |

## Final status (completed 2026-12-10)

- All fixes above, all checks above, and the full browser walkthrough (PDF, scanned PDF, YouTube, MP4, citations,
  follow-up, mobile) are done.
- Test bench removed: its servers stopped, the test database `educopilot_demo_qa` deleted (the real `educopilot`
  database untouched), its entries removed from `.claude/launch.json`, the test copy deleted.
- Real app started on the new code (backend port 8001, frontend port 3000): both start without errors, the home and
  log-in pages load, every request returns 200. Not signed in, so no real data was changed. `team4c/.local-uploads`
  (134 entries) and `data/` unchanged.
- Open decision for the user: committing these changes on `dev/next-changes` (nothing committed yet). The labelled
  general-answer mode was added afterwards (#17).

## Final end-to-end test in the browser (2026-12-10, 8:00–8:45 PM)

Separate test copy (backend 8100, frontend 3100, test database, scratch storage; removed afterwards). One workspace,
uploaded through the normal Add Material dialog, questions typed into the chat. Citation times were checked against the
cached YouTube transcript and, for the MP4, by re-transcribing the 30 s after each cited time independently.

| Material | Result | Time to Ready |
|---|---|---|
| Text PDF (2 pages) | Ready | < 20 s |
| Scanned PDF (image only) | Ready (OCR) | < 30 s |
| YouTube `kUk8PgORTzo` — 56-min Hindi lecture (link that failed in the real app) | Ready, 115 chunks, English | 6 min 38 s |
| MP4 — Lecture 12 ACID Properties, 36.6 min, Hindi, 76 MB (user's own file) | Ready, 61 chunks | about 5 min |

| # | Question | Answer | Citations |
|---|---|---|---|
| 1 | Degree and cardinality of a relation (YouTube) | Correct | 4:48, 5:13, 11:37 — all where it is taught (4:56–5:22, recap 11:38) |
| 2 | Atomicity (MP4) | Correct | 11:56 is the definition; 14:26, 15:43, 16:33 on atomicity; 17:16 is the start of consistency |
| 3 | Super key (YouTube) | Partly wrong: first sentence right, then mixes in the candidate-key definition | 15:15, 15:22 exact; others from the neighbouring candidate-key part |
| 4 | Durability (MP4) | Correct | 23:44, 24:21, 28:39 — all on durability |
| 5 | Assignment due date and marks (text PDF) | Correct (14 March 2027, 15 marks) | Page 2 — correct |
| 6 | Wettest month and rainfall (scanned PDF) | "July" — correct but leaves out 410 mm | Page 1 — correct |

- Clicking citations: YouTube 5:13 played the degree/cardinality example slide; MP4 11:56 jumped the player to 11:56;
  PDF "Page 2" opened the PDF at page 2.
- Chat history: after leaving and returning, the earlier conversation was listed and reopened with all 5 Q&As and sources.
- Each answer took about 3–4 minutes on this laptop's CPU (llama3); the app shows "Slow connection" while waiting.
- Answer quality limit seen: with two neighbouring definitions (super key / candidate key) the small local model can
  blend them. Citations still point to the right part of the lecture.

## General-answer fallback (#17) — checks (2026-12-10, evening)

- New tests: 10 (`tests/test_general_answer_fallback.py`): labelled general answer for an uncovered question, an
  unsupported answer and an empty workspace; grounded answers unchanged (no extra model call); streamed reply; setting
  off; model failure or empty reply keeps the old reply; a failure does not block the next question; invented
  `[1]`/`[C2]` markers removed; saved to history and follow-ups see earlier turns.
- Full backend suite: **893 passed**, 5 skipped, 0 failed (with the fallback on, the existing 883 behave as before).
- Live, real llama3 and embeddings, in-memory storage: "What is Second Normal Form?" (in the notes) → unchanged grounded
  answer citing page 1 (17 s). "What is photosynthesis?" (not in the notes) → the model's first answer was rejected by
  the support check (0.09), then the labelled general answer was returned, correct, no sources (41 s).
- An uncovered question takes one extra model call (on this laptop about 20–60 s more).

## Topic check (#18) — checks (2026-12-11)

- Live, the user's own DBMS lecture transcript (read-only copy, 111 chunks), real search, embeddings and llama3:
  "web development", "What is photosynthesis?" and "What is Python programming?" → labelled general answer, no
  citations. Degree and cardinality, super key, "Explain this simply", domain constraint, foreign key, relational model
  in DBMS, primary key → all still answered from the lecture with citations (7 of 7).
- New tests: 7 (`tests/test_off_topic_questions.py`) plus 1 for the double label. Two existing citation-time tests asked
  the placeholder question "Atlas" about lecture text on deadlocks and thrashing; they now ask about deadlock and
  thrashing (what they check, the citation times, is unchanged).

## Topic check tightened (#18b) — checks (2026-12-11, 1 AM)

- Found by the user after restarting: "web devlopment ?" got a 3-tier-architecture answer citing the DBMS PDF page 7.
  The check had looked at all ~20 retrieved passages: "web" was on page 7 ("used in the case of large web
  applications") and "development" on page 8. It now looks only at the passages the answer cites.
- Live, copies of the user's own 178-page DBMS PDF (real ingest pipeline, 1,035 chunks) and Hindi lecture transcript,
  real search and llama3: "web devlopment ?" and "web development" → labelled general answer, no citations.
  3-tier advantages (p7), 2-tier (p6), normalization (p34), super key (video 15:17, 15:32; p42), "Explain this
  simply", degree and cardinality, foreign key (video 52:40, 22:25, …) → answered from the materials with correct
  citations. "What is machine learning?" → answered from p9, which does say DBMSs support "data mining, and machine
  learning" (correct: the material mentions it).
- Full backend suite: 902 passed, 0 failed.

## Citations from every material (#19) — checks (2026-12-11, 2 AM)

- Measured cause, on copies of the user's DBMS PDF (992 passages) and Lecture 12 MP4 (60 passages): for "whats
  ACID properties" all five evidence places were PDF pages 107–110; no lecture passage reached the model.
- After (a): the lecture passage at 8:18 reaches the model; "What is atomicity?" cites the video (11:48, 12:21)
  and the PDF (p107, p109, p114). llama3 still cited only the PDF for ACID properties, hence (b). The 8:09 passage ("what are the acid properties?") names both subject words and shares 21% of the answer's words; minutes 6:10–10:58 around it name neither.
- "What is normalization?", "What is 2-tier architecture?" (PDF only) unchanged; "web development" still gets
  the labelled general answer.
- Full backend suite: 912 passed, 0 failed.

## Spoken filler in answers (#20) — checks (2026-12-11, 12:40 PM)

- Live, copy of the Lecture 7 transcript (111 chunks), real search and llama3:
  - "what is referential constraints ??" → "Referential constraints, also known as foreign key constraints, are
    used to keep the relation between two tables. It establishes a relation between two tables by defining a
    common attribute, such as a customer ID, that exists in both tables." (34:19, 54:09) — no copied speech.
  - "What is a foreign key?" → correct (52:43, 53:24, 54:45); still says "constant" (the translation's word for
    "constraint").
  - "What is entity constraint?" → **wrong**: described the foreign key instead of "primary key must not be null"
    (cited 54:32 and 34:07). A model-quality limit (llama3 8B mixed two passages); not tested before #20, so not
    known whether it is new. #20 does not change which passages are found.
- Full backend suite: 919 passed, 0 failed.

## 4. How the numbers were measured

- **Citation probe**: for 4 English YouTube lectures, questions were written from caption lines at 15 %, 35 %, 60 % and
  85 % of the video. For each citation in the answer, the probe finds where inside the cited chunk the cited sentence is
  actually spoken (best word match against the captions) and compares that with the time the citation seeks to.
- **Answer-quality probe**: follow-up chains ("What is this … about?" → "Can you say more about that?" → "Summarize the key
  point." → "Give me an example.") on a PDF workspace and a video workspace, plus the same overview question repeated on
  fresh sessions. Recorded: declines, and how similar each answer is to the earlier answers in the session.
- All live measurements used a separate test copy with its own database and storage, never the real data.

## 5. Known limits (not changed for the demo)

- **YouTube may block caption requests** from a network that asks too often (it happened here after repeated testing).
  Since fix #15 such a video is still added from its audio, but that takes about 1/8 of the video's length on this
  CPU (a 56-min lecture: ~7 min) instead of seconds. Add videos before the demo, not live. If YouTube also blocks the
  audio download, the "isn't sharing captions" message is shown; then use a different network or upload an MP4.
- Videos without usable English captions can be up to 1 hour long (`VIDEO_MAX_DURATION_SECONDS`).
- Speech translated by the `base` Whisper model is good for technical lectures but not perfect; `VIDEO_WHISPER_MODEL=small`
  is more accurate for Hindi (about 2.5× slower, ~480 MB one-time download).
- Hindi scanned PDFs cannot be read by the installed OCR model.
- Videos added before this change get *estimated* citation times (good for steady speech). "Retry processing" on such a
  video gives exact times. Chunks longer than a minute with no timeline keep their start time.
- Upload processing still happens during the upload request (changing it safely needs work on the processing lease, so
  it was left for after the demo); the UI now says clearly that it is processing.
- Deployment items (Docker, Redis, cloud storage, HTTPS, GPU, multilingual embeddings) wait for the mentor's advice.

Note: the team4c Vitest storage tests create and remove temporary folders inside `team4c/.local-uploads` (no user file was changed: all 134 entries keep their Dec 4–5 dates). Run the frontend suite in a copy of `team4c` from now on.

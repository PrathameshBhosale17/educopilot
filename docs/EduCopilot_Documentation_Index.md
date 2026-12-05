# EduCopilot — Documentation Index

Start here. All paths are relative to `docs/` unless they begin with `../` (repository root) or `team4c/`.

| If you want to… | Read |
|---|---|
| Understand the system | [EduCopilot_Final_Technical_Guide.md](EduCopilot_Final_Technical_Guide.md) |
| Run or deploy it | [EduCopilot_Final_Deployment_and_Operations_Handover.md](EduCopilot_Final_Deployment_and_Operations_Handover.md), then [Team4C_Production_Deployment_Hardening.md](Team4C_Production_Deployment_Hardening.md) |
| Know what is done and what is not | [EduCopilot_Task_Completion_and_Known_Limitations.md](EduCopilot_Task_Completion_and_Known_Limitations.md) |
| Act on backend (Team 4AB) issues | [team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md](team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md) |
| See the final verification | [evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md](evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md) |
| See how this documentation was produced | [evidence/final-handover/Task22_Final_Project_Documentation_and_Team_Handover_Report.md](evidence/final-handover/Task22_Final_Project_Documentation_and_Team_Handover_Report.md) |

---

## 1. Final documentation (Task 22)

| Document | Covers |
|---|---|
| [EduCopilot_Final_Technical_Guide.md](EduCopilot_Final_Technical_Guide.md) | Purpose, architecture, team responsibilities, code structure, contracts in use, authentication, isolation, ingestion, chat, citations, persistence, stop/retry, recovery, security, testing, local setup, configuration, troubleshooting |
| [EduCopilot_Final_Deployment_and_Operations_Handover.md](EduCopilot_Final_Deployment_and_Operations_Handover.md) | Local demo readiness and launcher conditions (D-1 to D-4), demo operation, public production prerequisites (P-1 to P-8, all unverified), corrections to the Task 10 guide, production checklist |
| [team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md](team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md) | Team 4AB and shared findings T4AB-01 to T4AB-10, with evidence, expected/actual behaviour, owner and suggested investigation |
| [EduCopilot_Task_Completion_and_Known_Limitations.md](EduCopilot_Task_Completion_and_Known_Limitations.md) | Status of Tasks 1–21, final test numbers by suite, known limitations |
| This index | Links to every report and evidence folder |

## 2. Task reports (Tasks 1–21)

| Task | Report |
|---|---|
| 1 | No standalone report; recorded in [Team4C_Complete_Integrated_Project_Audit.md](Team4C_Complete_Integrated_Project_Audit.md) §4.3, §14 |
| 2 | No standalone report; recorded in the Task 11 audit §2.2 (`team4c/lib/authRateLimit.ts`) |
| 3 | [evidence/PUBLICATION_SANITISATION.md](evidence/PUBLICATION_SANITISATION.md), [evidence/history-restoration/MANIFEST.md](evidence/history-restoration/MANIFEST.md) |
| 4 | [Team4C_YouTube_Timestamp_Citation_Verification_Report.md](Team4C_YouTube_Timestamp_Citation_Verification_Report.md) |
| 5 | [Team4C_Workspace_Isolation_Verification_Report.md](Team4C_Workspace_Isolation_Verification_Report.md) |
| 6 | [Team4C_Backend_Integration_Verification_Report.md](Team4C_Backend_Integration_Verification_Report.md) |
| 7 | [Team4C_Browser_End_to_End_Stabilisation_Report.md](Team4C_Browser_End_to_End_Stabilisation_Report.md) |
| 8 | [Team4C_Security_Reliability_Stabilisation_Report.md](Team4C_Security_Reliability_Stabilisation_Report.md) |
| 9 | [Team4C_Final_Integration_Regression_Report.md](Team4C_Final_Integration_Regression_Report.md) |
| 10 | [Team4C_Production_Deployment_Hardening_Report.md](Team4C_Production_Deployment_Hardening_Report.md) and the guide [Team4C_Production_Deployment_Hardening.md](Team4C_Production_Deployment_Hardening.md) |
| 11 | [Team4C_Complete_Integrated_Project_Audit.md](Team4C_Complete_Integrated_Project_Audit.md) |
| 12 | [evidence/stop-generation/Task12_Stop_Generation_Report.md](evidence/stop-generation/Task12_Stop_Generation_Report.md) |
| 13 | [evidence/youtube-dedup/Task13_YouTube_Duplicate_Prevention_Report.md](evidence/youtube-dedup/Task13_YouTube_Duplicate_Prevention_Report.md) |
| 14 | [evidence/conversation-rename/Task14_Conversation_Rename_Report.md](evidence/conversation-rename/Task14_Conversation_Rename_Report.md), [evidence/conversation-rename/Task14_Final_Acceptance_Report.md](evidence/conversation-rename/Task14_Final_Acceptance_Report.md) |
| 15 | [evidence/conversation-drafts/Task15_Conversation_Drafts_Report.md](evidence/conversation-drafts/Task15_Conversation_Drafts_Report.md) |
| 16 | [evidence/sidebar-pagination/Task16_Sidebar_Pagination_Accessibility_Report.md](evidence/sidebar-pagination/Task16_Sidebar_Pagination_Accessibility_Report.md) |
| 17 | [evidence/session-expiry/Task17_Expired_Session_Handling_Report.md](evidence/session-expiry/Task17_Expired_Session_Handling_Report.md) |
| 18 | [evidence/processing-recovery/Task18_Processing_Recovery_Report.md](evidence/processing-recovery/Task18_Processing_Recovery_Report.md) |
| 19 | [evidence/message-persistence/Task19_Failed_Stopped_Question_Persistence_Report.md](evidence/message-persistence/Task19_Failed_Stopped_Question_Persistence_Report.md) |
| 20 | [evidence/task20-p3/Task20_Remaining_P3_Improvements_Report.md](evidence/task20-p3/Task20_Remaining_P3_Improvements_Report.md) |
| 21 | [evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md](evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md) |
| 22 | [evidence/final-handover/Task22_Final_Project_Documentation_and_Team_Handover_Report.md](evidence/final-handover/Task22_Final_Project_Documentation_and_Team_Handover_Report.md) |

## 3. Related reports (outside the Task 1–21 numbering)

| Report | Covers |
|---|---|
| [Team4C_Streaming_UX_Fixes_Browser_Verification_Report.md](Team4C_Streaming_UX_Fixes_Browser_Verification_Report.md) | Streaming answer UX fixes, browser-verified (2026-11-18) |
| [Team4C_Streaming_UX_Steps_2_3_Report.md](Team4C_Streaming_UX_Steps_2_3_Report.md) | Draft (preview) answer streaming, lifecycle fixes and draft attribution |
| [Team4C_History_Restoration_Verification_Report.md](Team4C_History_Restoration_Verification_Report.md) | Conversation-history restoration race fix |
| [P6_Auth_Interop_Verification_Report.md](P6_Auth_Interop_Verification_Report.md) | Service-token authentication interoperability between Team 4C and the backend |
| [ai-quality/AI_Quality_Benchmark_Report.md](ai-quality/AI_Quality_Benchmark_Report.md) | AI answer-quality benchmark (titled "Phase 1, Task 1"; a separate numbering) |
| [ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md](ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md) | Language compatibility matrix |
| [evidence/answer-quality/False_Insufficient_Context_Investigation.md](evidence/answer-quality/False_Insufficient_Context_Investigation.md) | Root cause of "insufficient context" responses on a Hindi lecture |
| [evidence/answer-quality/TEAM4AB_AI_RAG_QUALITY_HANDOVER.md](evidence/answer-quality/TEAM4AB_AI_RAG_QUALITY_HANDOVER.md) | Team 4AB handover for that case |

## 4. Team 4AB handover set

| Document | Covers |
|---|---|
| [team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md](team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md) | Final integration findings (Task 22) |
| [team4ab-handover/TEAM4AB_TECHNICAL_DEFECT_AND_IMPROVEMENT_HANDOVER.md](team4ab-handover/TEAM4AB_TECHNICAL_DEFECT_AND_IMPROVEMENT_HANDOVER.md) | Answer-quality defects in detail, ownership method, acceptance requirements |
| [team4ab-handover/TEAM4AB_DEFECT_REGISTER.md](team4ab-handover/TEAM4AB_DEFECT_REGISTER.md) | The 22-item register |
| [team4ab-handover/TEAM4AB_BENCHMARK_CASE_MAPPING.md](team4ab-handover/TEAM4AB_BENCHMARK_CASE_MAPPING.md) | Benchmark case → defect mapping |
| [team4ab-handover/TEAM4AB_EVIDENCE_INDEX.md](team4ab-handover/TEAM4AB_EVIDENCE_INDEX.md) | Where the benchmark evidence is |

## 5. Evidence folders

| Folder | Produced by |
|---|---|
| [evidence/ai-quality-benchmark/](evidence/ai-quality-benchmark/) | AI quality benchmark (`baseline-run1`) |
| [evidence/answer-quality/](evidence/answer-quality/) | Insufficient-context investigation (scripts, traces, checksums) |
| [evidence/youtube-timestamp-verification/](evidence/youtube-timestamp-verification/) | Task 4 |
| [evidence/workspace-isolation/](evidence/workspace-isolation/) | Task 5 |
| [evidence/backend-integration/](evidence/backend-integration/) | Task 6 |
| [evidence/browser-e2e-stabilisation/](evidence/browser-e2e-stabilisation/) | Task 7 |
| [evidence/security-reliability-stabilisation/](evidence/security-reliability-stabilisation/) | Task 8 |
| [evidence/final-integration-regression/](evidence/final-integration-regression/) | Task 9 |
| [evidence/production-deployment-hardening/](evidence/production-deployment-hardening/) | Task 10 |
| [evidence/history-restoration/](evidence/history-restoration/) | History-restoration fix |
| [evidence/stop-generation/](evidence/stop-generation/) … [evidence/task20-p3/](evidence/task20-p3/) | Tasks 12–20 (one report each, see §2) |
| [evidence/final-regression/](evidence/final-regression/) | Task 21 report plus `artifacts/` (workflow step logs for both viewports, scratch specs, configs, backend probe) |
| [evidence/final-handover/](evidence/final-handover/) | Task 22 report |
| [evidence/PUBLICATION_SANITISATION.md](evidence/PUBLICATION_SANITISATION.md) | Rules applied before evidence is published |

## 6. Other documentation

| Document | Notes |
|---|---|
| [`team4c/README.md`](../team4c/README.md) | Frontend setup and commands |
| [`team4c/docs/decisions.md`](../team4c/docs/decisions.md) | Original architecture decisions and phased plan (the *why*; not a live status) |
| [`team4c/docs/api-contracts.md`](../team4c/docs/api-contracts.md) | **Superseded** original contract proposal; the implemented contracts are in the technical guide §3.3 |
| [`../README.md`](../README.md) | Team 4AB backend ("FORBERAG") README: original backend run instructions and workbench |
| [phase1-review.md](phase1-review.md), [phase2-review.md](phase2-review.md), [jev-assessment.md](jev-assessment.md), [laya-assessment.md](laya-assessment.md), [multimedia-upload-update.md](multimedia-upload-update.md) | Team 4AB backend development history (kept as delivered; not part of the integrated product documentation) |

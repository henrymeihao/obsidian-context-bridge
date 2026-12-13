# Recall quality experiments

These scripts are offline diagnostics, not production replacements.

Decision gate: preserve the frozen cases, snapshot, clock, output limit and failure denominator. Reject any candidate with a per-case coverage regression or an invalid excerpt. Coverage is not precision or answer accuracy; the private gold lists required sources, not every relevant source.

Rejected premise: replacing candidate ranking with one general lexical score is sufficient. Full-document BM25, passage BM25 and reciprocal rank fusion each regressed on the original frozen suite. All runs completed, with valid excerpts. Do not deploy these engines or keep adjusting their weights against the same failures.

Next checks target earlier faults: interpretation of explicit historical wording, missing paraphrase equivalence, and questions spanning multiple evidence dimensions. Semantic models first run a fixed fictional contrast set, with all downloads complete before inference and network access forbidden during inference. A synthetic pass is not a representative accuracy result.

Retracted result: the earlier "full coverage on both frozen suites" came from routes written against the failing questions themselves. They matched four question topics by regular expression and then probed for target file names and target summary text. They are removed. Without them the original 30 cases score 90.0% and the 12 reworded cases 79.2%; on questions about documents never used in tuning they changed nothing.

Held-out check (2026-12-04): 56 questions over a seeded sample of records and notes that no tuned case points to, split by sample order into 28 development and 28 test questions before any was read. Only the development half was inspected while changing code; the test half was scored once per code state and read as totals. The questions were written by the assistant after reading each target, so they share more wording with the target than an owner's unprompted question would; treat the figures as an upper bound for lexical recall, with a wide interval at this sample size.

| Suite | Pushed main (72b5ade) | Topic routes removed | Current |
| --- | --- | --- | --- |
| Original 30 (tuned) | 100% | 90.0% | 90.0% |
| Reworded 12 (tuned) | 100% | 79.2% | 79.2% |
| Held-out development 28 | 71.4% | 71.4% | 89.3% |
| Held-out test 28 | 60.7% | 60.7% | 75.0% |

Two general faults were found on the development half and fixed. Current mode keeps only the latest event of each task, so a question about an earlier result of that task could not reach its record; one earlier event now joins the result when it matches the question better than every visible event, except for status questions, explicit modes, type filters and time boundaries. An Activity record that quotes the whole question (the benchmark archive stored in the vault does) was ranked as its best match; the quoted copy is now ignored and the record is ranked on the rest of its text.

Corrections (2026-12-04, independent review): the quote handling first dropped genuine question-and-answer records whose answer shares no words with the question. The rule now only demotes: a record matched solely through the quoted question is kept and ranked last in its store, and a record that answers the quoted question right after it (答/答案/结论/answer marker) is ranked on its full text. The earlier-event lane also fired for explicit from/to ranges despite the documented contract; it now requires that no time range is given. Suite totals are unchanged by both corrections. The review also found that the held-out halves share one source document and that 7 development and 10 test targets had appeared in outputs of the tuned questions, so the held-out figures are a regression reference, not an independent blind test.

Rejected on the same evidence: a dedicated personal-memory lane, a fixed store rotation in fusion, and candidate-rarity ordering inside Memory and Activity each lost more tuned-suite cases than they gained. Remaining misses are mostly short personal memories whose wording differs from the question (0 of 3 on the test half); lexical matching does not reach them.

Real-miss suite (2026-12-04): both suites above were written by someone who had read the targets. `report_recall_miss` records, during ordinary use, the question as first asked and the record that should have been returned, together with what the server returned at that moment; reports sit in their own table and are never read by recall. `export-recall-misses.ts` turns them into a suite. Decisions about ranking changes and about a vector reranker wait for 20-30 such reports.

Capture-time cues (2026-12-04): `capture_memory` accepts optional `cues`. Experiment: cues for the 22 memories of the frozen snapshot were written from the memory text alone, by the assistant in a context that held no evaluation question, and merged into a copy of the snapshot. The same model family wrote the held-out questions, so shared phrasing habits favour the cues; treat the gain as an upper bound.

| Suite | No cues | Cues in body text only | Cues with title weight |
| --- | --- | --- | --- |
| Original 30 (tuned) | 90.0% | 90.0% | 90.0% |
| Reworded 12 (tuned) | 79.2% | 87.5% | 87.5% |
| Held-out development 28 | 89.3% | 89.3% | 92.9% |
| Held-out test 28 | 75.0% | 75.0% | 75.0% |
| Memory evidence groups found (18) | 11 | 12 | 13 |

Matching was not the only fault. A memory whose text contains the question's words still ranked 19th of 23 candidates: all stores share one score-sorted list, a Chinese question scores mostly by matched bigrams, and a long note matches more bigrams than a two-sentence memory. Notes also get title weight from their path while a memory's topic is an ASCII slug. Cues therefore count like title grams when at least two content bigrams agree. Two guards came from measured regressions: giving cues full title scoring let memories displace notes and Activity on the original suite (90.0% to 81.7%), and counting bigrams that straddle a function word lowered one test-half rank from 1 to 4. With both guards no case lost coverage or rank. The three memory questions of the test half are still missed (0 of 3), and existing production memories carry no cues, so production recall is unchanged until new captures or revisions add them.

Deferred: a vector reranker over Memory and Activity only, validated offline first, and only if cues do not close the gap on the real-miss suite. Whole-corpus semantic retrieval scored 26.7% on the original suite.

Metrics: reports now also give `top1`, `top3` and `mrrAt5` (position of the first expected source), `precisionAt5` for cases that list every other acceptable source in `relevant`, and `answerSupportAt5` for cases that list `answer` phrases: the share of phrases present in the returned excerpts. Answer support checks that the returned text contains the answer, not that a model answers correctly; `evaluate-answers.ts` remains the protocol for graded answers.

Run each ranking diagnostic through `evaluate-consumption.ts --engine bm25-document`, `bm25-passage`, or `rrf-passage`. Use `--snapshot`, `--cases`, `--clock`, a fresh private `--out work/...json`, and a freshly generated `--baseline-report`. Reports are write-once. The default `legacy` engine remains unchanged by these experimental adapters. Full-field reads and scans are intentionally local; their duration is not a production latency measurement.

`local-embedding-probe.mjs --runtime LOCAL_TRANSFORMERS_DIR --model work/models/PINNED_MODEL --out work/NEW_REPORT.json` runs six fictional relevance contrasts. It verifies the quantized weight digest, requires local tokenizer/config files, and disables remote model access. It does not upload private text or invoke a hosted model.

Named-project routing (2026-12-13): an owner question "我的 OCB 召回为什么不好" returned no OCB record in the first five on the frozen snapshot; the top results were notes titled with 为什么 and a note containing 不好. Two routing faults: a project was never matched by its initials, and the OCB history spans two project IDs (`shared-context`, `obsidian-context-bridge`) with the same name, so the multiple-project guard dropped both. Projects are now matched by the initials of a three-word ID or name; projects with identical names form one subject; a resolved subject's evidence leads fusion and the unfocused lexical pass is used only when the subject lane is empty; live reads for a resolved subject require the entity in the path except for current-source and output-material questions; the preferred Activity lane ranks by content grams and keeps only the subject's records.

| Suite | Before | After |
| --- | --- | --- |
| Original 30 (tuned) | 90.0% | 91.7% |
| Reworded 12 (tuned) | 79.2% | 79.2% |
| Held-out development 28 | 89.3% | 89.3% |
| Held-out test 28 | 75.0% | 75.0% |
| OCB probe 3 (written from the complaint) | 66.7%, top1 0 | 100%, top1 1 |

No case lost coverage or provenance. The probe questions were written after reading the failure, so they show the fault is fixed, not a general gain. Rejected on the same evidence: excluding question grams from note title scoring (head grams and rare title grams). It ranked better overall but dropped two tuned cases out of the first five, because a note losing those points lets an equally scored Activity take a note slot.

Project candidate budget (2026-12-14): a synthetic OCB project with 24 Activity records containing the same question wording pushed a late exact answer out of the default `limit × 4` candidate cap before reranking. The project route now raises only its scoped per-store candidate limit to 64; ordinary unscoped queries keep the original budget. The regression passes with no broader scope, topic or focus expansion. This proves a bounded truncation fault inside a named project, not a reason to increase the global budget or introduce whole-vault RAG.

<file>
     1→<file>
     2→     1→# Recall quality experiments
     3→     2→
     4→     3→These scripts are offline diagnostics, not production replacements.
     5→     4→
     6→     5→Decision gate: preserve the frozen cases, snapshot, clock, output limit and failure denominator. Reject any candidate with a per-case coverage regression or an invalid excerpt. Coverage is not precision or answer accuracy; the private gold lists required sources, not every relevant source.
     7→     6→
     8→     7→Rejected premise: replacing candidate ranking with one general lexical score is sufficient. Full-document BM25, passage BM25 and reciprocal rank fusion each regressed on the original frozen suite. All runs completed, with valid excerpts. Do not deploy these engines or keep adjusting their weights against the same failures.
     9→     8→
    10→     9→Next checks target earlier faults: interpretation of explicit historical wording, missing paraphrase equivalence, and questions spanning multiple evidence dimensions. Semantic models first run a fixed fictional contrast set, with all downloads complete before inference and network access forbidden during inference. A synthetic pass is not a representative accuracy result.
    11→    10→
    12→    11→Retracted result: the earlier "full coverage on both frozen suites" came from routes written against the failing questions themselves. They matched four question topics by regular expression and then probed for target file names and target summary text. They are removed. Without them the original 30 cases score 90.0% and the 12 reworded cases 79.2%; on questions about documents never used in tuning they changed nothing.
    13→    12→
    14→    13→Held-out check (2026-12-04): 56 questions over a seeded sample of records and notes that no tuned case points to, split by sample order into 28 development and 28 test questions before any was read. Only the development half was inspected while changing code; the test half was scored once per code state and read as totals. The questions were written by the assistant after reading each target, so they share more wording with the target than an owner's unprompted question would; treat the figures as an upper bound for lexical recall, with a wide interval at this sample size.
    15→    14→
    16→    15→| Suite | Pushed main (72b5ade) | Topic routes removed | Current |
    17→    16→| --- | --- | --- | --- |
    18→    17→| Original 30 (tuned) | 100% | 90.0% | 90.0% |
    19→    18→| Reworded 12 (tuned) | 100% | 79.2% | 79.2% |
    20→    19→| Held-out development 28 | 71.4% | 71.4% | 89.3% |
    21→    20→| Held-out test 28 | 60.7% | 60.7% | 75.0% |
    22→    21→
    23→    22→Two general faults were found on the development half and fixed. Current mode keeps only the latest event of each task, so a question about an earlier result of that task could not reach its record; one earlier event now joins the result when it matches the question better than every visible event, except for status questions, explicit modes, type filters and time boundaries. An Activity record that quotes the whole question (the benchmark archive stored in the vault does) was ranked as its best match; the quoted copy is now ignored and the record is ranked on the rest of its text.
    24→    23→
    25→    24→Corrections (2026-12-04, independent review): the quote handling first dropped genuine question-and-answer records whose answer shares no words with the question. The rule now only demotes: a record matched solely through the quoted question is kept and ranked last in its store, and a record that answers the quoted question right after it (答/答案/结论/answer marker) is ranked on its full text. The earlier-event lane also fired for explicit from/to ranges despite the documented contract; it now requires that no time range is given. Suite totals are unchanged by both corrections. The review also found that the held-out halves share one source document and that 7 development and 10 test targets had appeared in outputs of the tuned questions, so the held-out figures are a regression reference, not an independent blind test.
    26→    25→
    27→    26→Rejected on the same evidence: a dedicated personal-memory lane, a fixed store rotation in fusion, and candidate-rarity ordering inside Memory and Activity each lost more tuned-suite cases than they gained. Remaining misses are mostly short personal memories whose wording differs from the question (0 of 3 on the test half); lexical matching does not reach them.
    28→    27→
    29→    28→Real-miss suite (2026-12-04): both suites above were written by someone who had read the targets. `report_recall_miss` records, during ordinary use, the question as first asked and the record that should have been returned, together with what the server returned at that moment; reports sit in their own table and are never read by recall. `export-recall-misses.ts` turns them into a suite. Decisions about ranking changes and about a vector reranker wait for 20-30 such reports.
    30→    29→
    31→    30→Capture-time cues (2026-12-04): `capture_memory` accepts optional `cues`. Experiment: cues for the 22 memories of the frozen snapshot were written from the memory text alone, by the assistant in a context that held no evaluation question, and merged into a copy of the snapshot. The same model family wrote the held-out questions, so shared phrasing habits favour the cues; treat the gain as an upper bound.
    32→    31→
    33→    32→| Suite | No cues | Cues in body text only | Cues with title weight |
    34→    33→| --- | --- | --- | --- |
    35→    34→| Original 30 (tuned) | 90.0% | 90.0% | 90.0% |
    36→    35→| Reworded 12 (tuned) | 79.2% | 87.5% | 87.5% |
    37→    36→| Held-out development 28 | 89.3% | 89.3% | 92.9% |
    38→    37→| Held-out test 28 | 75.0% | 75.0% | 75.0% |
    39→    38→| Memory evidence groups found (18) | 11 | 12 | 13 |
    40→    39→
    41→    40→Matching was not the only fault. A memory whose text contains the question's words still ranked 19th of 23 candidates: all stores share one score-sorted list, a Chinese question scores mostly by matched bigrams, and a long note matches more bigrams than a two-sentence memory. Notes also get title weight from their path while a memory's topic is an ASCII slug. Cues therefore count like title grams when at least two content bigrams agree. Two guards came from measured regressions: giving cues full title scoring let memories displace notes and Activity on the original suite (90.0% to 81.7%), and counting bigrams that straddle a function word lowered one test-half rank from 1 to 4. With both guards no case lost coverage or rank. The three memory questions of the test half are still missed (0 of 3), and existing production memories carry no cues, so production recall is unchanged until new captures or revisions add them.
    42→    41→
    43→    42→Deferred: a vector reranker over Memory and Activity only, validated offline first, and only if cues do not close the gap on the real-miss suite. Whole-corpus semantic retrieval scored 26.7% on the original suite.
    44→    43→
    45→    44→Metrics: reports now also give `top1`, `top3` and `mrrAt5` (position of the first expected source), `precisionAt5` for cases that list every other acceptable source in `relevant`, and `answerSupportAt5` for cases that list `answer` phrases: the share of phrases present in the returned excerpts. Answer support checks that the returned text contains the answer, not that a model answers correctly; `evaluate-answers.ts` remains the protocol for graded answers.
    46→    45→
    47→    46→Run each ranking diagnostic through `evaluate-consumption.ts --engine bm25-document`, `bm25-passage`, or `rrf-passage`. Use `--snapshot`, `--cases`, `--clock`, a fresh private `--out work/...json`, and a freshly generated `--baseline-report`. Reports are write-once. The default `legacy` engine remains unchanged by these experimental adapters. Full-field reads and scans are intentionally local; their duration is not a production latency measurement.
    48→    47→
    49→    48→`local-embedding-probe.mjs --runtime LOCAL_TRANSFORMERS_DIR --model work/models/PINNED_MODEL --out work/NEW_REPORT.json` runs six fictional relevance contrasts. It verifies the quantized weight digest, requires local tokenizer/config files, and disables remote model access. It does not upload private text or invoke a hosted model.
    50→    49→
    51→    50→Named-project routing (2026-12-13): an owner question "我的 OCB 召回为什么不好" returned no OCB record in the first five on the frozen snapshot; the top results were notes titled with 为什么 and a note containing 不好. Two routing faults: a project was never matched by its initials, and the OCB history spans two project IDs (`shared-context`, `obsidian-context-bridge`) with the same name, so the multiple-project guard dropped both. Projects are now matched by the initials of a three-word ID or name; projects with identical names form one subject; a resolved subject's evidence leads fusion and the unfocused lexical pass is used only when the subject lane is empty; live reads for a resolved subject require the entity in the path except for current-source and output-material questions; the preferred Activity lane ranks by content grams and keeps only the subject's records.
    52→    51→
    53→    52→| Suite | Before | After |
    54→    53→| --- | --- | --- |
    55→    54→| Original 30 (tuned) | 90.0% | 91.7% |
    56→    55→| Reworded 12 (tuned) | 79.2% | 79.2% |
    57→    56→| Held-out development 28 | 89.3% | 89.3% |
    58→    57→| Held-out test 28 | 75.0% | 75.0% |
    59→    58→| OCB probe 3 (written from the complaint) | 66.7%, top1 0 | 100%, top1 1 |
    60→    59→
    61→    60→No case lost coverage or provenance. The probe questions were written after reading the failure, so they show the fault is fixed, not a general gain. Rejected on the same evidence: excluding question grams from note title scoring (head grams and rare title grams). It ranked better overall but dropped two tuned cases out of the first five, because a note losing those points lets an equally scored Activity take a note slot.
    62→
    63→Real-miss suite and question words (2026-12-13): three questions taken from production `missed_recalls`, replayed on a production snapshot at the clock of each report, scored 16.7% on the deployed code. Four changes were kept, each measured against the previous one with no case losing coverage:
    64→
    65→- A live filename read takes its own fusion slot only when at least three of the question's content terms appear in the file name. Before this, any matching read was placed ahead of stored evidence.
    66→- Han questions are segmented into dictionary words (`Intl.Segmenter`, the same in workerd and Node). Words select SQL candidates like bigrams and score like exact terms. Question words such as 什么, 现在 and 下一步 are stop words. Filename discovery still uses only the question's own phrasing, since dictionary words matched folder names.
    67→- `recall_memory` accepts optional `wordings`: short synonyms, Chinese/English equivalents or project names the client supplies. Each is matched verbatim, deduplicated against the question's words, and adds candidates and score without filtering. Evaluation cases may carry `wordings`; the measured set was written blind by a separate model from the questions alone.
    68→- A present-state question (现在, 最近, 下一步, now, latest …) with no named subject, time bound or type filter gets a lane of the baseline's Memory and Activity hits from the last 30 days.
    69→
    70→| Suite | Deployed | Words | Words + wordings + recent lane |
    71→| --- | --- | --- | --- |
    72→| Original 30 (tuned) | 91.7%, top1 14 | 91.7%, top1 16 | 91.7%, top1 19 |
    73→| Reworded 12 (tuned) | 79.2% | 87.5% | 87.5% |
    74→| Held-out development 28 | 89.3%, top1 15 | 89.3%, top1 14 | 92.9%, top1 14 |
    75→| Held-out test 28 | 75.0%, MRR 0.537 | 89.3%, MRR 0.711 | 89.3%, MRR 0.738 |
    76→| Real misses 3 | 16.7% | 50.0% | 61.1% |
    77→
    78→Without wordings the recent lane changes no suite. With them it recovers one real-miss source at rank 5 and moves one tuned case from rank 3 to 4. Fusion is round-robin, so a lane's position only orders it within a round: moving the recent lane after the supporting lanes lost the real-miss gain and kept the rank change.
    79→
    80→Rejected: bigrams only from segmented words (dropped tuned cases whose evidence shares a bigram across a word boundary); splitting wordings into bigrams or words (wordings then acted as a second question and displaced notes); weighting expansion terms like wordings (changes behavior when no wordings are given). The remaining real misses are a vague timeline question and paraphrases with no shared term; most production memories still carry no cues.
    81→    61→
    82→</file>
    83→<metadata>The file has 61 lines in total.</metadata>
</file>
<metadata>The file has 83 lines in total.</metadata>

Project candidate budget (2026-12-14): a synthetic OCB project with 24 Activity records containing the same question wording pushed a late exact answer out of the default `limit × 4` candidate cap before reranking. The project route now raises only its scoped per-store candidate limit to 64; ordinary unscoped queries keep the original budget. The regression passes with no broader scope, topic or focus expansion. This proves a bounded truncation fault inside a named project, not a reason to increase the global budget or introduce whole-vault RAG.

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

Run each ranking diagnostic through `evaluate-consumption.ts --engine bm25-document`, `bm25-passage`, or `rrf-passage`. Use `--snapshot`, `--cases`, `--clock`, a fresh private `--out work/...json`, and a freshly generated `--baseline-report`. Reports are write-once. The default `legacy` engine remains unchanged by these experimental adapters. Full-field reads and scans are intentionally local; their duration is not a production latency measurement.

`local-embedding-probe.mjs --runtime LOCAL_TRANSFORMERS_DIR --model work/models/PINNED_MODEL --out work/NEW_REPORT.json` runs six fictional relevance contrasts. It verifies the quantized weight digest, requires local tokenizer/config files, and disables remote model access. It does not upload private text or invoke a hosted model.

# Recall quality experiments

These scripts are offline diagnostics, not production replacements.

Decision gate: preserve the frozen cases, snapshot, clock, output limit and failure denominator. Reject any candidate with a per-case coverage regression or an invalid excerpt. Coverage is not precision or answer accuracy; the private gold lists required sources, not every relevant source.

Rejected premise: replacing candidate ranking with one general lexical score is sufficient. Full-document BM25, passage BM25 and reciprocal rank fusion each regressed on the original frozen suite. All runs completed, with valid excerpts. Do not deploy these engines or keep adjusting their weights against the same failures.

Next checks target earlier faults: interpretation of explicit historical wording, missing paraphrase equivalence, and questions spanning multiple evidence dimensions. Semantic models first run a fixed fictional contrast set, with all downloads complete before inference and network access forbidden during inference. A synthetic pass is not a representative accuracy result.

Resolved fault: the event-evidence prefill filled every output slot from generic lexical activity candidates before the direct-SQL activity lane entered fusion, so a verified baseline record never reached the top five. Direct activity hits now lead that prefill; the lane is empty for other question classes, so their ordering is unchanged. Frozen original 30 cases and extra 12 cases both reach full coverage at five with zero per-case regressions, zero invocation errors and all excerpts verified; 154 tests, `check`, `check:eval` and `git diff --check` pass. A regression test with lexical decoys locks the prefill order. Coverage saturation on the frozen suites is not evidence of production accuracy; keep these routing rules experimental until they survive live traffic.

Run each ranking diagnostic through `evaluate-consumption.ts --engine bm25-document`, `bm25-passage`, or `rrf-passage`. Use `--snapshot`, `--cases`, `--clock`, a fresh private `--out work/...json`, and a freshly generated `--baseline-report`. Reports are write-once. The default `legacy` engine remains unchanged by these experimental adapters. Full-field reads and scans are intentionally local; their duration is not a production latency measurement.

`local-embedding-probe.mjs --runtime LOCAL_TRANSFORMERS_DIR --model work/models/PINNED_MODEL --out work/NEW_REPORT.json` runs six fictional relevance contrasts. It verifies the quantized weight digest, requires local tokenizer/config files, and disables remote model access. It does not upload private text or invoke a hosted model.

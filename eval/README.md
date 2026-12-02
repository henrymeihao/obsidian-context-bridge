# Recall benchmark

This directory contains a curated, owner-specific benchmark for evaluating Obsidian Context Bridge retrieval against real vault evidence.

## Files

- `recall-benchmark-v1.json`: 30 natural-language questions with required evidence groups.
- The dataset contains source paths, not source text. Keep it out of unrelated public datasets; review the path metadata before mirroring or redistributing it.

## Run against a local vault snapshot

From the repository root:

```sh
npx tsx scripts/evaluate-consumption.ts /absolute/path/to/obsidian-vault eval/recall-benchmark-v1.json work/recall-benchmark-v1-report.json
```

The output must stay under ignored `work/`. The evaluator loads local Markdown into an isolated in-memory SQLite fixture. It does not contact production D1, read live Memory/Activity stores, or test whether a client proactively invokes `recall_memory`.

The evaluator validates that every expected path exists in the supplied vault snapshot. A missing expected path is a benchmark/data-integrity failure; do not silently delete the evidence group. First establish whether the note was renamed, moved, not synced, or excluded from the snapshot, then update the benchmark with a documented reason.

## Ground-truth format

Each case contains:

- `id`: stable case identifier.
- `category`: scenario label for slicing results.
- `query`: natural-language user question. Avoid quoting note titles or copying source text.
- `origin`: provenance of the question and expected evidence.
- `expected`: array of required evidence groups. Every group must be represented in the top-five results; paths inside one group are alternatives. Use multiple groups when a good answer requires multiple independent sources (for example, a current memory plus a project Activity).
- Optional `focus` or `probes` are supported by the evaluator for diagnostic comparisons, but must not be supplied to the automatic route.

## Evaluation rules

1. Run the unchanged original query first. The automatic router receives only `query` and `limit`; it must not receive expected paths, source labels, hand-written probes or case-specific focus.
2. Score evidence-group coverage at top 5. Report both average group coverage and fully-covered cases. Do not describe source coverage as answer accuracy.
3. Inspect false positives, obsolete drafts, superseded decisions, conflicting evidence and `candidate_truncated`; a high coverage score alone is insufficient.
4. Verify source-line provenance against the local file. If the file changed after the benchmark was authored, review the case rather than mechanically updating the expected path.
5. Keep development and independent acceptance sets separate. Do not tune retrieval rules on the held-out set.
6. Record index freshness, snapshot timestamp, note count and whether the source snapshot is complete. A stale or partial corpus invalidates claims about whole-vault recall.
7. Evaluate client-side proactive retrieval and final answer use separately using real client traces and answer/source review.

## Dataset status and limitations

- Version 1 has 30 curated development/regression cases across project state, project history, decisions and rationale, current source discovery, career achievements, annual reflection and preferences.
- These prompts were authored after reviewing known source material. They are useful for reproducible regression and error analysis, but **they are not a blind held-out benchmark and must not be reported as independent generalization accuracy**.
- The current Obsidian index status observed during dataset creation reported 1,005 notes, but `notes_stale=true` and `complete=false`. The source inventory was therefore not certified as a complete vault snapshot.
- The dataset intentionally contains no note excerpts, raw chat transcripts, contact details, credentials or personal financial figures. Vault-relative paths remain owner-specific metadata.
- The first production auto-router smoke test reported candidate truncation on all six cases. Preserve this as a known risk; do not treat a successful route selection as proof of complete retrieval.

## Next step for a true held-out set

Freeze v1. Then collect fresh questions from future real conversations without inspecting their target notes while drafting the question. A separate curator should label expected evidence paths after the question set is frozen. Store that held-out set privately (or in a private repository), and only publish aggregate results. This reduces query/label leakage and prevents the retrieval implementation from being tuned to the same examples used to claim success.

# Recall index experiment

This directory is a local experiment. It does not replace the deployed recall engine.

`d1-index.mjs` publishes canonical sources through transactional D1 batches. Each write checks the queued source sequence and active normalizer. A failed batch retains the queue and previous index version. Initialization accepts a fresh database or a matching schema identity. It refuses unidentified partial schemas and does not migrate production databases.

The index retains normalized atoms and literal source atoms. For example, normalizing `第十三阶段` to `phase 13` must not remove the literal SQL match for `阶段`. Canonical text, scopes, ranking and citations remain authoritative.

## Compare full retrieval on a private frozen corpus

Run from the repository root with Node 24:

```sh
npx tsx scripts/recall-index/evaluate-assisted.mjs \
  --snapshot PRIVATE_SQLITE \
  --cases PRIVATE_CASES_JSON \
  --clock FROZEN_ISO_TIMESTAMP \
  --out work/NEW_PRIVATE_REPORT.json \
  --repeats 5
```

The script loads a read-only snapshot into ephemeral local workerd D1 and builds the index. Each real candidate query runs both unchanged and restricted to indexed candidate IDs. Their complete ranked SQL results must match. The application consumes the indexed results, and source excerpts are checked against the frozen records. Unknown retrieval plans, invocation errors, mismatches and invalid excerpts fail the run. Reports are write-once and confined to ignored `work/`.

The restriction helper is only for a frozen corpus. It is not a production concurrency adapter. Index publication writes are recorded separately. D1 read counters include the candidate lookup and remaining recall reads, but exclude model inference, live network traffic, billing and index initialization. Shared non-candidate SQL runs once and contributes the same measured counters to both sides. Both candidate queries run in the same invocation, so reported wall time is diagnostic overhead, not a latency comparison.

Finite source coverage and matching SQL results do not prove answer accuracy or semantic recall. The harness does not call a model. No deployment or tenfold total-cost claim follows from a passing report.

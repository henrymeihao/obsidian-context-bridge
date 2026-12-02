# Evidence-driven consumption

Use the existing recall, Activity, filename/content search and live-read tools for three goals: compare past decisions and outcomes, resume project work from current evidence, or gather the owner's material for an output. The shared-context Skills now specify these routes and evidence boundaries.

## Narrow retrieval without losing the question

`recall_memory` accepts optional `focus: string[]` (1–8 literal alternatives, 2–80 characters each). A candidate must contain at least one alternative in its text or title/topic before the per-store candidate cap. Query relevance, time validity, correction handling, root boundaries and type/topic filters still apply. Alternatives are OR; focus does not translate text, infer entities, or guarantee semantic relevance. Omitting it preserves the prior retrieval path. English single-word boundaries and fullwidth spellings follow the existing candidate rules.

For example, a question about a fictional destination can use `query: "旅行准备还缺什么", focus: ["琥珀岛"]`. Broad annual questions need several faithful subquestions rather than one generic focus. Known current source files should be live-read and compared with historical drafts; current status still requires fresh Activity and corrections. An empty focused query is unknown coverage, and an older client may not expose the parameter until the server/tool schema is refreshed. Existing scoped search remains available.

## Local evidence benchmark

```sh
npx tsx scripts/evaluate-consumption.ts /absolute/path/to/vault work/cases.json work/comparison.json
```

This opt-in script loads a local Markdown snapshot into isolated in-memory SQLite and runs the actual recall implementation. It skips hidden entries, never contacts production, and writes its report only under ignored `work/`. It does not import live D1 Memory or Activity. Consequently it cannot determine current project status on its own. Private cases, paths, manifests and reports must remain local; do not commit them.

Each case supplies `id`, `origin`, `query`, optional `focus`, and `expected`: a list of required evidence groups, each containing alternative source paths. All paths must exist. Optional `probes` contains independently motivated `{query, focus?}` subquestions. Results compare the unmodified question, literal focus, and manually planned subquestions. Planned results merge round-robin by rank, independent of expected paths, with a final top-five cap. The report includes per-case hits, exact source lines, candidate truncation, timings and a source SHA-256 manifest.

Fix cases and expected evidence before a comparison, preserve failed runs, and label any cases used to develop probes as a **development set**. A hand-written route based on known sources is not automatic query decomposition. Score evidence-group coverage separately from answer correctness. A relevant source can still contain a draft, unsupported metrics or a withdrawn proposal. A partial annual-review evidence group cannot establish full-year completeness. Local timings are not production performance.

## Acceptance gates

| Gate | Required evidence |
|---|---|
| Retrieval | Frozen questions and evidence groups; coverage, irrelevant/obsolete candidates, missing evidence and source-line verification |
| Answer use | Review the actual answer against the question and live sources: attribution, reasons, temporal changes, correction handling and explicit gaps |
| Proactive retrieval | Actual per-client trace showing retrieval before the substantive answer; distinguish natural requests from explicit tool reminders |
| Timely recording | A genuine authorized event, actual capture/Activity call at the appropriate point, and `vault_synced=true`; no synthetic production personal memories |
| Release | Runtime tests, production code/config reconciliation, deployment identity and live read checks; local tests or a commit do not establish deployment |

Report an untested gate as untested. A source-coverage score, service health check or manually executed search cannot substitute for the other gates. Use fresh untuned questions and real client traces for independent acceptance.

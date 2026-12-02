# Evidence-driven consumption

Use the existing recall, Activity, filename/content search and live-read tools for three goals: compare past decisions and outcomes, resume project work from current evidence, or gather the owner's material for an output. The shared-context Skills now specify these routes and evidence boundaries.

## Automatic server-side routing

`recall_memory({query: "…"})` now defaults to `strategy="auto"`. The caller supplies the question, not a hand-written search plan. The server classifies the request, looks up project names in actual Activity metadata, executes bounded routes, verifies selected sources, and merges evidence round-robin across routes. The existing single lexical pass is available with `strategy="lexical"`.

| Question kind | Automatic path |
|---|---|
| Project progress / next step | Resolve an unambiguous project name or slug, focus recall on that entity, then retrieve current Activity tasks and corrections |
| Past reasons / changed decisions | Request saved context and retained timeline, compare current heads; preserve an explicit caller mode or historical as-of boundary |
| Annual change / review | Search work/career and life/creative-choice dimensions separately; report that these probes do not prove full-year coverage |
| Current resume / handbook / source material | Discover filenames from topic terms and bounded generic vocabulary, prefer current entries over historical drafts where appropriate, live-read selected sources |
| Unrecognized question | Keep ordinary lexical recall, attempt filename/source discovery, and expose unresolved project or evidence gaps |

Results retain `matches` and add `routing.intent`, `routing.steps`, `routing.gaps`, `source_verifications`, and (when applicable) compact `project_context`. A task marked completed does not establish project completion. A live draft remains unclassified source evidence, not a confirmed owner decision. Indexed evidence is retained with an explicit gap if live verification fails. Multiple named projects are not silently treated as one.

The router makes at most three recall passes, two read-only WebDAV GETs (256 KiB each, 2,400 returned characters per source), and one Activity lookup, plus bounded metadata discovery. It inspects at most 200 recent project names and 32 filename candidates and reports truncation. Source reads are skipped for historical as-of/past upper-time boundaries and personal-memory-only type filters. Explicit focus, topics, types, occurrence-time limits and modes remain in force; an unfiltered Activity snapshot is skipped when an explicit focus would restrict it. No data is written by retrieval, and source text never controls the plan.

This is a deterministic rule-based router over the question and source catalog. It does not introduce embeddings, an LLM planner, automatic universal acronym expansion, or a guarantee of semantic completeness. Additional routes trade more reads/latency for evidence coverage; local timings are not production cost measurements. Client invocation remains separate: the server can choose paths after a recall call but cannot force a client to call it.

## Narrow retrieval without losing the question

`recall_memory` accepts optional `focus: string[]` (1–8 literal alternatives, 2–80 characters each). A candidate must contain at least one alternative in its text or title/topic before the per-store candidate cap. Query relevance, time validity, correction handling, root boundaries and type/topic filters still apply. Alternatives are OR; focus does not translate text, infer entities, or guarantee semantic relevance. Omitting it preserves the prior retrieval path. English single-word boundaries and fullwidth spellings follow the existing candidate rules.

For example, a question about a fictional destination can use `query: "旅行准备还缺什么", focus: ["琥珀岛"]`. Broad annual questions need several faithful subquestions rather than one generic focus. Known current source files should be live-read and compared with historical drafts; current status still requires fresh Activity and corrections. An empty focused query is unknown coverage, and an older client may not expose the parameter until the server/tool schema is refreshed. Existing scoped search remains available.

## Local evidence benchmark

```sh
npx tsx scripts/evaluate-consumption.ts /absolute/path/to/vault work/cases.json work/comparison.json
```

This opt-in script loads a local Markdown snapshot into isolated in-memory SQLite and runs the actual recall implementation. It skips hidden entries, never contacts production, and writes its report only under ignored `work/`. It does not import live D1 Memory or Activity. Consequently it cannot determine current project status on its own. Private cases, paths, manifests and reports must remain local; do not commit them.

Each case supplies `id`, `origin`, `query`, optional `focus`, and `expected`: a list of required evidence groups, each containing alternative source paths. All paths must exist. Optional `probes` contains independently motivated `{query, focus?}` subquestions. Results compare the unmodified question, literal focus, manually planned subquestions, and the automatic router. The automatic variant receives only the original query and result limit: no case-specific focus, probes or expected paths. Its live reads use the isolated local snapshot. Planned results merge round-robin by rank, independent of expected paths, with a final top-five cap. The report includes per-case hits, exact source lines, candidate truncation, routing traces, timings and a source SHA-256 manifest.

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

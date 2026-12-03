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

Each route retains its bounded scored candidates until evidence lanes are selected; it does not increase the caller-sized SQL candidate budget or change the final result limit. Owner-judgment and retrospective questions prefer relevant submitted personal memories, with rare question terms distinguishing the subject from generic AI opinions. Resolved project-history questions prefer submitted Activity evidence. Annual probes keep evidence from the original question. Research notes remain supporting sources, and evidence/stance labels are preserved. Internal candidate retention is not an MCP input option.

The router makes at most three recall passes, two read-only WebDAV GETs (256 KiB each, 2,400 returned characters per source), and one Activity lookup, plus bounded metadata discovery. It inspects at most 200 recent project names and 32 filename candidates and reports truncation. Source reads are skipped for historical as-of/past upper-time boundaries and personal-memory-only type filters. Explicit focus, topics, types, occurrence-time limits and modes remain in force; an unfiltered Activity snapshot is skipped when an explicit focus would restrict it. No data is written by retrieval, and source text never controls the plan.

This is a deterministic rule-based router over the question and source catalog. It does not introduce embeddings, an LLM planner, automatic universal acronym expansion, or a guarantee of semantic completeness. Additional routes trade more reads/latency for evidence coverage; local timings are not production cost measurements. Client invocation remains separate: the server can choose paths after a recall call but cannot force a client to call it.

## Narrow retrieval without losing the question

`recall_memory` accepts optional `focus: string[]` (1–8 literal alternatives, 2–80 characters each). A candidate must contain at least one alternative in its text or title/topic before the per-store candidate cap. Query relevance, time validity, correction handling, root boundaries and type/topic filters still apply. Alternatives are OR; focus does not translate text, infer entities, or guarantee semantic relevance. Omitting it preserves the prior retrieval path. English single-word boundaries and fullwidth spellings follow the existing candidate rules.

For example, a question about a fictional destination can use `query: "旅行准备还缺什么", focus: ["琥珀岛"]`. Broad annual questions need several faithful subquestions rather than one generic focus. Known current source files should be live-read and compared with historical drafts; current status still requires fresh Activity and corrections. An empty focused query is unknown coverage, and an older client may not expose the parameter until the server/tool schema is refreshed. Existing scoped search remains available.

## Local evidence benchmark

```sh
npm run eval:recall -- --snapshot work/recall.sqlite --clock 2026-02-01T00:00:00Z --cases work/cases.json --out work/baseline.json
npm run eval:recall -- --snapshot work/recall.sqlite --clock 2026-02-01T00:00:00Z --cases work/cases.json --out work/candidate.json --baseline-report work/baseline.json
```

This opt-in CLI runs the actual automatic retriever against a self-contained, read-only SQLite export. The export must contain `notes`, `index_meta`, `personal_memory`, `shared_activity`, and `memory_views`; it must have no pending WAL or rollback journal. The script preserves all rows, roots, revisions, and timestamps. It never migrates or repairs the input. It freezes both `Date.now()` and the Date constructor without passing a historical `as_of` to the retriever. It disables outbound network calls and writes reports only under ignored `work/`, refusing existing output files. Private cases, snapshots, original responses, and reports must remain local.

Each case supplies unique `id`, `origin`, `query`, and `expected`: required evidence groups containing alternative source paths. The router receives only the original query and `limit=5`. Gold paths and author-assisted filters never enter invocation. Every case gets an outcome, including failed or absent calls. Reports retain original attempts, Top-5 hits, source ranges, truncation, routing, and verified, invalid, or unverified excerpt status.

An optional `eval_sources(path, content, basis, etag)` table supplies separately captured vault originals; only rows with `basis='captured-vault'` back source GETs. Without that table, source GETs use frozen indexed content and the report explicitly labels this limitation. Unavailable or pending Memory/Activity mirrors remain unverified. Excerpt verification means matching the declared frozen source version, not checking a live vault or proving answer correctness.

The old Markdown-folder mode was removed because it omitted structured Memory and Activity and could not measure their production routing. To score already recorded online calls, use `--responses work/attempts.json` instead of `--snapshot` and `--clock`. Each record is `{id, attempt: {status: 'returned', result}}` or `{id, attempt: {status: 'error', message}}`. Missing records count as errors. Online results remain unverified and cannot pass the paired-snapshot gate.

Errors and invalid source ranges fail the command. `--min-coverage` adds an explicit coverage threshold. `--baseline-report` requires an identical snapshot, cases, clock, and evaluator identity, then fails any per-case coverage regression. Run the same evaluator revision in both code checkouts; copying only evaluation files into the baseline checkout does not change its retrieval source identity. Reports record the Git commit, dirty status, Node version, retrieval source hash, evaluator hash, pairing key, and semantic-result hash. Without a threshold or baseline, the run is diagnostic, not a recall-quality acceptance decision.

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

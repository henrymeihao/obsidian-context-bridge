# Annotated answer evaluation

`scripts/answer-evaluation.ts` implements `annotated-answer-claims-v1`, separately from evidence retrieval coverage. A correct source path does not prove a correct answer.

Before generating answers, freeze each expected fact's ID, value or unknown status, and supporting source ranges. Keep personal queries, source text and fact annotations outside public Git. Generate a structured answer with `asserted` claims and citations, or explicit `unknown` claims. Never pass expected facts to the answer generator.

`scoreAnswer` checks every required fact. Wrong values, unsupported assertions, missing facts, unannotated claims, duplicate IDs, invalid output and invocation errors fail the case. Citations must cover an annotated support range; a valid filename with the wrong lines is insufficient. `summarizeAnswers` retains failed calls and empty answers in the case denominator.

Run the fictional protocol tests with `npx tsx --test test/answer-evaluation.test.ts`.

This evaluator assumes the source annotations are correct. It does not verify their truth, infer natural-language entailment, extract undeclared claims from prose, or measure a model until actual model outputs are supplied. Do not report synthetic test success as model accuracy. Do not compare this protocol's scores with `evidence-groups-at5-v1` as if they were the same metric.

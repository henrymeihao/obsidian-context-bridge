# Exhaustive recall quality reference

`evaluate-consumption.ts --engine full-field-reference` preserves canonical SQL scope predicates, then ranks eligible records from their actual fields before each candidate cap. Notes carry real bodies instead of matched-token bags. The default `legacy` engine is unchanged.

This mode is a diagnostic, not a production index or performance optimization. It scans complete fields and transfers full note bodies. It recognizes the original question and the two existing retrospective probe plans; an unexpected plan or query shape fails rather than guessing. Facts, citations, gold, failure denominators and the frozen clock use the existing evaluation path.

Engine choice and code identity are recorded. Re-run the baseline and candidate with the same evaluator revision before paired comparisons. The scorer remains `evidence-groups-at5-v1`; an evaluator-identity change must not be hidden by rewriting an old report.

The current full-field scorer regressed six original cases after the adapter error was corrected. Complete fields alone do not establish semantic relevance. Do not enable this diagnostic as a production fix or claim lower cost from it.

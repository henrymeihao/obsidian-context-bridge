# Grounded answer replay

`provided-grounded-claims-v2` is separate from the v1 support-only protocol. It checks the frozen fact values and requires each asserted citation to stay inside a verified excerpt actually supplied to the answer generator. A large range that includes the annotated line but extends beyond the supplied source fails.

`scripts/evaluate-answers.ts` accepts private `--cases`, `--attempts`, `--provided` and `--out` files. Each attempt contains a case ID and an answered/error union. Each provided-source record contains the case ID and source ranges with `verifiedQuote`. Missing invocations remain errors in the denominator. Missing source inventories do not make citations valid. Duplicate or unknown record IDs fail setup. Reports are written once inside ignored `work/` with input hashes.

Freeze factual annotations and source text before answer generation. The answer generator receives only the question, its public output contract and retrieval evidence. Do not give it expected values, unknown labels or support annotations. Supplied excerpt verification belongs to the controller, not to the model's own output.

The command replays recorded attempts; it does not invoke a model. It assumes the frozen annotations and excerpt verification are correct and does not extract hidden claims from prose. Do not report replayed fixtures or an oracle-exposed manual answer as independent model accuracy.

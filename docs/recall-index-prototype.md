# Isolated recall-index prototype

`scripts/recall-index/` tests a candidate index on local copies. It is not imported by the Worker and is not a production migration.

Run `npm run test:recall-index` for synthetic mutation, rollback, root, source-version, normalization and local workerd checks. The candidate evaluator accepts `--snapshot`, `--cases`, `--clock` and `--out`. Use the existing private frozen case files. Output must remain in ignored `work/`; the evaluator refuses existing copy/report paths and verifies that the original file and copied canonical records are unchanged.

The index records canonical changes through SQL triggers. A separate processor publishes derived chunks and acknowledges the matching source sequence in one transaction. Pending or incompatible generations are not empty successful results. Metadata-only listing refreshes do not rebuild text. Source identifiers and versions are checked against the canonical stores.

Normalized fields are partitioned into overlapping chunks. Every derived row is checked against a 1,000,000-byte application budget before binding it. D1 documents a 2,000,000-byte row/string limit. Local workerd accepted an oversized single row during diagnosis, so local acceptance is not proof that a production request fits that limit.

Candidate inclusion is not final retrieval or answer accuracy. Temporal/type/topic/focus predicates, final scoring, live citations, production D1 batch publication and complete cost accounting still require integration and verification. Query plans must not drop necessary sources to make a cost number look better. Backfill, index writes, fallback work, included allowances, storage and Worker execution belong in the cost calculation.

Official limits and pricing references are `https://developers.cloudflare.com/d1/platform/limits/` and `https://developers.cloudflare.com/d1/platform/pricing/`.

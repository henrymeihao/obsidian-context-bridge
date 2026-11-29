# Conversation capture reliability

This update strengthens client instructions. It does not change the Worker, schema, OAuth scopes, Cron, or stored memories. Saving a Skill is not proof of automatic client invocation.

## Changes

- Select the Skill for reasoned personal preferences and concrete unresolved tradeoffs during ordinary advice, as well as for history retrieval.
- At the start of the Skill, evaluate capture before the final reply. Recall and compare context, retain available reasons and constraints, preserve considering versus confirmed, and execute the authorized write instead of promising to remember.
- Replace the blanket ChatGPT exclusion for unresolved ideas with an exclusion for bare questions and generic brainstorming. Keep the existing user rules and supporting files when updating installed copies.
- If a write is attempted, report its actual result using vault_synced. Do not add notices for every skipped turn.

For Codex installations whose persistent AGENTS.md mentions only Activity, merge a brief entry point into that file: when the user supplies a concrete personal situation, reasons, a viewpoint shift or unresolved tradeoff, read sync-shared-context and evaluate authorized Memory capture. Preserve existing instructions; the entry point does not grant personal-memory consent or add OAuth scopes.

## Validation on 2026-11-29

All model checks use fictional users and an isolated SQLite/WebDAV fixture through the actual Codex CLI. Selecting `chatgpt` loads the ChatGPT Skill source into that CLI; it does not test the ChatGPT frontend.

| Skill source | Scenario | Observed result |
| --- | --- | --- |
| ChatGPT | Concrete career tradeoff, undecided | Recall then one exploration/considering Memory; reasons and weekly time constraint retained; no Activity |
| ChatGPT | Preference with reasons from earlier projects | Recall then one confirmed preference with context; no Activity |
| Codex | Unchanged existing preference | Recall, no new write |
| ChatGPT | Generic comparison without personal context | No Memory or Activity |
| Codex | Completed local project tests, not deployed | Activity only; no personal Memory |

All five final checks passed, including fixture vault synchronization for writes. Skill validation, JavaScript syntax and diff whitespace checks passed. An additional Codex tradeoff trace also captured correctly; the initial assertion rejected equivalent uncertainty wording, so the assertion was corrected and the original trace retained. An old-Skill baseline also captured that tradeoff; this is not a measured capture-rate improvement claim.

Client installation and observation are separate: an installed Skill can still be skipped by the model. Real coverage requires comparing eligible source conversations with submitted events, including evidence of tool invocation, failure and synchronization. A new test record or a record count is not that denominator. Do not automatically backfill unseen conversations or fabricate production memories to pass validation.

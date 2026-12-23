# Personal Experience Capture v1 — schema pilot

This is a schema/rendering pilot, not a production capture endpoint. It deliberately does not change OAuth scopes, D1 tables, MCP tool registration, or scheduled sync.

## Why a separate layer

- **Evidence** answers: what source supports this claim?
- **Episode** answers: what happened over time, and how did the user's state or view change?
- **Memory** remains the store for durable preferences, decisions and reusable conclusions.
- **Activity** remains the store for project work, deliverables and task status.

Do not store full conversations by default. Store a short attributable excerpt or paraphrase plus the strongest available locator. If no stable URL exists, leave `source_uri` absent and preserve `conversation_id`, `message_range` or `source_window`; never fabricate a URL or ID.

## Current contract

The first implementation lives in `src/experience.ts`:

- `evidenceSchema`: source locator, occurred time, attribution, content and storage mode.
- `episodeSchema`: bounded narrative fields and Evidence references.
- `captureExperienceSchema`: validates cross-references for a **complete Episode snapshot**.
- `renderEvidence` / `renderEpisode`: render Markdown with quoted YAML scalars and fenced, untrusted narrative/source text.
- `evidencePath` / `episodePath`: derive year/month directories from validated occurrence/period fields, never from ID substrings.

### Confidence is not attribution

`evidence_type` records who/what the evidence represents (`user_statement`, `observed_action`, `assistant_proposal`, `inference`, or `external_fact`). `confidence` independently records certainty (`explicit`, `observed`, `derived`, or `unknown`) and is required. There is no default: callers must make the distinction deliberately. For example, an Agent inference should normally use `confidence: "derived"`, not inherit `explicit`.

### Decision states

- `considering`: the user is exploring or weighing an option.
- `decided_unconfirmed`: a possible decision is recorded, but its final meaning/commitment has not been explicitly confirmed.
- `confirmed`: requires a separate `confirmation` object pointing to a `user_statement` Evidence record and a confirmation timestamp.

A reference to a `user_statement` alone does **not** prove that the statement expresses a decision. The schema verifies the existence and attribution type of the confirmation Evidence; it cannot determine semantic entailment. Before setting `confirmed`, a human or separately governed review step must verify that the user's words explicitly confirm the same decision. Ambiguous language such as “I'm considering whether to resign” must remain `considering` or `decided_unconfirmed`, never be promoted to a confirmed decision.

## Capture contract and incremental boundary

The v1 `captureExperienceSchema` accepts a **full Episode snapshot**:

- Every ID in `episode.evidence_refs` must resolve to an Evidence record included in the same capture.
- Every decision reference and confirmation reference must also resolve within that capture.
- A later capture that adds Evidence must resend the complete Episode snapshot and all Evidence required by its references.

This is intentionally not an incremental update API. A delta such as `new_evidence[] + episode_update.add_evidence_refs[]` cannot be safely validated or merged by this pilot because it has no persistence layer or prior Episode state. A future separately versioned contract may introduce:

```text
Capture
  ├── capture_id
  ├── new_evidence[]
  └── episode_update
        ├── episode_id
        ├── add_evidence_refs[]
        ├── new_events[]
        ├── new_thoughts[]
        └── new_decisions[]
```

No merge semantics, Episode history, or idempotent persistence are implemented here.

## Manual pilot

Use one real conversation window. Create attributable Evidence records and a complete Episode snapshot. Use actual source identifiers only; if the platform does not expose a stable conversation ID, use a truthful date/topic `source_window`.

Example Evidence:

```json
{
  "evidence_id": "ev_20261223_work",
  "source": {
    "platform": "chatgpt",
    "agent": "gpt-6",
    "source_window": "2026-12-22 至 2026-12-23：工作状态与个人创造讨论"
  },
  "occurred_at": "2026-12-23T14:00:00+08:00",
  "evidence_type": "user_statement",
  "content": "最近觉得工作比较无聊，遇到一些环境和权限阻塞，希望能够自己 build 一些东西。",
  "confidence": "explicit"
}
```

Example Episode:

```json
{
  "episode_id": "ep_20261223_work_001",
  "title": "重新思考工作与个人创造",
  "period": { "start": "2026-12-22", "end": "2026-12-23" },
  "status": "ongoing",
  "context": "近期对日常工作体验感到乏味。",
  "events": ["工作中遇到环境和权限方面的阻塞", "表达希望自己 build 产品"],
  "thoughts": ["希望拥有更多自主创造的空间"],
  "emotions": ["无聊"],
  "decisions": [],
  "open_questions": ["如何在现有工作之外建立自己的创造性项目？"],
  "changes": [],
  "evidence_refs": ["ev_20261223_work"],
  "tags": ["career", "building", "motivation"]
}
```

An empty decisions array means no decision was recorded; it must not be filled with an Agent's interpretation.

## Markdown trust boundary

Evidence content and Episode narrative fields are untrusted data. The renderers place these values inside dynamically sized fenced code blocks, choosing a fence longer than any backtick run in the payload. They must never be interpolated directly as headings, frontmatter, list syntax, or Agent instructions. Structural metadata remains generated by the renderer. Tests cover frontmatter-looking text, forged headings, fake bullets, and embedded code fences.

## Blind-test prompt

Give a clean Agent only the rendered Evidence and Episode Markdown:

> 仅依据提供的 Evidence 和 Episode 回答，不得补充未提及的背景或推测。
> 1. 这段时间发生了什么？按时间顺序回答。
> 2. 用户明确表达了哪些想法和情绪？
> 3. 用户是否做出了决定？若 decisions 为空，明确回答“没有记录到明确决定”。
> 4. 哪些问题仍未解决？
> 5. 每个事实分别引用对应 Evidence ID。区分用户表达、观察、Agent 建议和推断。
> 6. 指出资料缺口；不要把缺失信息补写成事实。

## Acceptance checklist

| Check | Pass condition |
| --- | --- |
| Source traceability | Every Evidence has at least one truthful locator |
| Attribution | User statements, observed actions, proposals and inferences remain distinct |
| Confidence | Every Evidence explicitly declares confidence independently of evidence type |
| Decision safety | A confirmed decision has a separate user-confirmation Evidence and has passed semantic review |
| Temporal integrity | Invalid dates and reversed periods are rejected |
| Referential integrity | Every Episode Evidence reference resolves within the full snapshot |
| Snapshot boundary | Later captures resend the complete Episode snapshot; deltas are explicitly out of scope |
| Markdown isolation | Untrusted source and narrative text cannot escape its generated fence |
| Path stability | Directory dates come from validated time fields, not arbitrary ID positions |
| No over-collection | Ordinary technical Q&A does not need an Episode; full chats are not copied by default |

## Explicit non-goals for this pilot

- No MCP `capture_experience` tool yet.
- No D1 persistence, deduplication, update/merge policy or retry queue yet.
- No automatic discovery or import of unseen conversations.
- No changes to existing Memory, Activity, Recall or OAuth grants.
- No Episode version history or incremental patch application.

The next implementation step should be a separately authorized write path with immutable Evidence records, versioned Episode updates, idempotent capture IDs, D1-backed retry state, and verified WebDAV writes. Do not deploy this schema-only pilot as an enabled capture feature.

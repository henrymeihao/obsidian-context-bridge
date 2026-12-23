# Personal Experience Capture v1 — schema pilot

This is a schema/rendering pilot, not a production capture endpoint. It deliberately does not change OAuth scopes, D1 tables, MCP tool registration, or scheduled sync.

## Why a separate layer

- **Evidence** answers: what source supports this claim?
- **Episode** answers: what happened over time, and how did the user's state or view change?
- **Memory** remains the store for durable preferences, decisions and reusable conclusions.
- **Activity** remains the store for project work, deliverables and task status.

Do not store full conversations by default. Store a short attributable excerpt or paraphrase plus the strongest available locator. If no stable URL exists, leave \`source_uri\` absent and preserve \`conversation_id\`, \`message_range\` or \`source_window\`; never fabricate a URL or ID.

## Current contract

The first implementation lives in \`src/experience.ts\`:

- \`evidenceSchema\`: source locator, occurred time, attribution, content and storage mode.
- \`episodeSchema\`: bounded narrative fields and Evidence references.
- \`captureExperienceSchema\`: validates cross-references and prevents a \`decided\` item from being supported only by an Agent proposal or inference.
- \`renderEvidence\` / \`renderEpisode\`: render Markdown with quoted YAML scalar values.
- \`evidencePath\` / \`episodePath\`: deterministic vault-relative paths.

The capture envelope requires a caller-generated stable \`capture_id\`; retries must reuse the same ID and exact payload when the future persistence layer is implemented. This pilot does not yet provide idempotent storage.

## Manual pilot

Use one real conversation window. Create one Evidence record and one Episode record. Use actual source identifiers only; if the platform does not expose a stable conversation ID, use a truthful date/topic \`source_window\`.

Example Evidence:

\`\`\`json
{
  "evidence_id": "ev_20261223_work",
  "source": {
    "platform": "chatgpt",
    "agent": "gpt-6",
    "source_window": "2026-12-22 至 2026-12-23：工作状态与个人创造讨论"
  },
  "occurred_at": "2026-12-23T14:00:00+08:00",
  "evidence_type": "user_statement",
  "content": "最近觉得工作比较无聊，遇到一些环境和权限阻塞，希望能够自己 build 一些东西。"
}
\`\`\`

Example Episode:

\`\`\`json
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
\`\`\`

Do not create a \`decided\` item unless an Evidence item of type \`user_statement\` explicitly supports it. An empty decisions array means no decision was recorded; it must not be filled with an Agent's interpretation.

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
| Decision safety | A decision is supported by an explicit user statement |
| Temporal integrity | Invalid dates and reversed periods are rejected |
| Referential integrity | Every Episode Evidence reference resolves within the capture |
| Incremental narrative | Later captures can reference the same Episode ID without duplicating the Episode |
| No over-collection | Ordinary technical Q&A does not need an Episode; full chats are not copied by default |

## Explicit non-goals for this pilot

- No MCP \`capture_experience\` tool yet.
- No D1 persistence, deduplication, update/merge policy or retry queue yet.
- No automatic discovery or import of unseen conversations.
- No changes to existing Memory, Activity, Recall or OAuth grants.

The next implementation step should be a separately authorized write path with immutable Evidence records, versioned Episode updates, idempotent capture IDs, D1-backed retry state, and verified WebDAV writes. Do not deploy this schema-only pilot as an enabled capture feature.

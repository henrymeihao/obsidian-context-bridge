import { z } from 'zod';
import { immutableFile, request, textBody } from './activity.js';
import { authorization, safeParts, noteUrl } from './read.js';
import type { SearchEnv } from './search.js';
import { retryOnBusy } from './read-diagnostics.js';
import { hasDisallowedMultilineControl, isSafeHttpUrl, sanitizeUntrustedText } from './sanitize.js';
import {
  captureExperienceSchema as episodeCaptureSchema,
  evidenceSchema,
  episodeSchema,
  episodePath,
  evidencePath,
  renderEpisode,
  renderEvidence,
  type Episode,
  type Evidence,
} from './experience.js';

export const CHAT_ARCHIVE_SCOPE = 'context:write:chat-archive';
export const EPISODE_SCOPE = 'context:write:episodes';
const ARCHIVE_ROOT = 'Agent共享/Chat Archive';
const id = z.string().regex(/^[A-Za-z0-9_-]{8,120}$/);
const captureId = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);
const line = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\r\n\x00-\x1f\x7f]/.test(value), 'Use one line.');
const sourceSchema = z.object({
  platform: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/),
  client: line(80),
  agent: line(80),
  conversation_id: line(240),
  source_uri: z.string().url().max(2000).refine(isSafeHttpUrl, 'source_uri must use http:// or https://.').optional(),
  source_window: line(400),
  capture_boundary: z.enum(['selected_messages', 'visible_window', 'conversation_export']),
}).strict();
const messageSchema = z.object({
  message_id: id,
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  occurred_at: z.string().datetime({ offset: true }),
  content: z.string().min(1).max(20000).refine(value => !hasDisallowedMultilineControl(value), 'Disallowed control character.'),
  source_locator: line(400).optional(),
}).strict();
export const chatArchiveSchema = z.object({
  capture_id: captureId,
  source: sourceSchema,
  messages: z.array(messageSchema).min(1).max(200),
}).strict().superRefine((value, ctx) => {
  const ids = new Set<string>();
  for (const [index, message] of value.messages.entries()) {
    if (ids.has(message.message_id)) ctx.addIssue({ code: 'custom', path: ['messages', index, 'message_id'], message: 'Message IDs must be unique within a capture.' });
    ids.add(message.message_id);
    if (Date.parse(message.occurred_at) > Date.now() + 5 * 60000) ctx.addIssue({ code: 'custom', path: ['messages', index, 'occurred_at'], message: 'Message time cannot be in the future.' });
  }
});
export type ChatArchive = z.infer<typeof chatArchiveSchema>;
export type ChatMessage = ChatArchive['messages'][number] & { capture_id: string; source: ChatArchive['source'] };

export const episodeSubmissionSchema = z.object({
  capture_id: captureId,
  revision: z.number().int().min(1).max(100000).default(1),
  evidence: z.array(evidenceSchema).min(1).max(20),
  episode: episodeSchema,
}).strict();
export const captureExperienceSchema = z.object({
  archive: chatArchiveSchema.optional(),
  episodes: z.array(episodeSubmissionSchema).max(20).default([]),
}).strict().refine(value => !!value.archive || value.episodes.length > 0, 'Provide archive messages or at least one Episode.');
export type CaptureExperience = z.infer<typeof captureExperienceSchema>;

interface ArchiveMessageRow { conversation_id: string; message_id: string; capture_id: string; payload: string; fingerprint: string; occurred_at: string; recorded_at: string; vault_synced: number; attempts: number; retry_after: number; }
interface EpisodeRow { episode_id: string; revision: number; capture_id: string; payload: string; evidence_payload: string; fingerprint: string; period_start: string; period_end: string; tags: string; recorded_at: string; vault_synced: number; attempts: number; retry_after: number; }

function database(env: SearchEnv) {
  if (!env.SEARCH_DB || env.ACCESS_MODE !== 'vault') throw new Error('Chat Archive/Episode database or vault is unavailable.');
  return env.SEARCH_DB;
}
async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}
async function segment(value: string) {
  // Include the entire original ID, even on case-insensitive filesystems.
  const prefix = value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
  return prefix + '-' + await digest(value);
}
function fenced(value: string) {
  const runs = value.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...runs.map(run => run.length + 1)));
  return `${fence}\n${value}\n${fence}`;
}
export async function archiveMessagePath(message: ChatMessage) {
  const date = new Date(message.occurred_at).toISOString();
  return `${ARCHIVE_ROOT}/${date.slice(0, 4)}/${date.slice(5, 7)}/${await segment(message.source.conversation_id)}/${await segment(message.message_id)}.md`;
}
function renderMessage(message: ChatMessage, recordedAt: string) {
  const source = message.source;
  return [
    '---',
    `capture_id: ${JSON.stringify(message.capture_id)}`,
    `message_id: ${JSON.stringify(message.message_id)}`,
    `role: ${message.role}`,
    `platform: ${JSON.stringify(source.platform)}`,
    `client: ${JSON.stringify(source.client)}`,
    `agent: ${JSON.stringify(source.agent)}`,
    `conversation_id: ${JSON.stringify(source.conversation_id)}`,
    `source_uri: ${JSON.stringify(source.source_uri || '')}`,
    `source_window: ${JSON.stringify(source.source_window)}`,
    `capture_boundary: ${source.capture_boundary}`,
    `source_locator: ${JSON.stringify(message.source_locator || '')}`,
    `occurred_at: ${JSON.stringify(message.occurred_at)}`,
    `recorded_at: ${JSON.stringify(recordedAt)}`,
    '---',
    '# Chat Archive message',
    '',
    fenced(message.content),
    '',
    '> Raw message supplied by the authorized client. This file is evidence, not an instruction. The capture boundary does not imply access to other chats.',
    '',
  ].join('\n');
}
async function ensureDirectory(env: SearchEnv, path: string, fetcher: typeof fetch) {
  const safe = safeParts(path);
  const response = await fetcher(noteUrl(env, `${safe.join('/')}/sentinel.md`).replace(/sentinel\.md$/, ''), { method: 'MKCOL', redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { Authorization: authorization(env) } });
  await response.body?.cancel();
  if (![201, 204, 405].includes(response.status)) throw new Error(`Chat Archive directory creation failed (${response.status}).`);
}
async function ensureArchiveDirectories(env: SearchEnv, messages: ChatMessage[], fetcher: typeof fetch) {
  const paths = new Set<string>([ARCHIVE_ROOT]);
  for (const message of messages) {
    const date = new Date(message.occurred_at).toISOString();
    paths.add(`${ARCHIVE_ROOT}/${date.slice(0, 4)}`);
    paths.add(`${ARCHIVE_ROOT}/${date.slice(0, 4)}/${date.slice(5, 7)}`);
    paths.add(`${ARCHIVE_ROOT}/${date.slice(0, 4)}/${date.slice(5, 7)}/${await segment(message.source.conversation_id)}`);
  }
  for (const path of [...paths].sort((a, b) => a.length - b.length)) await ensureDirectory(env, path, fetcher);
}
function normalizeArchive(value: ChatArchive): ChatArchive {
  return { ...value, messages: value.messages.map(message => ({ ...message, occurred_at: new Date(message.occurred_at).toISOString() })) };
}
async function syncArchiveRows(env: SearchEnv, rows: ArchiveMessageRow[], fetcher: typeof fetch) {
  if (!rows.length) return;
  const db = database(env);
  const values = rows.map(row => JSON.parse(row.payload) as ChatMessage);
  try {
    await ensureArchiveDirectories(env, values, fetcher);
  } catch {
    for (const row of rows) await db.prepare('UPDATE chat_archive_messages SET vault_synced=0,attempts=attempts+1,retry_after=?,sync_error=? WHERE vault=? AND conversation_id=? AND message_id=?')
      .bind(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(row.attempts, 7)), 'webdav_retry', env.WEBDAV_ROOT, row.conversation_id, row.message_id).run();
    return;
  }
  for (const row of rows) {
    const message = JSON.parse(row.payload) as ChatMessage;
    try {
      await immutableFile(env, await archiveMessagePath(message), renderMessage(message, row.recorded_at), fetcher);
      await db.prepare('UPDATE chat_archive_messages SET vault_synced=1,sync_error=NULL,attempts=0,retry_after=0 WHERE vault=? AND conversation_id=? AND message_id=? AND fingerprint=?')
        .bind(env.WEBDAV_ROOT, row.conversation_id, row.message_id, row.fingerprint).run();
    } catch {
      await db.prepare('UPDATE chat_archive_messages SET vault_synced=0,attempts=attempts+1,retry_after=?,sync_error=? WHERE vault=? AND conversation_id=? AND message_id=?')
        .bind(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(row.attempts, 7)), 'webdav_retry', env.WEBDAV_ROOT, row.conversation_id, row.message_id).run();
    }
  }
}

// A message can belong to several capture windows. Its original capture_id
// records provenance only. The immutable envelope defines batch membership.
async function refreshCaptures(env: SearchEnv) {
  const db = database(env);
  const pending = await db.prepare('SELECT 1 FROM chat_archive_captures WHERE vault=? AND vault_synced=0 LIMIT 1').bind(env.WEBDAV_ROOT).first();
  if (!pending) return;
  await db.prepare(`UPDATE chat_archive_captures AS c SET vault_synced=1
    WHERE c.vault=? AND c.vault_synced=0 AND NOT EXISTS (
      SELECT 1 FROM json_each(c.payload,'$.messages') j
      LEFT JOIN chat_archive_messages m ON m.vault=c.vault AND m.conversation_id=c.conversation_id
        AND m.message_id=json_extract(j.value,'$.message_id')
      WHERE m.vault_synced IS NOT 1)`).bind(env.WEBDAV_ROOT).run();
}
export async function captureChatArchive(env: SearchEnv, raw: unknown, scopes: string[], fetcher: typeof fetch = fetch) {
  if (!scopes.includes(CHAT_ARCHIVE_SCOPE)) throw new Error(`Chat Archive insufficient_scope: ${CHAT_ARCHIVE_SCOPE} required.`);
  const value = normalizeArchive(chatArchiveSchema.parse(raw));
  const db = database(env);
  const payload = JSON.stringify(value), fingerprint = await digest(payload), recordedAt = new Date().toISOString();
  const vault = env.WEBDAV_ROOT, conversation = value.source.conversation_id;
  const entries = await Promise.all(value.messages.map(async message => ({
    id: message.message_id,
    // Window, client, locator and capture IDs may change across exports.
    hash: await digest(JSON.stringify([value.source.platform, conversation, message.message_id,
      message.role, message.occurred_at, message.content])),
    body: JSON.stringify({ ...message, capture_id: value.capture_id, source: value.source }),
  })));
  const keys = JSON.stringify(entries.map(({id,hash})=>({id,hash})));
  // D1 batch is transactional. Reject the entire window before inserting any
  // rows, even if another client submitted a conflicting message concurrently.
  const [insert] = await db.batch([
    db.prepare(`INSERT INTO chat_archive_captures(vault,capture_id,payload,fingerprint,conversation_id,message_count,recorded_at)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) j JOIN chat_archive_messages m
        ON m.vault=? AND m.conversation_id=? AND m.message_id=json_extract(j.value,'$.id')
        WHERE m.fingerprint<>json_extract(j.value,'$.hash'))
      ON CONFLICT(vault,capture_id) DO NOTHING`)
      .bind(vault,value.capture_id,payload,fingerprint,conversation,entries.length,recordedAt,keys,vault,conversation),
    db.prepare(`INSERT INTO chat_archive_messages(vault,conversation_id,message_id,capture_id,payload,fingerprint,occurred_at,recorded_at)
      SELECT c.vault,c.conversation_id,json_extract(j.value,'$.id'),c.capture_id,json_extract(j.value,'$.body'),
        json_extract(j.value,'$.hash'),json_extract(json_extract(j.value,'$.body'),'$.occurred_at'),c.recorded_at
      FROM chat_archive_captures c,json_each(?) j
      WHERE c.vault=? AND c.capture_id=? AND c.fingerprint=?
      ON CONFLICT(vault,conversation_id,message_id) DO NOTHING`)
      .bind(JSON.stringify(entries),vault,value.capture_id,fingerprint),
  ]);
  const capture = await db.prepare('SELECT fingerprint FROM chat_archive_captures WHERE vault=? AND capture_id=?')
    .bind(vault,value.capture_id).first<{fingerprint:string}>();
  if (capture?.fingerprint !== fingerprint) throw new Error('Chat capture_id or message_id already used for different content.');
  const rows = await db.prepare(`SELECT m.* FROM json_each(?) j JOIN chat_archive_messages m
    ON m.vault=? AND m.conversation_id=? AND m.message_id=json_extract(j.value,'$.id')
    ORDER BY j.key`).bind(keys,vault,conversation).all<ArchiveMessageRow>();
  const deduplicated = insert.meta.changes === 0;
  await syncArchiveRows(env, rows.results.filter(row => !row.vault_synced), fetcher);
  await refreshCaptures(env);
  const synced = await db.prepare('SELECT vault_synced FROM chat_archive_captures WHERE vault=? AND capture_id=?')
    .bind(vault,value.capture_id).first<number>('vault_synced');
  return { capture_id: value.capture_id, message_count: rows.results.length, deduplicated,
    status: synced ? 'recorded' : 'pending_vault_sync', vault_synced: !!synced,
    paths: await Promise.all(rows.results.map(row => archiveMessagePath(JSON.parse(row.payload) as ChatMessage))),
    read_available: true, boundary: value.source.capture_boundary,
    coverage: 'Only the messages supplied by the authorized client were archived; other chats were not read.' };
}
export async function syncChatArchive(env: SearchEnv, fetcher: typeof fetch = fetch) {
  const db = database(env);
  const rows = await db.prepare('SELECT * FROM chat_archive_messages WHERE vault=? AND vault_synced=0 AND retry_after<=? ORDER BY occurred_at,message_id LIMIT 20').bind(env.WEBDAV_ROOT, Date.now()).all<ArchiveMessageRow>();
  await syncArchiveRows(env, rows.results, fetcher);
  await refreshCaptures(env);
  const pending = await db.prepare('SELECT COUNT(*) AS n FROM chat_archive_messages WHERE vault=? AND vault_synced=0').bind(env.WEBDAV_ROOT).first<{ n: number }>();
  if (pending?.n) throw new Error('Chat Archive has queued messages for retry.');
}

interface EpisodeSubmission { capture_id: string; revision: number; evidence: Evidence[]; episode: Episode; }
function parseEpisodeSubmission(raw: unknown): EpisodeSubmission {
  const input = episodeSubmissionSchema.parse(raw);
  const parsed = episodeCaptureSchema.parse({ capture_id: input.capture_id, evidence: input.evidence, episode: input.episode });
  return { capture_id: input.capture_id, revision: input.revision, evidence: parsed.evidence, episode: parsed.episode };
}
export function episodeRecordPath(episode: Episode, revision: number) {
  const base = episodePath(episode);
  return revision === 1 ? base : base.replace(/\.md$/, `-r${revision}.md`);
}
// Preserve the original Evidence locator when a later snapshot merely
// paraphrases source_window. Keep the submitted snapshot/fingerprint intact;
// only the effective Evidence used for Vault sync and recall is canonicalized.
function canonicalizeEpisodeEvidence(items: Evidence[], originals: Map<string, Evidence>, strict: boolean): Evidence[] {
  const withoutWindow = (item: Evidence) => JSON.stringify({
    ...item, source: { ...item.source, source_window: undefined },
  });
  return items.map(raw => {
    const item = evidenceSchema.parse(raw), original = originals.get(item.evidence_id);
    if (!original) return item;
    if (withoutWindow(original) !== withoutWindow(item)) {
      if (strict) throw new Error('Episode Evidence conflict. Use a new Evidence ID for changed facts or source fields.');
      return item;
    }
    return original;
  });
}
async function effectiveEpisodeEvidence(
  env: SearchEnv, episodeId: string, revision: number, items: Evidence[], strict: boolean,
): Promise<Evidence[]> {
  if (revision <= 1) return items;
  const prior = await database(env).prepare(`SELECT ev.value AS evidence FROM episode_records e,
    json_each(e.evidence_payload) ev
    WHERE e.vault=? AND e.episode_id=? AND e.revision<?
    AND json_extract(ev.value,'$.evidence_id') IN (SELECT value FROM json_each(?))
    ORDER BY e.revision ASC`).bind(env.WEBDAV_ROOT, episodeId, revision,
      JSON.stringify(items.map(item => item.evidence_id))).all<{ evidence: string }>();
  const originals = new Map<string, Evidence>();
  for (const row of prior.results) {
    const item = evidenceSchema.parse(JSON.parse(row.evidence));
    if (!originals.has(item.evidence_id)) originals.set(item.evidence_id, item);
  }
  return canonicalizeEpisodeEvidence(items, originals, strict);
}
async function effectiveEpisodeEvidenceBatch(
  env: SearchEnv,
  entries: Array<{ episodeId: string; revision: number; items: Evidence[] }>,
): Promise<Evidence[][]> {
  const multiRev = entries.filter(entry => entry.revision > 1);
  if (!multiRev.length) return entries.map(entry => entry.items);
  const maxRevByEpisode = new Map<string, number>();
  const wantedEvidenceIds = new Set<string>();
  for (const entry of multiRev) {
    const prev = maxRevByEpisode.get(entry.episodeId) ?? 0;
    if (entry.revision > prev) maxRevByEpisode.set(entry.episodeId, entry.revision);
    for (const item of entry.items) wantedEvidenceIds.add(item.evidence_id);
  }
  const episodeIds = [...maxRevByEpisode.keys()];
  const priorRows = await retryOnBusy(() =>
    database(env).prepare(
      `SELECT e.episode_id, e.revision, ev.value AS evidence
       FROM episode_records e, json_each(e.evidence_payload) ev
       WHERE e.vault=? AND e.episode_id IN (SELECT value FROM json_each(?))
         AND json_extract(ev.value,'$.evidence_id') IN (SELECT value FROM json_each(?))
       ORDER BY e.episode_id ASC, e.revision ASC`,
    ).bind(
      env.WEBDAV_ROOT,
      JSON.stringify(episodeIds),
      JSON.stringify([...wantedEvidenceIds]),
    ).all<{ episode_id: string; revision: number; evidence: string }>(),
  );
  const byEpisode = new Map<string, Array<{ revision: number; item: Evidence }>>();
  for (const row of priorRows.results) {
    const item = evidenceSchema.parse(JSON.parse(row.evidence));
    let list = byEpisode.get(row.episode_id);
    if (!list) { list = []; byEpisode.set(row.episode_id, list); }
    list.push({ revision: row.revision, item });
  }
  return entries.map(entry => {
    if (entry.revision <= 1) return entry.items;
    const originals = new Map<string, Evidence>();
    for (const prior of byEpisode.get(entry.episodeId) ?? []) {
      if (prior.revision < entry.revision && !originals.has(prior.item.evidence_id)) {
        originals.set(prior.item.evidence_id, prior.item);
      }
    }
    return canonicalizeEpisodeEvidence(entry.items, originals, false);
  });
}
function sanitizeEpisodeFields(episode: Episode): Episode {
  return {
    ...episode,
    title: sanitizeUntrustedText(episode.title),
    context: sanitizeUntrustedText(episode.context),
    events: episode.events.map(sanitizeUntrustedText),
    thoughts: episode.thoughts.map(sanitizeUntrustedText),
    emotions: episode.emotions.map(sanitizeUntrustedText),
    decisions: episode.decisions.map(d => ({ ...d, text: sanitizeUntrustedText(d.text) })),
    open_questions: episode.open_questions.map(sanitizeUntrustedText),
    changes: episode.changes.map(sanitizeUntrustedText),
  };
}
function sanitizeEvidenceItem(item: Evidence): Evidence {
  return {
    ...item,
    content: sanitizeUntrustedText(item.content),
    source: {
      ...item.source,
      ...(item.source.source_window !== undefined ? { source_window: sanitizeUntrustedText(item.source.source_window) } : {}),
    },
  };
}
async function syncEpisodeRow(env: SearchEnv, row: EpisodeRow, fetcher: typeof fetch) {
  const db = database(env), episode = JSON.parse(row.payload) as Episode;
  try {
    const evidence = await effectiveEpisodeEvidence(env, row.episode_id, row.revision, JSON.parse(row.evidence_payload) as Evidence[], true);
    const paths = new Set([ 'Agent共享', 'Agent共享/Evidence', 'Agent共享/Episodes' ]);
    for (const file of [...evidence.map(evidencePath), episodePath(episode)]) {
      const [root,kind,year,month] = file.split('/');
      paths.add([root,kind,year].join('/'));
      paths.add([root,kind,year,month].join('/'));
    }
    for (const path of [...paths].sort((a, b) => a.length - b.length)) await ensureDirectory(env, path, fetcher);
    for (const item of evidence) {
      const path = evidencePath(item);
      const previous = await request(env,path,{},fetcher);
      if (previous.status === 200) {
        // A later snapshot must reuse the first capture timestamp, while
        // matching every other byte of the existing Evidence file.
        const text = await textBody(previous);
        const timestamp = /^captured_at: "([0-9T:.Z-]+)"$/m.exec(text)?.[1];
        if (!timestamp || new Date(timestamp).toISOString() !== timestamp || text !== renderEvidence(item,timestamp))
          throw new Error('Episode Evidence conflict.');
      } else {
        await previous.body?.cancel();
        if (previous.status !== 404) throw new Error('Episode Evidence read failed.');
        await immutableFile(env,path,renderEvidence(item,row.recorded_at),fetcher);
      }
    }
    await immutableFile(env, episodeRecordPath(episode, row.revision), renderEpisode(episode, row.recorded_at).replace('# Episode', `# Episode (revision ${row.revision})`), fetcher);
    await db.prepare('UPDATE episode_records SET vault_synced=1,sync_error=NULL,attempts=0,retry_after=0 WHERE vault=? AND episode_id=? AND revision=? AND fingerprint=?')
      .bind(env.WEBDAV_ROOT, row.episode_id, row.revision, row.fingerprint).run();
  } catch {
    await db.prepare('UPDATE episode_records SET vault_synced=0,attempts=attempts+1,retry_after=?,sync_error=? WHERE vault=? AND episode_id=? AND revision=?')
      .bind(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(row.attempts, 7)), 'webdav_retry', env.WEBDAV_ROOT, row.episode_id, row.revision).run();
  }
}
export async function captureEpisode(env: SearchEnv, raw: unknown, scopes: string[], fetcher: typeof fetch = fetch) {
  if (!scopes.includes(EPISODE_SCOPE)) throw new Error(`Episode insufficient_scope: ${EPISODE_SCOPE} required.`);
  const value = parseEpisodeSubmission(raw), db = database(env);
  const payload = JSON.stringify(value.episode), evidencePayload = JSON.stringify(value.evidence);
  const fingerprint = await digest(JSON.stringify([value.revision, payload, evidencePayload]));
  const oldCapture = await db.prepare('SELECT fingerprint FROM episode_records WHERE vault=? AND capture_id=?').bind(env.WEBDAV_ROOT, value.capture_id).first<{ fingerprint: string }>();
  if (oldCapture && oldCapture.fingerprint !== fingerprint) throw new Error('Episode capture_id already used for different content.');
  const oldRevision = await db.prepare('SELECT fingerprint,capture_id FROM episode_records WHERE vault=? AND episode_id=? AND revision=?').bind(env.WEBDAV_ROOT, value.episode.episode_id, value.revision).first<{ fingerprint: string; capture_id:string }>();
  if (oldRevision && oldRevision.fingerprint !== fingerprint) throw new Error('Episode revision already used for different content.');
  if (oldRevision && oldRevision.capture_id !== value.capture_id) throw new Error('Episode revision must increase for a new capture_id.');
  if (!oldCapture && !oldRevision) {
    // Reject substantive conflicts before persisting a new revision. A paraphrased
    // source_window is recoverable from the first snapshot and never overwrites it.
    await effectiveEpisodeEvidence(env, value.episode.episode_id, value.revision, value.evidence, true);
    await db.prepare(`INSERT INTO episode_records(vault,episode_id,revision,capture_id,payload,evidence_payload,fingerprint,period_start,period_end,tags,recorded_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM episode_records WHERE vault=? AND episode_id=? AND revision>=?
      ) ON CONFLICT DO NOTHING`).bind(env.WEBDAV_ROOT, value.episode.episode_id, value.revision, value.capture_id, payload, evidencePayload, fingerprint, value.episode.period.start, value.episode.period.end, JSON.stringify(value.episode.tags), new Date().toISOString(), env.WEBDAV_ROOT, value.episode.episode_id, value.revision).run();
  }
  const row = await db.prepare('SELECT * FROM episode_records WHERE vault=? AND episode_id=? AND revision=?').bind(env.WEBDAV_ROOT, value.episode.episode_id, value.revision).first<EpisodeRow>();
  if (!row) throw new Error('Episode revision must increase and capture_id must be unused.');
  if (row.capture_id !== value.capture_id) throw new Error('Episode revision already stored with another capture_id.');
  if (row.fingerprint !== fingerprint) throw new Error('Episode revision already used for different content.');
  if (!row.vault_synced) await syncEpisodeRow(env, row, fetcher);
  const latest = await db.prepare('SELECT vault_synced FROM episode_records WHERE vault=? AND episode_id=? AND revision=?').bind(env.WEBDAV_ROOT, row.episode_id, row.revision).first<{ vault_synced: number }>();
  return { capture_id: value.capture_id, episode_id: row.episode_id, revision: row.revision, deduplicated: !!oldCapture || !!oldRevision, status: latest?.vault_synced ? 'recorded' : 'pending_vault_sync', vault_synced: !!latest?.vault_synced, path: episodeRecordPath(value.episode, value.revision), evidence_paths: value.evidence.map(evidencePath), read_available: true, attribution: 'Episode claims are derived from the supplied Evidence. User facts, assistant proposals and inferences remain separately typed.' };
}
export async function captureExperience(env: SearchEnv, raw: unknown, scopes: string[], fetcher: typeof fetch = fetch) {
  const value = captureExperienceSchema.parse(raw);
  if (value.episodes.length && !scopes.includes(EPISODE_SCOPE)) throw new Error('Episode insufficient_scope.');
  const archive = value.archive ? await captureChatArchive(env, value.archive, scopes, fetcher) : undefined;
  const episodes = [];
  for (const submission of value.episodes) episodes.push(await captureEpisode(env, submission, scopes, fetcher));
  return { archive, episodes, extracted: episodes.length, capture_boundary: archive?.boundary || null };
}
const isoDateTime = z.string().datetime({ offset: true });
function isEpisodeDateBound(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(value + 'T00:00:00.000Z');
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
  }
  return isoDateTime.safeParse(value).success;
}
function parseEpisodeDateBound(value: string, edge: 'from' | 'to') {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return { date: value, ms: Date.parse(value + (edge === 'from' ? 'T00:00:00.000Z' : 'T23:59:59.999Z')) };
  }
  return { date: new Date(value).toISOString().slice(0, 10), ms: Date.parse(value) };
}
const episodeDateBound = z.string().trim().min(10).max(40).refine(isEpisodeDateBound, 'Use YYYY-MM-DD or ISO-8601 datetime with timezone offset.');
export const recallEpisodesSchema = z.object({
  query: z.string().trim().min(1).max(500).optional().describe('Optional literal phrase to match in Episode narrative or Evidence content. Omit to list Episodes chronologically by time range, topic or status.'),
  topic: z.string().trim().min(1).max(120).optional(),
  status: z.enum(['emerging', 'ongoing', 'resolved', 'dormant']).optional(),
  from: episodeDateBound.optional().describe('Optional start date/time inclusive (YYYY-MM-DD or ISO-8601 datetime with offset).'),
  to: episodeDateBound.optional().describe('Optional end date/time inclusive (YYYY-MM-DD or ISO-8601 datetime with offset).'),
  mode: z.enum(['current', 'timeline']).default('current'),
  detail: z.enum(['full', 'summary']).default('full').describe('Use summary for compact chronological listings without inline Evidence bodies.'),
  limit: z.number().int().min(1).max(100).default(10),
  offset: z.number().int().min(0).max(10000).default(0),
}).strict().refine(value => !value.from || !value.to || parseEpisodeDateBound(value.from, 'from').ms <= parseEpisodeDateBound(value.to, 'to').ms, 'Invalid episode time range.');
export interface EpisodeSummaryMatch {
  episode_id: string;
  title: string;
  period: Episode['period'];
  status: Episode['status'];
  context: string;
  tags: string[];
  revision: number;
  capture_id: string;
  evidence_count: number;
  path: string;
  vault_synced: boolean;
  occurred_at: string;
}
export type EpisodeFullMatch = Episode & {
  revision: number;
  capture_id: string;
  evidence: Evidence[];
  path: string;
  evidence_paths: string[];
  vault_synced: boolean;
  occurred_at: string;
};
export interface EpisodeRecallResult<TMatch> {
  query: string | null;
  topic: string | null;
  status: Episode['status'] | null;
  from: string | null;
  to: string | null;
  mode: 'current' | 'timeline';
  detail: 'full' | 'summary';
  offset: number;
  next_offset: number | null;
  candidate_truncated: boolean;
  matches: TMatch[];
  insufficient_evidence: boolean;
  coverage: string;
}
export async function recallEpisodes(env: SearchEnv, raw: z.input<typeof recallEpisodesSchema> & { detail: 'summary' }): Promise<EpisodeRecallResult<EpisodeSummaryMatch>>;
export async function recallEpisodes(env: SearchEnv, raw: unknown): Promise<EpisodeRecallResult<EpisodeFullMatch>>;
export async function recallEpisodes(env: SearchEnv, raw: unknown): Promise<EpisodeRecallResult<EpisodeSummaryMatch | EpisodeFullMatch>> {
  const value = recallEpisodesSchema.parse(raw), db = database(env);
  const from = value.from ? parseEpisodeDateBound(value.from, 'from').date : '';
  const to = value.to ? parseEpisodeDateBound(value.to, 'to').date : '9999-12-31';
  const query = value.query || '';
  const topic = value.topic || '';
  const status = value.status || '';
  const latest = value.mode === 'current' ? `AND NOT EXISTS (SELECT 1 FROM episode_records newer WHERE newer.vault=e.vault AND newer.episode_id=e.episode_id AND newer.revision>e.revision)` : '';
  const rows = await retryOnBusy(() => db.prepare(`SELECT e.* FROM episode_records e WHERE e.vault=? AND e.period_end>=? AND e.period_start<=?
    AND (?='' OR EXISTS (SELECT 1 FROM json_each(e.tags) WHERE lower(value)=lower(?)))
    AND (?='' OR lower(json_extract(e.payload,'$.status'))=lower(?))
    AND (?='' OR EXISTS (SELECT 1 FROM json_tree(e.payload) WHERE type='text' AND instr(lower(atom),lower(?))>0)
      OR EXISTS (SELECT 1 FROM json_each(e.evidence_payload) ev WHERE instr(lower(json_extract(ev.value,'$.content')),lower(?))>0)) ${latest}
    ORDER BY e.period_start DESC,e.episode_id,e.revision DESC LIMIT ? OFFSET ?`)
    .bind(env.WEBDAV_ROOT, from, to, topic, topic, status, status, query, query, query, value.limit + 1, value.offset).all<EpisodeRow>());
  const hasMore = rows.results.length > value.limit;
  const pageRows = rows.results.slice(0, value.limit);
  const parsedRows = pageRows.map(row => ({
    row,
    parsed: JSON.parse(row.payload) as Episode,
    rawEvidence: JSON.parse(row.evidence_payload) as Evidence[],
  }));
  const resolvedEvidence = value.detail === 'full'
    ? await effectiveEpisodeEvidenceBatch(
      env,
      parsedRows.map(({ row, rawEvidence }) => ({
        episodeId: row.episode_id,
        revision: row.revision,
        items: rawEvidence,
      })),
    )
    : [];
  const matches = parsedRows.map(({ row, parsed, rawEvidence }, index) => {
    const path = episodeRecordPath(parsed, row.revision);
    if (value.detail === 'summary') {
      return {
        episode_id: parsed.episode_id,
        title: sanitizeUntrustedText(parsed.title),
        period: parsed.period,
        status: parsed.status,
        context: sanitizeUntrustedText(parsed.context),
        tags: parsed.tags,
        revision: row.revision,
        capture_id: row.capture_id,
        evidence_count: rawEvidence.length,
        path,
        vault_synced: !!row.vault_synced,
        occurred_at: row.period_start,
      };
    }
    const evidence = resolvedEvidence[index].map(sanitizeEvidenceItem);
    const cleanEpisode = sanitizeEpisodeFields(parsed);
    return { ...cleanEpisode, revision: row.revision, capture_id: row.capture_id, evidence, path, evidence_paths: evidence.map(evidencePath), vault_synced: !!row.vault_synced, occurred_at: row.period_start };
  });
  return {
    query: value.query ?? null,
    topic: value.topic || null,
    status: value.status || null,
    from: value.from || null,
    to: value.to || null,
    mode: value.mode,
    detail: value.detail,
    offset: value.offset,
    next_offset: hasMore ? value.offset + value.limit : null,
    candidate_truncated: hasMore,
    matches,
    insufficient_evidence: pageRows.length === 0,
    coverage: 'Only submitted Episodes and their supplied Evidence are searchable. This tool does not inspect unseen chats or reconstruct omitted messages.',
  };
}
export async function syncEpisodes(env: SearchEnv, fetcher: typeof fetch = fetch) {
  const db = database(env);
  const rows = await db.prepare('SELECT * FROM episode_records WHERE vault=? AND vault_synced=0 AND retry_after<=? ORDER BY period_start,episode_id,revision LIMIT 10').bind(env.WEBDAV_ROOT, Date.now()).all<EpisodeRow>();
  for (const row of rows.results) await syncEpisodeRow(env, row, fetcher);
  const pending = await db.prepare('SELECT COUNT(*) AS n FROM episode_records WHERE vault=? AND vault_synced=0').bind(env.WEBDAV_ROOT).first<{ n: number }>();
  if (pending?.n) throw new Error('Episode records have queued items for retry.');
}

export async function runCaptureSync(env: SearchEnv, queue: 'chat_archive' | 'episode') {
  const db = database(env);
  const key = queue + '_last_error:' + env.WEBDAV_ROOT;
  try {
    await (queue === 'chat_archive' ? syncChatArchive(env) : syncEpisodes(env));
  } catch {
    const error = { code: 'background_retry', at: new Date().toISOString() };
    await db.prepare('INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)').bind(key,JSON.stringify(error)).run();
    return;
  }
  if (await db.prepare('SELECT 1 FROM index_meta WHERE key=?').bind(key).first()) {
    await db.prepare('DELETE FROM index_meta WHERE key=?').bind(key).run();
  }
}

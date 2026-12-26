import { z } from 'zod';
import { activityPath, renderEvent, type Activity } from './activity.js';
import { episodeRecordPath } from './chat-archive.js';
import type { Episode } from './experience.js';
import { publicMemory, renderMemory, type Memory, type MemoryRow } from './memory.js';
import { retryOnBusy } from './read-diagnostics.js';
import { sourceReference, type SearchEnv } from './search.js';
import {
  automatic,
  compact,
  eligible,
  plainText,
  reserveCall,
  type CompactableHit,
  type EmbedInput,
  type SemanticEnv,
} from './semantic-lite.js';

export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
export const EMBEDDING_DIMS = 1024;
export type VectorKind = 'memory' | 'activity' | 'episode';
export type { CompactableHit };
export type EmbeddingAI = {
  run(model: typeof EMBEDDING_MODEL, input: EmbedInput, options?: { signal?: AbortSignal }): Promise<unknown>;
};
export type VectorEnv = SearchEnv & Omit<SemanticEnv, 'AI'> & { AI?: SemanticEnv['AI'] | EmbeddingAI };

export const MAX_EMBED_CHARS = 400;
const BATCH_SQL_CHUNK = 50;
const DEFAULT_MIN_SCORE = 0.5;
const DEFAULT_RECALL_LIMIT = 8;
const MAX_HYDRATE_SCAN = 256;
const SYNC_EMBED_TIMEOUT_MS = 15_000;
const utf8 = new TextEncoder();

const embedResponseSchema = z.object({
  data: z.array(z.array(z.number().finite()).min(16)),
});

interface VectorRow {
  kind: VectorKind;
  record_id: string;
  topic: string;
  record_type: string;
  dims: number;
  vector: unknown;
}

interface ExistingVectorMeta {
  kind: VectorKind;
  record_id: string;
  text_hash: string;
  model: string;
}

interface EligibleRecord {
  kind: VectorKind;
  record_id: string;
  topic: string;
  record_type: string;
  embedText: string;
  textHash: string;
}

interface ActivityHydrateRow {
  event_id: string;
  project: string;
  task_id: string;
  payload: string;
  occurred_at: string;
  recorded_at: string;
  vault_synced: number;
}

interface EpisodeHydrateRow {
  episode_id: string;
  revision: number;
  payload: string;
  evidence_payload: string;
  period_start: string;
  recorded_at: string;
  vault_synced: number;
}

const byteLength = (text: string) => utf8.encode(text).length;

function isMissingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table/i.test(message);
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clipChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return Array.from(text).slice(0, maxChars).join('').trim();
}

async function sha256Hex(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', utf8.encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function runStatements(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  if (!statements.length) return;
  for (let offset = 0; offset < statements.length; offset += BATCH_SQL_CHUNK) {
    const chunk = statements.slice(offset, offset + BATCH_SQL_CHUNK);
    if (typeof db.batch === 'function') {
      await db.batch(chunk);
    } else {
      for (const stmt of chunk) await stmt.run();
    }
  }
}

/**
 * L2-normalizes a float vector and symmetrically quantizes it into Int8 [-127, 127].
 * Scales the L2-normalized components to use the full Int8 dynamic range (scale-invariant
 * under cosine similarity) and returns a Uint8Array view over the underlying Int8Array bytes.
 */
export function quantizeInt8(vec: number[]): Uint8Array {
  const int8 = new Int8Array(vec.length);
  if (!vec.length) return new Uint8Array(int8.buffer, int8.byteOffset, int8.byteLength);

  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (!Number.isFinite(v)) return new Uint8Array(int8.buffer, int8.byteOffset, int8.byteLength);
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) {
    return new Uint8Array(int8.buffer, int8.byteOffset, int8.byteLength);
  }

  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const abs = Math.abs(vec[i] / norm);
    if (abs > maxAbs) maxAbs = abs;
  }
  const scale = maxAbs > 0 ? 127 / maxAbs : 127;

  for (let i = 0; i < vec.length; i++) {
    const q = Math.round((vec[i] / norm) * scale);
    int8[i] = q > 127 ? 127 : q < -127 ? -127 : q;
  }
  return new Uint8Array(int8.buffer, int8.byteOffset, int8.byteLength);
}

/**
 * Computes cosine similarity in [-1, 1] between two Int8-quantized vectors stored as Uint8Array bytes.
 */
export function cosineInt8(a: Uint8Array, b: Uint8Array): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const ai = (a[i] << 24) >> 24;
    const bi = (b[i] << 24) >> 24;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  if (normA === 0 || normB === 0) return 0;
  const sim = dot / Math.sqrt(normA * normB);
  return sim > 1 ? 1 : sim < -1 ? -1 : sim;
}

/**
 * Computes cosine similarity in [-1, 1] between a Float32/Float64 query vector and an Int8-quantized
 * document vector stored as Uint8Array bytes. Avoids quantizing the query vector to eliminate
 * query-side quantization error (especially on outlier dimensions) with zero schema change.
 */
export function cosineFloatInt8(query: ReadonlyArray<number>, docInt8: Uint8Array, precomputedQueryNorm?: number): number {
  const len = query.length;
  if (len === 0 || len !== docInt8.length) return 0;
  let dot = 0;
  let normQ = precomputedQueryNorm !== undefined ? precomputedQueryNorm * precomputedQueryNorm : 0;
  let normD = 0;
  if (precomputedQueryNorm !== undefined) {
    if (!Number.isFinite(precomputedQueryNorm) || precomputedQueryNorm === 0) return 0;
    for (let i = 0; i < len; i++) {
      const q = query[i];
      if (!Number.isFinite(q)) return 0;
      const d = (docInt8[i] << 24) >> 24;
      dot += q * d;
      normD += d * d;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const q = query[i];
      if (!Number.isFinite(q)) return 0;
      const d = (docInt8[i] << 24) >> 24;
      dot += q * d;
      normQ += q * q;
      normD += d * d;
    }
  }
  if (normQ === 0 || normD === 0) return 0;
  const sim = dot / Math.sqrt(normQ * normD);
  return sim > 1 ? 1 : sim < -1 ? -1 : sim;
}

/**
 * Decodes D1/Miniflare/node:sqlite BLOB values returned as Uint8Array, ArrayBuffer,
 * ArrayBufferView, or byte array (number[]) into a Uint8Array.
 */
export function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw)) {
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const value = raw[i];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < -128 || value > 255) {
        return null;
      }
      out[i] = value & 0xff;
    }
    return out;
  }
  return null;
}

export async function embedText(
  ai: NonNullable<SemanticEnv['AI']> | EmbeddingAI,
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  if (!texts.length) return [];
  const raw = await (ai as EmbeddingAI).run(EMBEDDING_MODEL, { text: texts }, signal ? { signal } : {});
  const parsed = embedResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.data.length !== texts.length) {
    throw new Error('Invalid embedding response.');
  }
  const dims = parsed.data.data[0].length;
  for (const vec of parsed.data.data) {
    if (vec.length !== dims) {
      throw new Error('Inconsistent embedding dimensions.');
    }
  }
  return parsed.data.data;
}

function buildMemoryEmbedText(topic: string, memory: Memory): string | null {
  const cleanTopic = normalizeSpace(topic);
  const summary = normalizeSpace(memory.summary);
  if (!cleanTopic || !plainText(cleanTopic) || !summary || !plainText(summary)) return null;
  const cues = (memory.cues || []).map(normalizeSpace).filter(Boolean);
  for (const cue of cues) {
    if (!plainText(cue)) return null;
  }
  const raw = cues.length ? `[${cleanTopic}] ${summary} (${cues.join('; ')})` : `[${cleanTopic}] ${summary}`;
  if (!plainText(raw)) return null;
  const text = clipChars(raw, MAX_EMBED_CHARS);
  return plainText(text) ? text : null;
}

function buildActivityEmbedText(project: string, activity: Activity): string | null {
  const cleanProject = normalizeSpace(project);
  const summary = normalizeSpace(activity.summary);
  if (!cleanProject || !plainText(cleanProject) || !summary || !plainText(summary)) return null;
  const taskName = normalizeSpace(activity.task_name || '');
  if (taskName && !plainText(taskName)) return null;
  const raw = taskName ? `[${cleanProject}] ${taskName}: ${summary}` : `[${cleanProject}] ${summary}`;
  if (!plainText(raw)) return null;
  const text = clipChars(raw, MAX_EMBED_CHARS);
  return plainText(text) ? text : null;
}

function buildEpisodeEmbedText(episode: Episode): string | null {
  if (episode.sensitivity && episode.sensitivity !== 'normal') return null;
  const title = normalizeSpace(episode.title);
  if (!title || !plainText(title)) return null;
  const context = normalizeSpace(episode.context || '');
  if (context && !plainText(context)) return null;
  const tags = (episode.tags || []).map(normalizeSpace).filter(Boolean);
  for (const tag of tags) {
    if (!plainText(tag)) return null;
  }
  const tagPrefix = tags.length ? `[${tags.join(', ')}] ` : '';
  const raw = context ? `${tagPrefix}${title}: ${context}` : `${tagPrefix}${title}`;
  if (!plainText(raw)) return null;
  const text = clipChars(raw, MAX_EMBED_CHARS);
  return plainText(text) ? text : null;
}

function buildMemoryRerankText(memory: Pick<Memory, 'summary' | 'cues'>): string | null {
  const summary = normalizeSpace(memory.summary);
  if (!summary || !plainText(summary)) return null;
  const cues = (memory.cues || []).map(normalizeSpace).filter(Boolean);
  if (cues.length && cues.every(plainText)) {
    const raw = `${summary} (${cues.join('; ')})`;
    if (plainText(raw)) {
      const clipped = clipChars(raw, MAX_EMBED_CHARS);
      if (plainText(clipped)) return clipped;
    }
  }
  const clipped = clipChars(summary, MAX_EMBED_CHARS);
  return plainText(clipped) ? clipped : null;
}

function buildActivityRerankText(activity: Pick<Activity, 'summary'>): string | null {
  const summary = normalizeSpace(activity.summary);
  if (!summary || !plainText(summary)) return null;
  const clipped = clipChars(summary, MAX_EMBED_CHARS);
  return plainText(clipped) ? clipped : null;
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function syncSemanticVectors(
  env: VectorEnv,
  limit = 20,
): Promise<{ embedded: number; skipped: number; pruned: number }> {
  if (
    !env.SEARCH_DB
    || !env.AI
    || env.ACCESS_MODE !== 'vault'
    || !automatic(env)
    || env.SEMANTIC_VECTORS === 'disabled'
  ) {
    return { embedded: 0, skipped: 0, pruned: 0 };
  }
  const maxBatch = Math.max(0, Math.min(100, Math.floor(limit)));
  if (maxBatch === 0) return { embedded: 0, skipped: 0, pruned: 0 };

  const db = env.SEARCH_DB;
  const vault = env.WEBDAV_ROOT;
  const now = new Date().toISOString();
  const watermarkKey = `semantic_vectors_watermark:${vault}`;

  const computeWatermark = async (): Promise<{ watermark: string; saved: string | null } | null> => {
    try {
      const combined = await retryOnBusy(() =>
        db.prepare(
          "SELECT "
          + "(SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at),'') FROM semantic_vectors WHERE vault=? AND model=?) AS vec, "
          + "(SELECT COUNT(*) || '|' || COALESCE(MAX(memory_id),'') || '|' || COALESCE(SUM(vault_synced),0) || '|' || COALESCE(SUM(length(payload)),0) || '|' || "
          + "COALESCE(SUM(CASE WHEN json_extract(payload,'$.valid_from')<=? AND (json_extract(payload,'$.valid_until') IS NULL OR json_extract(payload,'$.valid_until')>?) THEN 1 ELSE 0 END),0) "
          + 'FROM personal_memory WHERE vault=?) AS mem, '
          + "(SELECT COUNT(*) || '|' || COALESCE(MAX(occurred_at),'') || '|' || COALESCE(MAX(event_id),'') || '|' || COALESCE(SUM(vault_synced),0) || '|' || COALESCE(SUM(length(payload)),0) || '|' || "
          + 'COALESCE(SUM(CASE WHEN occurred_at<=? THEN 1 ELSE 0 END),0) '
          + 'FROM shared_activity WHERE vault=?) AS act, '
          + "(SELECT COUNT(*) || '|' || COALESCE(MAX(episode_id),'') || '|' || COALESCE(MAX(revision),0) || '|' || COALESCE(SUM(vault_synced),0) || '|' || COALESCE(SUM(length(payload)),0) "
          + 'FROM episode_records WHERE vault=?) AS ep, '
          + '(SELECT value FROM index_meta WHERE key=?) AS saved',
        ).bind(vault, EMBEDDING_MODEL, now, now, vault, now, vault, vault, watermarkKey)
          .first<{ vec: string; mem: string; act: string; ep: string; saved: string | null }>(),
      );
      const watermark = JSON.stringify({
        day: now.slice(0, 10),
        model: EMBEDDING_MODEL,
        policy: env.SEMANTIC_POLICY || '',
        vec: combined?.vec ?? '',
        mem: combined?.mem ?? '',
        act: combined?.act ?? '',
        ep: combined?.ep ?? '',
      });
      return { watermark, saved: combined?.saved ?? null };
    } catch (error) {
      if (!isMissingTable(error)) throw error;
      try {
        const vecStat = await retryOnBusy(() =>
          db.prepare("SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at),'') AS v FROM semantic_vectors WHERE vault=? AND model=?")
            .bind(vault, EMBEDDING_MODEL)
            .first<{ v: string }>(),
        );
        return {
          watermark: JSON.stringify({
            day: now.slice(0, 10),
            model: EMBEDDING_MODEL,
            policy: env.SEMANTIC_POLICY || '',
            vec: vecStat?.v ?? '',
            partial: true,
          }),
          saved: null,
        };
      } catch (vecError) {
        if (isMissingTable(vecError)) return null;
        throw vecError;
      }
    }
  };

  const wm = await computeWatermark();
  if (wm === null) return { embedded: 0, skipped: 0, pruned: 0 };
  if (wm.saved !== null && wm.saved === wm.watermark) {
    return { embedded: 0, skipped: 0, pruned: 0 };
  }

  let existingRows: ExistingVectorMeta[];
  try {
    const res = await retryOnBusy(() =>
      db.prepare('SELECT kind, record_id, text_hash, model FROM semantic_vectors WHERE vault=?')
        .bind(vault)
        .all<ExistingVectorMeta>(),
    );
    existingRows = res.results;
  } catch (error) {
    if (isMissingTable(error)) return { embedded: 0, skipped: 0, pruned: 0 };
    throw error;
  }

  const allowBroadActivity = env.SEMANTIC_POLICY === 'broad-v1';
  const activityEvidenceSql = allowBroadActivity
    ? "AND json_extract(a.payload,'$.evidence') IN ('user_statement','observed_action') "
    : "AND json_extract(a.payload,'$.evidence')='observed_action' ";

  const [memoryRows, activityRows, episodeRows] = await Promise.all([
    retryOnBusy(() =>
      db.prepare(
        "SELECT m.memory_id, m.topic, m.type, m.payload FROM personal_memory m "
        + "WHERE m.vault=? AND m.vault_synced=1 "
        + "AND json_extract(m.payload,'$.sensitivity')='normal' "
        + "AND json_extract(m.payload,'$.evidence') IN ('user_statement','observed_action') "
        + "AND json_extract(m.payload,'$.valid_from')<=? "
        + "AND (json_extract(m.payload,'$.valid_until') IS NULL OR json_extract(m.payload,'$.valid_until')>?) "
        + "AND NOT EXISTS (SELECT 1 FROM personal_memory c WHERE c.vault=m.vault "
        + "AND c.supersedes IS NOT NULL AND c.supersedes=m.memory_id AND json_extract(c.payload,'$.valid_from')<=?) "
        + "AND NOT EXISTS (SELECT 1 FROM personal_memory peer WHERE peer.vault=m.vault "
        + "AND peer.topic=m.topic AND peer.type=m.type AND peer.memory_id<>m.memory_id "
        + "AND json_extract(peer.payload,'$.valid_from')<=? "
        + "AND (json_extract(peer.payload,'$.valid_until') IS NULL OR json_extract(peer.payload,'$.valid_until')>?) "
        + "AND NOT EXISTS (SELECT 1 FROM personal_memory pc WHERE pc.vault=peer.vault "
        + "AND pc.supersedes IS NOT NULL AND pc.supersedes=peer.memory_id AND json_extract(pc.payload,'$.valid_from')<=?)) "
        + 'ORDER BY m.occurred_at DESC, m.memory_id',
      ).bind(vault, now, now, now, now, now, now).all<{ memory_id: string; topic: string; type: string; payload: string }>(),
    ).catch(error => {
      if (isMissingTable(error)) return { results: [] as { memory_id: string; topic: string; type: string; payload: string }[] };
      throw error;
    }),
    retryOnBusy(() =>
      db.prepare(
        "SELECT a.event_id, a.project, a.payload FROM shared_activity a "
        + "WHERE a.vault=? AND a.vault_synced=1 AND a.occurred_at<=? "
        + activityEvidenceSql
        + "AND json_extract(a.payload,'$.kind') IN ('result','progress','decision','correction','blocker') "
        + "AND json_extract(a.payload,'$.sensitivity') IS NULL "
        + "AND NOT EXISTS (SELECT 1 FROM shared_activity c WHERE c.vault=a.vault "
        + "AND json_extract(c.payload,'$.supersedes') IS NOT NULL "
        + "AND CAST(json_extract(c.payload,'$.supersedes') AS TEXT)=a.event_id AND c.occurred_at<=?) "
        + 'ORDER BY a.occurred_at DESC, a.event_id',
      ).bind(vault, now, now).all<{ event_id: string; project: string; payload: string }>(),
    ).catch(error => {
      if (isMissingTable(error)) return { results: [] as { event_id: string; project: string; payload: string }[] };
      throw error;
    }),
    retryOnBusy(() =>
      db.prepare(
        'SELECT e.episode_id, e.revision, e.payload FROM episode_records e '
        + 'WHERE e.vault=? AND e.vault_synced=1 '
        + "AND (json_extract(e.payload,'$.sensitivity') IS NULL OR json_extract(e.payload,'$.sensitivity')='normal') "
        + 'AND NOT EXISTS (SELECT 1 FROM episode_records newer '
        + 'WHERE newer.vault=e.vault AND newer.episode_id=e.episode_id AND newer.revision>e.revision) '
        + 'ORDER BY e.period_start DESC, e.episode_id',
      ).bind(vault).all<{ episode_id: string; revision: number; payload: string }>(),
    ).catch(error => {
      if (isMissingTable(error)) return { results: [] as { episode_id: string; revision: number; payload: string }[] };
      throw error;
    }),
  ]);

  let skipped = 0;
  const eligibleMap = new Map<string, EligibleRecord>();

  for (const row of memoryRows.results) {
    const parsed = safeJsonParse<Memory>(row.payload);
    const text = parsed ? buildMemoryEmbedText(row.topic, parsed) : null;
    if (!text) {
      skipped++;
      continue;
    }
    const textHash = await sha256Hex(text);
    eligibleMap.set(`memory:${row.memory_id}`, {
      kind: 'memory',
      record_id: row.memory_id,
      topic: row.topic,
      record_type: row.type,
      embedText: text,
      textHash,
    });
  }

  for (const row of activityRows.results) {
    const parsed = safeJsonParse<Activity>(row.payload);
    const text = parsed ? buildActivityEmbedText(row.project, parsed) : null;
    if (!text) {
      skipped++;
      continue;
    }
    const textHash = await sha256Hex(text);
    eligibleMap.set(`activity:${row.event_id}`, {
      kind: 'activity',
      record_id: row.event_id,
      topic: row.project,
      record_type: parsed?.kind || 'activity',
      embedText: text,
      textHash,
    });
  }

  for (const row of episodeRows.results) {
    const parsed = safeJsonParse<Episode>(row.payload);
    const text = parsed ? buildEpisodeEmbedText(parsed) : null;
    if (!text) {
      skipped++;
      continue;
    }
    const textHash = await sha256Hex(text);
    eligibleMap.set(`episode:${row.episode_id}`, {
      kind: 'episode',
      record_id: row.episode_id,
      topic: parsed?.tags?.[0] || 'episode',
      record_type: 'episode',
      embedText: text,
      textHash,
    });
  }

  const existingMap = new Map<string, ExistingVectorMeta>();
  const toPrune: ExistingVectorMeta[] = [];
  for (const row of existingRows) {
    const key = `${row.kind}:${row.record_id}`;
    existingMap.set(key, row);
    if (!eligibleMap.has(key)) {
      toPrune.push(row);
    }
  }

  let pruned = 0;
  if (toPrune.length > 0) {
    const deleteStmts = toPrune.map(row =>
      db.prepare('DELETE FROM semantic_vectors WHERE vault=? AND kind=? AND record_id=?')
        .bind(vault, row.kind, row.record_id),
    );
    await runStatements(db, deleteStmts);
    pruned = toPrune.length;
  }

  const toEmbed: EligibleRecord[] = [];
  for (const [key, item] of eligibleMap.entries()) {
    const existing = existingMap.get(key);
    if (existing && existing.text_hash === item.textHash && existing.model === EMBEDDING_MODEL) {
      skipped++;
      continue;
    }
    toEmbed.push(item);
  }

  const batch = toEmbed.slice(0, maxBatch);
  if (!batch.length) {
    if (pruned > 0) {
      const nextWm = await computeWatermark();
      if (nextWm) {
        await db.prepare('INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)').bind(watermarkKey, nextWm.watermark).run().catch(() => {});
      }
    } else if ((existingRows.length > 0 || eligibleMap.size > 0) && wm.saved !== wm.watermark) {
      await db.prepare('INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)').bind(watermarkKey, wm.watermark).run().catch(() => {});
    }
    return { embedded: 0, skipped, pruned };
  }

  try {
    const slot = await reserveCall(db);
    if (!slot || slot.utc_day !== new Date().toISOString().slice(0, 10)) {
      return { embedded: 0, skipped, pruned };
    }
  } catch {
    return { embedded: 0, skipped, pruned };
  }

  const vectors = await embedText(
    env.AI,
    batch.map(item => item.embedText),
    AbortSignal.timeout(SYNC_EMBED_TIMEOUT_MS),
  );
  const updatedAt = new Date().toISOString();
  const upsertStmts = batch.map((item, idx) => {
    const quantized = quantizeInt8(vectors[idx]);
    return db.prepare(
      'INSERT INTO semantic_vectors(vault, kind, record_id, topic, record_type, text_hash, model, dims, vector, updated_at) '
      + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT(vault, kind, record_id) DO UPDATE SET '
      + 'topic=excluded.topic, record_type=excluded.record_type, text_hash=excluded.text_hash, '
      + 'model=excluded.model, dims=excluded.dims, vector=excluded.vector, updated_at=excluded.updated_at',
    ).bind(
      vault,
      item.kind,
      item.record_id,
      item.topic,
      item.record_type,
      item.textHash,
      EMBEDDING_MODEL,
      vectors[idx].length,
      quantized,
      updatedAt,
    );
  });
  await runStatements(db, upsertStmts);
  if (toEmbed.length <= maxBatch) {
    const nextWm = await computeWatermark();
    if (nextWm) {
      await db.prepare('INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)').bind(watermarkKey, nextWm.watermark).run().catch(() => {});
    }
  }
  return { embedded: batch.length, skipped, pruned };
}

function matchesFocus(text: string, focus?: string[]): boolean {
  if (!focus?.length) return true;
  const lowered = text.normalize('NFKC').toLowerCase();
  return focus.some(raw => {
    const term = raw.normalize('NFKC').toLowerCase();
    if (/^[a-z][a-z0-9]*$/.test(term)) {
      return new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`).test(lowered);
    }
    return lowered.includes(term);
  });
}

function parseOptionalIso(value?: string): string | null {
  if (!value) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function vectorRecallCandidates(args: {
  env: VectorEnv;
  query: string;
  asOf: string;
  projects: string[];
  excludePaths: Set<string>;
  budget: number;
  signal?: AbortSignal;
  minScore?: number;
  limit?: number;
  focus?: string[];
  types?: string[];
  from?: string;
  to?: string;
}): Promise<{
  hits: Array<{ hit: CompactableHit; similarity: number; rerankText?: string }>;
  calls: number;
  scanned: number;
  status?: 'daily_limit' | 'quota_unavailable' | 'unavailable';
}> {
  const {
    env,
    query,
    asOf,
    projects,
    excludePaths,
    budget,
    signal,
    minScore = DEFAULT_MIN_SCORE,
    limit = DEFAULT_RECALL_LIMIT,
    focus,
    types,
    from,
    to,
  } = args;

  if (
    !env.SEARCH_DB
    || !env.AI
    || env.ACCESS_MODE !== 'vault'
    || !automatic(env)
    || env.SEMANTIC_VECTORS === 'disabled'
    || !plainText(query)
    || budget < 64
    || limit <= 0
  ) {
    return { hits: [], calls: 0, scanned: 0 };
  }

  const fromIso = parseOptionalIso(from);
  const toIso = parseOptionalIso(to);
  if (fromIso === null || toIso === null) {
    return { hits: [], calls: 0, scanned: 0 };
  }
  const effectiveToIso = toIso && toIso < asOf ? toIso : asOf;
  if (fromIso && fromIso > effectiveToIso) {
    return { hits: [], calls: 0, scanned: 0 };
  }

  const db = env.SEARCH_DB;
  const vault = env.WEBDAV_ROOT;
  const allowBroadActivity = env.SEMANTIC_POLICY === 'broad-v1';
  const typesFilter = types?.length ? new Set(types) : null;

  const conditions = ['vault=?', 'model=?'];
  const params: unknown[] = [vault, EMBEDDING_MODEL];
  if (typesFilter) {
    conditions.push("kind='memory'");
    conditions.push('record_type IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify([...typesFilter]));
  } else if (!allowBroadActivity && projects.length === 0) {
    conditions.push("kind<>'activity'");
  }
  if (projects.length > 0) {
    conditions.push('topic IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(projects));
  }

  let vectorRows: VectorRow[];
  try {
    const res = await retryOnBusy(() =>
      db.prepare(
        `SELECT kind, record_id, topic, record_type, dims, vector FROM semantic_vectors WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC LIMIT 2000`,
      ).bind(...params).all<VectorRow>(),
    );
    vectorRows = res.results;
  } catch (error) {
    if (isMissingTable(error)) return { hits: [], calls: 0, scanned: 0 };
    throw error;
  }

  // Zero vectors stored: NEVER call Workers AI or touch daily quota.
  if (!vectorRows.length) {
    return { hits: [], calls: 0, scanned: 0 };
  }
  if (signal?.aborted) {
    return { hits: [], calls: 0, scanned: vectorRows.length };
  }

  try {
    const slot = await reserveCall(db);
    if (!slot) {
      return { hits: [], calls: 0, scanned: vectorRows.length, status: 'daily_limit' };
    }
    if (signal?.aborted || slot.utc_day !== new Date().toISOString().slice(0, 10)) {
      return { hits: [], calls: 0, scanned: vectorRows.length };
    }
  } catch {
    return { hits: [], calls: 0, scanned: vectorRows.length, status: 'quota_unavailable' };
  }

  let queryEmbedding: number[];
  try {
    const embeddings = await embedText(env.AI, [query], signal);
    queryEmbedding = embeddings[0];
  } catch {
    return { hits: [], calls: 1, scanned: vectorRows.length, status: 'unavailable' };
  }

  let queryNormSq = 0;
  for (let i = 0; i < queryEmbedding.length; i++) {
    const v = queryEmbedding[i];
    if (!Number.isFinite(v)) {
      return { hits: [], calls: 1, scanned: vectorRows.length };
    }
    queryNormSq += v * v;
  }
  const queryNorm = Math.sqrt(queryNormSq);
  if (!Number.isFinite(queryNorm) || queryNorm === 0) {
    return { hits: [], calls: 1, scanned: vectorRows.length };
  }

  const scored: Array<{ row: VectorRow; similarity: number }> = [];
  for (const row of vectorRows) {
    const vec = toUint8Array(row.vector);
    if (!vec || vec.length !== row.dims || vec.length !== queryEmbedding.length) continue;
    const similarity = cosineFloatInt8(queryEmbedding, vec, queryNorm);
    if (similarity >= minScore) {
      scored.push({ row, similarity });
    }
  }
  if (!scored.length || signal?.aborted) {
    return { hits: [], calls: 1, scanned: vectorRows.length };
  }

  scored.sort(
    (a, b) =>
      b.similarity - a.similarity
      || a.row.kind.localeCompare(b.row.kind)
      || a.row.record_id.localeCompare(b.row.record_id),
  );
  // Iteratively hydrate cosine-ranked batches up to a bounded cap so narrow from/to, focus,
  // or excludePaths filters do not starve valid candidates sitting beyond the first 24 rows.
  const batchSize = Math.max(limit * 3, 24);
  const scanCap = Math.min(scored.length, Math.max(batchSize, MAX_HYDRATE_SCAN));
  const episodeFrom = fromIso ? fromIso.slice(0, 10) : '';
  const episodeTo = effectiveToIso.slice(0, 10);
  const hydrated: Array<{ hit: CompactableHit; similarity: number; rerankText?: string }> = [];
  const emittedPaths = new Set<string>();

  for (let offset = 0; offset < scanCap && hydrated.length < limit && !signal?.aborted; offset += batchSize) {
    const batch = scored.slice(offset, Math.min(offset + batchSize, scanCap));
    const memIds = batch.filter(item => item.row.kind === 'memory').map(item => item.row.record_id);
    const actIds = typesFilter || (!allowBroadActivity && projects.length === 0)
      ? []
      : batch.filter(item => item.row.kind === 'activity').map(item => item.row.record_id);
    const epIds = typesFilter ? [] : batch.filter(item => item.row.kind === 'episode').map(item => item.row.record_id);

    const [memRows, actRows, epRows] = await Promise.all([
      memIds.length
        ? retryOnBusy(() =>
          db.prepare(
            'SELECT * FROM personal_memory WHERE vault=? AND memory_id IN (SELECT value FROM json_each(?)) '
            + 'AND occurred_at>=? AND occurred_at<=?',
          ).bind(vault, JSON.stringify(memIds), fromIso, effectiveToIso).all<MemoryRow>(),
        )
        : Promise.resolve({ results: [] as MemoryRow[] }),
      actIds.length
        ? retryOnBusy(() =>
          db.prepare(
            'SELECT event_id, project, task_id, payload, occurred_at, recorded_at, vault_synced '
            + 'FROM shared_activity WHERE vault=? AND event_id IN (SELECT value FROM json_each(?)) '
            + 'AND occurred_at>=? AND occurred_at<=?',
          ).bind(vault, JSON.stringify(actIds), fromIso, effectiveToIso).all<ActivityHydrateRow>(),
        )
        : Promise.resolve({ results: [] as ActivityHydrateRow[] }),
      epIds.length
        ? retryOnBusy(() =>
          db.prepare(
            'SELECT e.episode_id, e.revision, e.payload, e.evidence_payload, e.period_start, e.recorded_at, e.vault_synced '
            + 'FROM episode_records e '
            + 'WHERE e.vault=? AND e.vault_synced=1 AND e.episode_id IN (SELECT value FROM json_each(?)) '
            + 'AND e.period_end>=? AND e.period_start<=? '
            + 'AND NOT EXISTS (SELECT 1 FROM episode_records newer '
            + 'WHERE newer.vault=e.vault AND newer.episode_id=e.episode_id AND newer.revision>e.revision)',
          ).bind(vault, JSON.stringify(epIds), episodeFrom, episodeTo).all<EpisodeHydrateRow>(),
        ).catch(error => {
          if (isMissingTable(error)) return { results: [] as EpisodeHydrateRow[] };
          throw error;
        })
        : Promise.resolve({ results: [] as EpisodeHydrateRow[] }),
    ]);

    const memById = new Map(memRows.results.map(r => [r.memory_id, r]));
    const actById = new Map(actRows.results.map(r => [r.event_id, r]));
    const epById = new Map(epRows.results.map(r => [r.episode_id, r]));

    const memTopics = [...new Set(memRows.results.map(r => r.topic))];
    const hydrateMemIds = memRows.results.map(r => r.memory_id);
    const hydrateActIds = actRows.results.map(r => r.event_id);
    const [allowedSet, conflictHeads] = await Promise.all([
      hydrateMemIds.length || hydrateActIds.length
        ? eligible(
          env,
          [
            ...hydrateMemIds.map(id => ({ kind: 'memory', id })),
            ...hydrateActIds.map(id => ({ kind: 'activity', id })),
          ],
          asOf,
          true,
        )
        : Promise.resolve(new Set<string>()),
      memTopics.length
        ? retryOnBusy(() =>
          db.prepare(
            "SELECT m.topic, m.type, COUNT(*) AS n FROM personal_memory m "
            + 'WHERE m.vault=? AND m.topic IN (SELECT value FROM json_each(?)) '
            + "AND json_extract(m.payload,'$.valid_from')<=? "
            + "AND (json_extract(m.payload,'$.valid_until') IS NULL OR json_extract(m.payload,'$.valid_until')>?) "
            + 'AND NOT EXISTS (SELECT 1 FROM personal_memory c WHERE c.vault=m.vault '
            + "AND c.supersedes IS NOT NULL AND c.supersedes=m.memory_id AND json_extract(c.payload,'$.valid_from')<=?) "
            + 'GROUP BY m.topic, m.type',
          ).bind(vault, JSON.stringify(memTopics), asOf, asOf, asOf).all<{ topic: string; type: string; n: number }>(),
        )
        : Promise.resolve({ results: [] as { topic: string; type: string; n: number }[] }),
    ]);

    const conflictMap = new Map(conflictHeads.results.map(r => [`${r.topic}:${r.type}`, r.n]));

    for (const { row, similarity } of batch) {
      if (hydrated.length >= limit) break;

      if (row.kind === 'memory') {
        if (!allowedSet.has(`memory:${row.record_id}`)) continue;
        const memRow = memById.get(row.record_id);
        if (!memRow) continue;
        const v = publicMemory(memRow);
        if (typesFilter && !typesFilter.has(v.type)) continue;
        if (fromIso && v.occurred_at < fromIso) continue;
        if (v.occurred_at > effectiveToIso) continue;
        if (v.evidence !== 'user_statement' && v.evidence !== 'observed_action') continue;
        if ((conflictMap.get(`${v.topic}:${v.type}`) || 0) > 1) continue;
        const rerankText = buildMemoryRerankText(v);
        if (!rerankText) continue;
        if (!matchesFocus(`${v.topic} ${v.summary} ${v.context} ${(v.cues || []).join(' ')}`, focus)) continue;
        if (excludePaths.has(v.path) || emittedPaths.has(v.path)) continue;
        const lines = renderMemory(memRow).replace(/\r\n?/g, '\n').split('\n');
        const line = lines.indexOf('## Summary') + 3;
        const hit: CompactableHit = {
          kind: 'memory',
          id: v.memory_id,
          topic: v.topic,
          type: v.type,
          summary: v.summary,
          score: similarity,
          source: sourceReference(v.path, line, line),
          occurred_at: v.occurred_at,
          recorded_at: v.recorded_at,
          evidence: v.evidence,
          stance: v.stance,
          vault_synced: v.vault_synced,
          indexed_at: null,
          conflict: false,
          revision: v.revision,
          source_refs: v.source_refs,
        };
        if (byteLength(JSON.stringify(compact(hit))) > budget) continue;
        emittedPaths.add(hit.source.path);
        hydrated.push({ hit, similarity, rerankText });
        continue;
      }

      if (row.kind === 'activity') {
        if (typesFilter) continue;
        if (!allowBroadActivity && projects.length === 0) continue;
        if (!allowedSet.has(`activity:${row.record_id}`)) continue;
        const actRow = actById.get(row.record_id);
        if (!actRow) continue;
        if (projects.length > 0 && !projects.includes(actRow.project)) continue;
        if (fromIso && actRow.occurred_at < fromIso) continue;
        if (actRow.occurred_at > effectiveToIso) continue;
        const v = safeJsonParse<Activity>(actRow.payload);
        if (!v) continue;
        if (allowBroadActivity) {
          if (v.evidence !== 'user_statement' && v.evidence !== 'observed_action') continue;
        } else if (v.evidence !== 'observed_action') {
          continue;
        }
        const rerankText = buildActivityRerankText(v);
        if (!rerankText) continue;
        if (!matchesFocus(`${actRow.project} ${v.task_name} ${v.project_name} ${v.summary} ${v.details}`, focus)) continue;
        const path = activityPath(actRow.event_id);
        if (excludePaths.has(path) || emittedPaths.has(path)) continue;
        const lines = renderEvent(v, actRow.recorded_at).split('\n');
        const line = lines.indexOf('## 进展') + 3;
        const hit: CompactableHit = {
          kind: 'activity',
          id: actRow.event_id,
          topic: actRow.project,
          type: 'activity',
          summary: v.summary,
          score: similarity,
          source: sourceReference(path, line, line),
          occurred_at: actRow.occurred_at,
          recorded_at: actRow.recorded_at,
          evidence: v.evidence,
          stance: v.status,
          vault_synced: !!actRow.vault_synced,
          indexed_at: null,
          conflict: false,
          source_refs: v.sources,
        };
        if (byteLength(JSON.stringify(compact(hit))) > budget) continue;
        emittedPaths.add(hit.source.path);
        hydrated.push({ hit, similarity, rerankText });
        continue;
      }

      if (row.kind === 'episode') {
        if (typesFilter) continue;
        const epRow = epById.get(row.record_id);
        if (!epRow || !epRow.vault_synced) continue;
        const v = safeJsonParse<Episode>(epRow.payload);
        const evidence = safeJsonParse<Array<{ evidence_id: string; content: string }>>(epRow.evidence_payload);
        if (!v || !Array.isArray(evidence)) continue;
        if (v.sensitivity && v.sensitivity !== 'normal') continue;
        const rerankText = buildEpisodeEmbedText(v);
        if (!rerankText) continue;
        if (!matchesFocus(`${v.title} ${v.context} ${v.tags.join(' ')}`, focus)) continue;
        const path = episodeRecordPath(v, epRow.revision);
        if (excludePaths.has(path) || emittedPaths.has(path)) continue;
        const hit: CompactableHit = {
          kind: 'episode',
          id: `${v.episode_id}:r${epRow.revision}`,
          topic: v.tags[0] || 'episode',
          type: 'episode',
          summary: v.title,
          score: similarity,
          source: sourceReference(path, 1, 1),
          occurred_at: epRow.period_start + 'T00:00:00.000Z',
          recorded_at: epRow.recorded_at,
          evidence: 'derived',
          stance: v.status,
          vault_synced: !!epRow.vault_synced,
          indexed_at: null,
          conflict: false,
          source_refs: evidence.map(item => item.evidence_id),
          revision: epRow.revision,
          context: v.context,
        };
        if (byteLength(JSON.stringify(compact(hit))) > budget) continue;
        emittedPaths.add(hit.source.path);
        hydrated.push({ hit, similarity, rerankText });
      }
    }
  }

  return { hits: hydrated, calls: 1, scanned: vectorRows.length };
}

export async function vectorIndexStats(
  db: D1Database,
  vault: string,
): Promise<{ count: number; model: string }> {
  try {
    const row = await retryOnBusy(() =>
      db.prepare('SELECT COUNT(*) AS count FROM semantic_vectors WHERE vault=? AND model=?')
        .bind(vault, EMBEDDING_MODEL)
        .first<{ count: number }>(),
    );
    return { count: Number(row?.count ?? 0), model: EMBEDDING_MODEL };
  } catch (error) {
    if (isMissingTable(error)) return { count: 0, model: EMBEDDING_MODEL };
    throw error;
  }
}

import { supportsD1Sessions } from './d1-session.js';
import { generatedMirrorSql } from './mirrors.js';
import { NOTES_FTS_NORMALIZER } from './notes-fts.js';
import { retryOnBusy } from './read-diagnostics.js';
import type { SearchEnv } from './search.js';
import { automatic, type SemanticEnv } from './semantic-lite.js';
import { EMBEDDING_MODEL, vectorIndexStats } from './semantic-vectors.js';

export type DiagnosticWarning =
  | 'missing_perf_indexes'
  | 'mirror_notes_present'
  | 'fts_backfill_pending'
  | 'directory_truncated'
  | 'notes_stale'
  | 'pending_vault_sync'
  | 'memory_view_conflicts'
  | 'background_sync_errors'
  | 'root_mismatch';

export interface BridgeDiagnostics {
  version: '1.1.0';
  observed_at: string;
  tables: {
    notes_total: number;
    user_notes: number;
    mirror_notes: number;
    shared_activity: number;
    personal_memory: number;
    episode_records: number;
    chat_archive_messages: number;
    document_operations: number;
    working_context: number;
  };
  indexes: {
    perf_v1_indexes: {
      supersedes: boolean;
      task_evidence: boolean;
      pending: boolean;
    };
    notes_fts: {
      ready: boolean;
      indexed_notes: number;
      searchable_notes: number;
      coverage_pct: number;
      normalizer: string;
    };
    semantic_vectors: {
      enabled: boolean;
      count: number;
      model: string;
      daily_ai_used: number;
      daily_ai_limit: number;
    };
  };
  queues: {
    activity_pending: number;
    memory_pending: number;
    episode_pending: number;
    chat_archive_pending: number;
    memory_view_conflicts: number;
  };
  sync_health: {
    root_matches: boolean;
    last_full_scan_at: string | null;
    notes_stale: boolean;
    sync_complete: boolean;
    truncated_dir_count: number;
    has_skipped: boolean;
    diagnostic: string | null;
    last_errors: {
      activity: boolean;
      memory: boolean;
      chat_archive: boolean;
      episode: boolean;
    };
  };
  sessions: {
    read_sessions_configured: boolean;
    d1_sessions_supported: boolean;
  };
  warnings: DiagnosticWarning[];
}

export type DiagnosticsEnv = SearchEnv & SemanticEnv & {
  D1_READ_SESSIONS?: string;
  SYNC_INTERVAL_MINUTES?: string;
};

interface ParsedSyncState {
  complete?: boolean;
  skipped?: unknown[];
  truncatedDirCount?: number;
}

const DAILY_AI_LIMIT = 500;
const TRUNCATED_SKIP_MARKER = '[directory listing may be truncated]';

function isMissingTableError(error: unknown): boolean {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    if (/no such table/i.test(error.message)) return true;
  }
  return false;
}

function effectiveSyncIntervalMinutes(raw?: string): number {
  if (raw == null || raw.trim() === '') return 10;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(60, Math.max(2, parsed));
}

async function safeQuery<T>(action: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await retryOnBusy(action);
  } catch (error) {
    if (isMissingTableError(error)) return fallback;
    throw error;
  }
}

async function safeCount(db: D1Database, sql: string, ...params: unknown[]): Promise<number> {
  const row = await safeQuery(
    () => db.prepare(sql).bind(...params).first<{ n: number | null }>(),
    { n: 0 },
  );
  return Number(row?.n ?? 0);
}

function sanitizeDiagnosticCode(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return /^[a-z0-9_:-]{1,64}$/i.test(trimmed) ? trimmed : 'diagnostic_present';
}

export async function getBridgeDiagnostics(env: DiagnosticsEnv): Promise<BridgeDiagnostics> {
  const db = env.SEARCH_DB;
  if (!db) throw new Error('Note full-text index is not configured.');

  const vault = env.WEBDAV_ROOT;
  const mirrorPathSql = generatedMirrorSql('path');
  const mirrorNoteSql = generatedMirrorSql('n.path');
  const activityErrKey = `activity_last_error:${vault}`;
  const memoryErrKey = `memory_last_error:${vault}`;
  const chatArchiveErrKey = `chat_archive_last_error:${vault}`;
  const episodeErrKey = `episode_last_error:${vault}`;

  const [
    metaRows,
    schemaObjects,
    notesSummary,
    sharedActivityCount,
    activityPending,
    personalMemoryCount,
    memoryPending,
    episodeCount,
    episodePending,
    chatArchiveCount,
    chatArchivePending,
    memoryViewConflicts,
    documentOpsCount,
    workingContextCount,
    dailyAiUsed,
    vectorStats,
  ] = await Promise.all([
    retryOnBusy(() =>
      db.prepare(
        `SELECT key, value FROM index_meta
         WHERE key IN ('root','last_full_scan_at','sync_state','sync_diagnostic',?,?,?,?)`,
      ).bind(activityErrKey, memoryErrKey, chatArchiveErrKey, episodeErrKey).all<{ key: string; value: string }>(),
    ),
    retryOnBusy(() =>
      db.prepare(
        `SELECT type, name FROM sqlite_master
         WHERE (type='index' AND name IN ('shared_activity_supersedes','shared_activity_task_evidence','shared_activity_pending'))
            OR (type='table' AND name IN ('notes_fts','notes_fts_meta'))`,
      ).all<{ type: string; name: string }>(),
    ),
    retryOnBusy(() =>
      db.prepare(
        `SELECT COUNT(*) AS notes_total,
                COALESCE(SUM(CASE WHEN ${mirrorPathSql} THEN 1 ELSE 0 END), 0) AS mirror_notes
         FROM notes`,
      ).first<{ notes_total: number; mirror_notes: number }>(),
    ),
    safeCount(db, 'SELECT COUNT(*) AS n FROM shared_activity WHERE vault=?', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM shared_activity WHERE vault=? AND vault_synced=0', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM personal_memory WHERE vault=?', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM personal_memory WHERE vault=? AND vault_synced=0', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM episode_records WHERE vault=?', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM episode_records WHERE vault=? AND vault_synced=0', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM chat_archive_messages WHERE vault=?', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM chat_archive_messages WHERE vault=? AND vault_synced=0', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM memory_views WHERE vault=? AND sync_error IS NOT NULL', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM document_operations WHERE vault=?', vault),
    safeCount(db, 'SELECT COUNT(*) AS n FROM working_context WHERE vault=?', vault),
    safeCount(db, "SELECT reserved AS n FROM semantic_daily_usage WHERE utc_day=date('now')"),
    vectorIndexStats(db, vault).catch(error => {
      if (isMissingTableError(error)) return { count: 0, model: EMBEDDING_MODEL };
      throw error;
    }),
  ]);

  const values = Object.fromEntries(metaRows.results.map(r => [r.key, r.value]));
  const indexNames = new Set(schemaObjects.results.filter(r => r.type === 'index').map(r => r.name));
  const tableNames = new Set(schemaObjects.results.filter(r => r.type === 'table').map(r => r.name));

  const perfV1Indexes = {
    supersedes: indexNames.has('shared_activity_supersedes'),
    task_evidence: indexNames.has('shared_activity_task_evidence'),
    pending: indexNames.has('shared_activity_pending'),
  };

  const notesTotal = Number(notesSummary?.notes_total ?? 0);
  const mirrorNotes = Number(notesSummary?.mirror_notes ?? 0);
  const userNotes = Math.max(0, notesTotal - mirrorNotes);
  const searchableNotes = userNotes;

  const ftsTablesPresent = tableNames.has('notes_fts') && tableNames.has('notes_fts_meta');
  let ftsIndexedNotes = 0;
  if (ftsTablesPresent && searchableNotes > 0) {
    ftsIndexedNotes = await safeCount(
      db,
      `SELECT COUNT(*) AS n
       FROM notes n
       JOIN notes_fts_meta m ON m.path = n.path
       WHERE NOT ${mirrorNoteSql}
         AND m.indexed_at = n.indexed_at
         AND m.normalizer = ?`,
      NOTES_FTS_NORMALIZER,
    );
  }
  const ftsReady = ftsTablesPresent && ftsIndexedNotes === searchableNotes;
  const coveragePct = searchableNotes === 0
    ? (ftsTablesPresent ? 100 : 0)
    : Math.round((ftsIndexedNotes / searchableNotes) * 1000) / 10;

  let syncState: ParsedSyncState | null = null;
  if (values.sync_state) {
    try {
      const parsed = JSON.parse(values.sync_state);
      if (parsed && typeof parsed === 'object') syncState = parsed as ParsedSyncState;
    } catch {
      syncState = null;
    }
  }

  const rootMatches = values.root === vault;
  const lastFullScanAt = values.last_full_scan_at || null;
  const syncComplete = Boolean(syncState?.complete);
  const skipped = Array.isArray(syncState?.skipped) ? syncState.skipped : [];
  const hasSkipped = skipped.length > 0;
  const truncatedDirCount = typeof syncState?.truncatedDirCount === 'number'
    && Number.isFinite(syncState.truncatedDirCount)
    && syncState.truncatedDirCount > 0
    ? Math.trunc(syncState.truncatedDirCount)
    : (skipped.includes(TRUNCATED_SKIP_MARKER) ? 1 : 0);

  const intervalMinutes = effectiveSyncIntervalMinutes(env.SYNC_INTERVAL_MINUTES);
  const staleThresholdMs = Math.max(15, Math.ceil(intervalMinutes * 1.5)) * 60_000;
  const parsedLastScan = lastFullScanAt ? Date.parse(lastFullScanAt) : NaN;
  const notesStale = !lastFullScanAt
    || !Number.isFinite(parsedLastScan)
    || (Date.now() - parsedLastScan > staleThresholdMs)
    || !syncComplete;

  const diagnostic = sanitizeDiagnosticCode(values.sync_diagnostic);
  const lastErrors = {
    activity: Boolean(values[activityErrKey]),
    memory: Boolean(values[memoryErrKey]),
    chat_archive: Boolean(values[chatArchiveErrKey]),
    episode: Boolean(values[episodeErrKey]),
  };

  const semanticVectorsEnabled = Boolean(
    env.AI
    && env.ACCESS_MODE === 'vault'
    && automatic(env)
    && env.SEMANTIC_VECTORS !== 'disabled',
  );

  const sessions = {
    read_sessions_configured: env.D1_READ_SESSIONS !== 'disabled',
    d1_sessions_supported: supportsD1Sessions(db),
  };

  const warnings: DiagnosticWarning[] = [];
  if (!perfV1Indexes.supersedes || !perfV1Indexes.task_evidence || !perfV1Indexes.pending) {
    warnings.push('missing_perf_indexes');
  }
  if (mirrorNotes > 0) {
    warnings.push('mirror_notes_present');
  }
  if (searchableNotes > 0 && !ftsReady) {
    warnings.push('fts_backfill_pending');
  }
  if (truncatedDirCount > 0) {
    warnings.push('directory_truncated');
  }
  if (notesStale) {
    warnings.push('notes_stale');
  }
  if (activityPending + memoryPending + episodePending + chatArchivePending > 0) {
    warnings.push('pending_vault_sync');
  }
  if (memoryViewConflicts > 0) {
    warnings.push('memory_view_conflicts');
  }
  if (lastErrors.activity || lastErrors.memory || lastErrors.chat_archive || lastErrors.episode) {
    warnings.push('background_sync_errors');
  }
  if (!rootMatches || diagnostic === 'root_mismatch') {
    warnings.push('root_mismatch');
  }

  return {
    version: '1.1.0',
    observed_at: new Date().toISOString(),
    tables: {
      notes_total: notesTotal,
      user_notes: userNotes,
      mirror_notes: mirrorNotes,
      shared_activity: sharedActivityCount,
      personal_memory: personalMemoryCount,
      episode_records: episodeCount,
      chat_archive_messages: chatArchiveCount,
      document_operations: documentOpsCount,
      working_context: workingContextCount,
    },
    indexes: {
      perf_v1_indexes: perfV1Indexes,
      notes_fts: {
        ready: ftsReady,
        indexed_notes: ftsIndexedNotes,
        searchable_notes: searchableNotes,
        coverage_pct: coveragePct,
        normalizer: NOTES_FTS_NORMALIZER,
      },
      semantic_vectors: {
        enabled: semanticVectorsEnabled,
        count: vectorStats.count,
        model: vectorStats.model || EMBEDDING_MODEL,
        daily_ai_used: dailyAiUsed,
        daily_ai_limit: DAILY_AI_LIMIT,
      },
    },
    queues: {
      activity_pending: activityPending,
      memory_pending: memoryPending,
      episode_pending: episodePending,
      chat_archive_pending: chatArchivePending,
      memory_view_conflicts: memoryViewConflicts,
    },
    sync_health: {
      root_matches: rootMatches,
      last_full_scan_at: lastFullScanAt,
      notes_stale: notesStale,
      sync_complete: syncComplete,
      truncated_dir_count: truncatedDirCount,
      has_skipped: hasSkipped,
      diagnostic,
      last_errors: lastErrors,
    },
    sessions,
    warnings,
  };
}

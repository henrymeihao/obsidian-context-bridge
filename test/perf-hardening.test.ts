import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fixture } from './activity-fixture.js';
import { backfillNotesFtsBatch, deleteNoteFts, upsertNoteFts } from '../src/notes-fts.js';
import { searchContent } from '../src/search.js';
import { captureEpisode, EPISODE_SCOPE, recallEpisodes } from '../src/chat-archive.js';
import { captureMemory, MEMORY_SCOPE } from '../src/memory.js';
import { EMBEDDING_MODEL, syncSemanticVectors } from '../src/semantic-vectors.js';

function explain(sql: DatabaseSync, query: string, ...params: unknown[]): string {
  const rows = sql.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(params as any[])) as Array<{ detail: string }>;
  return rows.map(r => r.detail).join(' | ');
}

test('migration 0010_perf_indexes.sql preserves data, adds fts_rowid + 5 indexes, matches fresh schema, and activates query plans', () => {
  const db = new DatabaseSync(':memory:');
  const fresh = new DatabaseSync(':memory:');
  try {
    const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
    // Build pre-0010 DB by stripping 0010 indexes and fts_rowid column
    const pre0010 = schema
      .replace('CREATE INDEX IF NOT EXISTS notes_path_indexed_at ON notes(path, indexed_at);\n', '')
      .replace('CREATE INDEX IF NOT EXISTS memory_views_errors ON memory_views(vault) WHERE sync_error IS NOT NULL;\n', '')
      .replace('CREATE INDEX IF NOT EXISTS document_ops_stale_backup ON document_operations(vault, created_at) WHERE verified = 1 AND backup IS NOT NULL;\n', '')
      .replace('CREATE INDEX IF NOT EXISTS chat_archive_captures_pending ON chat_archive_captures(vault) WHERE vault_synced = 0;\n', '')
      .replace('CREATE INDEX IF NOT EXISTS semantic_vectors_vault_model ON semantic_vectors(vault, model, kind, topic, updated_at DESC);\n', '')
      .replace(' normalizer TEXT NOT NULL,\n fts_rowid INTEGER\n', ' normalizer TEXT NOT NULL\n');
    db.exec(pre0010);
    db.prepare('INSERT INTO notes(path,content,lower_content,bytes,indexed_at) VALUES(?,?,?,?,?)')
      .run('keep.md', 'preserved body', 'preserved body', 14, '2026-01-01T00:00:00Z');
    db.prepare('INSERT INTO notes_fts_meta(path,indexed_at,normalizer) VALUES(?,?,?)')
      .run('keep.md', '2026-01-01T00:00:00Z', 'v1.1-ascii-bigram-trigram');

    const migration0010 = readFileSync(new URL('../migrations/0010_perf_indexes.sql', import.meta.url), 'utf8');
    db.exec(migration0010);
    fresh.exec(schema);

    assert.equal((db.prepare("SELECT content FROM notes WHERE path='keep.md'").get() as { content: string }).content, 'preserved body');
    for (const table of ['notes', 'notes_fts_meta', 'semantic_vectors', 'document_operations', 'chat_archive_captures', 'memory_views']) {
      assert.deepEqual(
        db.prepare(`PRAGMA table_info(${table})`).all(),
        fresh.prepare(`PRAGMA table_info(${table})`).all(),
        `table_info mismatch on ${table}`,
      );
      const dbIdx = new Set((db.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map(r => r.name));
      const freshIdx = new Set((fresh.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map(r => r.name));
      assert.deepEqual(dbIdx, freshIdx, `index_list mismatch on ${table}`);
    }

    // Verify EXPLAIN QUERY PLAN uses each new / fixed index
    const notesPlan = explain(fresh, 'SELECT path FROM notes WHERE path=? AND indexed_at=?', 'keep.md', '2026-01-01T00:00:00Z');
    assert.match(notesPlan, /notes_path_indexed_at|sqlite_autoindex_notes_1/);

    const wcSupersedesPlan = explain(
      fresh,
      `SELECT 1 FROM shared_activity c WHERE c.vault=? AND json_extract(c.payload,'$.supersedes') IS NOT NULL AND CAST(json_extract(c.payload,'$.supersedes') AS TEXT)=?`,
      'fixture',
      'ev_1',
    );
    assert.match(wcSupersedesPlan, /shared_activity_supersedes/, `expected shared_activity_supersedes, got: ${wcSupersedesPlan}`);

    const backupPlan = explain(
      fresh,
      'SELECT 1 FROM document_operations WHERE vault=? AND verified=1 AND backup IS NOT NULL AND created_at < ?',
      'fixture',
      1000,
    );
    assert.match(backupPlan, /document_ops_stale_backup/, `expected document_ops_stale_backup, got: ${backupPlan}`);

    const pendingCapturesPlan = explain(
      fresh,
      'SELECT 1 FROM chat_archive_captures WHERE vault=? AND vault_synced=0 LIMIT 1',
      'fixture',
    );
    assert.match(pendingCapturesPlan, /chat_archive_captures_pending/, `expected chat_archive_captures_pending, got: ${pendingCapturesPlan}`);

    const memViewErrPlan = explain(
      fresh,
      'SELECT 1 FROM memory_views WHERE vault=? AND sync_error IS NOT NULL LIMIT 1',
      'fixture',
    );
    assert.match(memViewErrPlan, /memory_views_errors/, `expected memory_views_errors, got: ${memViewErrPlan}`);

    const vecPlan = explain(
      fresh,
      "SELECT kind, record_id FROM semantic_vectors WHERE vault=? AND model=? AND kind='memory' ORDER BY updated_at DESC LIMIT 2000",
      'fixture',
      EMBEDDING_MODEL,
    );
    assert.match(vecPlan, /semantic_vectors_vault_model/, `expected semantic_vectors_vault_model, got: ${vecPlan}`);

    const ftsDeletePlan = explain(fresh, 'DELETE FROM notes_fts WHERE rowid=?', 1);
    assert.match(ftsDeletePlan, /INDEX 0:=/, `expected FTS5 rowid seek INDEX 0:=, got: ${ftsDeletePlan}`);
  } finally {
    db.close();
    fresh.close();
  }
});

test('upsertNoteFts & deleteNoteFts track fts_rowid and delete by rowid without full-table scans', async () => {
  const f = fixture();
  try {
    const queries: string[] = [];
    const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
    const trackedDb = {
      ...f.env.SEARCH_DB,
      prepare(sql: string) {
        queries.push(sql);
        return origPrepare(sql);
      },
      batch(stmts: D1PreparedStatement[]) {
        return f.env.SEARCH_DB.batch(stmts);
      },
    } as unknown as D1Database;

    // Initial insert: sets fts_rowid in notes_fts_meta
    await upsertNoteFts(trackedDb, 'notes/a.md', 'alpha version one', '2026-01-01T00:00:00Z');
    const meta1 = f.sql.prepare("SELECT fts_rowid FROM notes_fts_meta WHERE path='notes/a.md'").get() as { fts_rowid: number | null };
    assert.ok(typeof meta1.fts_rowid === 'number' && meta1.fts_rowid > 0, 'fts_rowid must be recorded');

    // Update: deletes by rowid (never WHERE path=?)
    queries.length = 0;
    await upsertNoteFts(trackedDb, 'notes/a.md', 'beta version two', '2026-01-02T00:00:00Z');
    assert.ok(queries.some(q => q.includes('DELETE FROM notes_fts WHERE rowid=?')));
    assert.ok(!queries.some(q => q.includes('DELETE FROM notes_fts WHERE path=?')));
    assert.equal((f.sql.prepare("SELECT COUNT(*) AS n FROM notes_fts WHERE path='notes/a.md'").get() as { n: number }).n, 1);

    // Delete: deletes by rowid
    queries.length = 0;
    await deleteNoteFts(trackedDb, 'notes/a.md');
    assert.ok(queries.some(q => q.includes('DELETE FROM notes_fts WHERE rowid=?')));
    assert.ok(!queries.some(q => q.includes('DELETE FROM notes_fts WHERE path=?')));
    assert.equal((f.sql.prepare('SELECT COUNT(*) AS n FROM notes_fts').get() as { n: number }).n, 0);
  } finally {
    f.sql.close();
  }
});

test('searchContent uses FTS5 even when legacy mirror rows exist in notes and enforces regex scan budget', async () => {
  const f = fixture();
  try {
    f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
    f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)')
      .run('notes/user.md', 'quartzneedle target line', 'quartzneedle target line', 24, null, '1', '2026-01-01T00:00:00Z', 'g1');
    // Seed a legacy mirror note row in notes (excluded from notes_fts)
    f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)')
      .run('Agent共享/最近动态.md', 'quartzneedle mirror line', 'quartzneedle mirror line', 24, null, '1', '2026-01-01T00:00:00Z', 'g1');
    await backfillNotesFtsBatch(f.env, 25);

    const seenSql: string[] = [];
    const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
    const trackedEnv = {
      ...f.env,
      SEARCH_DB: {
        ...f.env.SEARCH_DB,
        prepare(sql: string) {
          seenSql.push(sql);
          return origPrepare(sql);
        },
      } as unknown as D1Database,
    };

    const res = await searchContent(trackedEnv, { query: 'quartzneedle' });
    assert.equal(res.matches.length, 1);
    assert.equal(res.matches[0].path, 'notes/user.md');
    assert.ok(
      seenSql.some(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes') && q.includes('notes_fts')),
      'searchContent must still use notes_fts when legacy mirror rows are present',
    );
  } finally {
    f.sql.close();
  }
});

test('idle syncSemanticVectors skips full payload scan via dirty watermark; recallEpisodes batches prior evidence lookup', async () => {
  const f = fixture();
  try {
    f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
    await captureMemory(f.env, {
      memory_id: 'mem_wm_001',
      topic: 'outdoor-gear',
      type: 'preference',
      summary: '轻量化帐篷优先考虑抗风结构',
      context: '',
      agent: 'fixture',
      session_ref: 's1',
      source_refs: ['fixture:1'],
      evidence: 'user_statement',
      stance: 'confirmed',
      occurred_at: '2026-01-01T00:00:00Z',
      valid_from: '2026-01-01T00:00:00Z',
      authorization_ref: 'fixture:ok',
    }, [MEMORY_SCOPE], f.fetcher);

    const seenSql: string[] = [];
    const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
    const trackedDb = {
      ...f.env.SEARCH_DB,
      prepare(sql: string) {
        seenSql.push(sql);
        return origPrepare(sql);
      },
      batch(stmts: D1PreparedStatement[]) {
        return f.env.SEARCH_DB.batch(stmts);
      },
    } as unknown as D1Database;

    const env: any = {
      ...f.env,
      SEARCH_DB: trackedDb,
      SEMANTIC_LITE: 'enabled',
      SEMANTIC_POLICY: 'filtered-v1',
      AI: {
        async run(_model: string, input: { text: string[] }) {
          return { data: input.text.map(() => Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0.1))) };
        },
      },
    };
    const r1 = await syncSemanticVectors(env, 20);
    assert.equal(r1.embedded, 1);

    // Second idle call must short-circuit on watermark without reading payloads or writing anything
    seenSql.length = 0;
    const r2 = await syncSemanticVectors(env, 20);
    assert.deepEqual(r2, { embedded: 0, skipped: 0, pruned: 0 });
    assert.ok(!seenSql.some(q => q.includes('SELECT m.memory_id, m.topic, m.type, m.payload')), 'idle sync must not scan personal_memory payloads');
    assert.ok(!seenSql.some(q => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q)), 'idle sync must do 0 writes');

    // recallEpisodes batching: 3 multi-revision episodes -> 1 prior-evidence SQL query (not 3!)
    for (let i = 1; i <= 3; i++) {
      const evId = `ev_batch_0${i}`;
      const epId = `ep_batch_0${i}`;
      await captureEpisode(f.env, {
        capture_id: `cap_batch_r1_${i}`,
        revision: 1,
        evidence: [{
          evidence_id: evId,
          source: { platform: 'chatgpt', conversation_id: `conv-${i}`, source_window: 'original window' },
          occurred_at: '2026-01-10T00:00:00Z',
          evidence_type: 'user_statement',
          content: `Batch episode ${i} evidence`,
          confidence: 'explicit',
        }],
        episode: {
          episode_id: epId,
          title: `Batch episode ${i}`,
          period: { start: '2026-01-10', end: '2026-01-10' },
          status: 'ongoing',
          evidence_refs: [evId],
          tags: ['batch-test'],
        },
      }, [EPISODE_SCOPE], f.fetcher);
      await captureEpisode(f.env, {
        capture_id: `cap_batch_r2_${i}`,
        revision: 2,
        evidence: [{
          evidence_id: evId,
          source: { platform: 'chatgpt', conversation_id: `conv-${i}`, source_window: 'paraphrased window' },
          occurred_at: '2026-01-10T00:00:00Z',
          evidence_type: 'user_statement',
          content: `Batch episode ${i} evidence`,
          confidence: 'explicit',
        }],
        episode: {
          episode_id: epId,
          title: `Batch episode ${i} updated`,
          period: { start: '2026-01-10', end: '2026-01-11' },
          status: 'resolved',
          evidence_refs: [evId],
          tags: ['batch-test'],
        },
      }, [EPISODE_SCOPE], f.fetcher);
    }

    seenSql.length = 0;
    const recalled = await recallEpisodes({ ...f.env, SEARCH_DB: trackedDb }, { topic: 'batch-test', detail: 'full' });
    assert.equal(recalled.matches.length, 3);
    for (const match of recalled.matches) {
      assert.equal(match.evidence[0].source.source_window, 'original window', 'batched canonicalization must preserve original source_window');
    }
    const priorQueries = seenSql.filter(q => q.includes('e.episode_id IN (SELECT value FROM json_each(?))'));
    assert.equal(priorQueries.length, 1, `expected 1 batched prior-evidence query, got ${priorQueries.length}`);
  } finally {
    f.sql.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import {
  BOOKMARK_TTL_MS,
  createSessionEnv,
  resetSessionBookmarks,
  supportsD1Sessions,
  withD1Session,
} from '../src/d1-session.js';
import { getBridgeDiagnostics, type DiagnosticsEnv } from '../src/diagnostics.js';
import { NOTES_FTS_NORMALIZER, upsertNoteFts } from '../src/notes-fts.js';
import { EMBEDDING_MODEL } from '../src/semantic-vectors.js';

registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'cloudflare:workers' ? { url: specifier, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    return url === 'cloudflare:workers'
      ? { format: 'module', source: 'export class WorkerEntrypoint {}', shortCircuit: true }
      : next(url, context);
  },
});
const { default: worker, createMcpServer } = await import('../src/index.js');

function createSqliteD1(sql: DatabaseSync, options: {
  onQuery?: (query: string, kind: 'run' | 'first' | 'all', args: unknown[]) => void | Promise<void>;
} = {}) {
  const queries: { query: string; kind: 'run' | 'first' | 'all'; args: unknown[] }[] = [];
  const db = {
    async batch(statements: { run(): Promise<unknown> }[]) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of statements) results.push(await stmt.run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
    prepare(query: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) { args = values; return stmt; },
        async run() {
          queries.push({ query, kind: 'run', args });
          if (options.onQuery) await options.onQuery(query, 'run', args);
          const { changes } = sql.prepare(query).run(...(args as any[]));
          return { success: true, meta: { changes } };
        },
        async first(column?: string) {
          queries.push({ query, kind: 'first', args });
          if (options.onQuery) await options.onQuery(query, 'first', args);
          const row = sql.prepare(query).get(...(args as any[])) as Record<string, unknown> | undefined;
          return column ? row?.[column] ?? null : row ?? null;
        },
        async all() {
          queries.push({ query, kind: 'all', args });
          if (options.onQuery) await options.onQuery(query, 'all', args);
          return { results: sql.prepare(query).all(...(args as any[])), success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return { db, queries };
}

function makeMockSessionDb(nextBookmark: () => string | null) {
  const calls: string[] = [];
  const db = {
    prepare() { throw new Error('raw prepare should not be called when session active'); },
    withSession(constraint?: string) {
      calls.push(constraint ?? '');
      const session = {
        __constraint: constraint,
        prepare() { return {}; },
        batch() { return Promise.resolve([]); },
        getBookmark() { return nextBookmark(); },
      };
      return session as unknown as D1DatabaseSession;
    },
  } as unknown as D1Database;
  return { db, calls };
}

test('createSessionEnv routes read/write sessions, propagates bookmarks within TTL, handles expiry, cap, opt-out and fallback', async () => {
  resetSessionBookmarks();
  let seq = 0;
  const { db, calls } = makeMockSessionDb(() => `bm-${++seq}`);
  const baseEnv = { SEARCH_DB: db, WEBDAV_ROOT: 'vault-alpha' };

  assert.equal(supportsD1Sessions(db), true);
  assert.equal(supportsD1Sessions(undefined), false);

  // 1. Fresh read uses 'first-unconstrained'
  const r1 = createSessionEnv(baseEnv, 'read');
  assert.equal(calls.at(-1), 'first-unconstrained');
  assert.equal(supportsD1Sessions(r1.env.SEARCH_DB), true, 'active D1DatabaseSession must still report d1_sessions_supported=true');
  r1.finish(); // read finish does not store a bookmark

  // 2. Subsequent read still uses 'first-unconstrained' because no write happened
  const r2 = createSessionEnv(baseEnv, 'read');
  assert.equal(calls.at(-1), 'first-unconstrained');
  r2.finish();

  // 3. Write uses 'first-primary' and captures bookmark on finish()
  const w1 = createSessionEnv(baseEnv, 'write');
  assert.equal(calls.at(-1), 'first-primary');
  w1.finish(); // records bm-1 for vault-alpha

  // 4. Subsequent read within TTL reuses the write bookmark for the same vault
  const r3 = createSessionEnv(baseEnv, 'read');
  assert.equal(calls.at(-1), 'bm-1');
  r3.finish();

  // 5. Different vault still uses 'first-unconstrained'
  const rOther = createSessionEnv({ ...baseEnv, WEBDAV_ROOT: 'vault-beta' }, 'read');
  assert.equal(calls.at(-1), 'first-unconstrained');
  rOther.finish();

  // 6. TTL expiry reverts read to 'first-unconstrained'
  const realNow = Date.now;
  try {
    const start = realNow();
    Date.now = () => start + BOOKMARK_TTL_MS + 1;
    const rExpired = createSessionEnv(baseEnv, 'read');
    assert.equal(calls.at(-1), 'first-unconstrained');
    rExpired.finish();
  } finally {
    Date.now = realNow;
  }

  // 7. Map cap at 32 entries evicts oldest vaults
  resetSessionBookmarks();
  for (let i = 0; i < 35; i++) {
    const w = createSessionEnv({ SEARCH_DB: db, WEBDAV_ROOT: `vault-${i}` }, 'write');
    w.finish();
  }
  const rOldest = createSessionEnv({ SEARCH_DB: db, WEBDAV_ROOT: 'vault-0' }, 'read');
  assert.equal(calls.at(-1), 'first-unconstrained', 'evicted vault must fall back to first-unconstrained');
  rOldest.finish();
  const rNewest = createSessionEnv({ SEARCH_DB: db, WEBDAV_ROOT: 'vault-34' }, 'read');
  assert.notEqual(calls.at(-1), 'first-unconstrained', 'recent vault within 32-entry cap must keep bookmark');
  rNewest.finish();

  // 8. Explicit D1_READ_SESSIONS='disabled' opt-out bypasses withSession
  const countBeforeDisabled = calls.length;
  const disabled = createSessionEnv({ ...baseEnv, D1_READ_SESSIONS: 'disabled' }, 'read');
  assert.equal(disabled.env, disabled.env);
  assert.equal(disabled.env.SEARCH_DB, db);
  assert.equal(calls.length, countBeforeDisabled);
  disabled.finish();

  // 9. Graceful fallback when withSession is absent (e.g. node:sqlite mock) or SEARCH_DB undefined
  const sqliteMock = { prepare() { return {}; } } as unknown as D1Database;
  assert.equal(supportsD1Sessions(sqliteMock), false);
  const fallback = createSessionEnv({ SEARCH_DB: sqliteMock, WEBDAV_ROOT: 'vault-alpha' }, 'write');
  assert.equal(fallback.env.SEARCH_DB, sqliteMock);
  fallback.finish();

  const noDb = createSessionEnv({ WEBDAV_ROOT: 'vault-alpha', SEARCH_DB: undefined as D1Database | undefined }, 'read');
  assert.equal(noDb.env.SEARCH_DB, undefined);
  noDb.finish();

  // 10. withD1Session captures bookmark in finally even if callback throws
  resetSessionBookmarks();
  await assert.rejects(
    () => withD1Session(baseEnv, 'write', async () => { throw new Error('boom'); }),
    /boom/,
  );
  const afterErr = createSessionEnv(baseEnv, 'read');
  assert.match(calls.at(-1)!, /^bm-\d+$/);
  afterErr.finish();
});

test('getBridgeDiagnostics reports clean healthy DB, exact warning codes on unhealthy DB, pre-0009 fallback, retryOnBusy, and zero privacy leakage', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const { db } = createSqliteD1(sql);

  const vault = 'fixture-healthy';
  const nowIso = new Date().toISOString();
  sql.prepare("INSERT INTO index_meta(key,value) VALUES('root',?)").run(vault);
  sql.prepare("INSERT INTO index_meta(key,value) VALUES('last_full_scan_at',?)").run(nowIso);
  sql.prepare("INSERT INTO index_meta(key,value) VALUES('sync_state',?)").run(JSON.stringify({
    generation: nowIso,
    queue: [],
    pending: [],
    complete: true,
    skipped: [],
    truncatedDirCount: 0,
  }));
  sql.prepare('INSERT INTO notes(path,content,lower_content,bytes,modified,etag,indexed_at,seen_generation) VALUES(?,?,?,?,?,?,?,?)')
    .run('notes/alpha.md', 'Alpha content', 'alpha content', 13, nowIso, 'e1', nowIso, nowIso);
  await upsertNoteFts(db, 'notes/alpha.md', 'Alpha content', nowIso);

  const healthyEnv: DiagnosticsEnv = {
    ACCESS_MODE: 'vault',
    WEBDAV_ROOT: vault,
    ALLOWED_NOTES: '',
    WEBDAV_USERNAME: 'fixture',
    WEBDAV_PASSWORD: 'fixture-password',
    SEARCH_DB: db,
  };
  const healthy = await getBridgeDiagnostics(healthyEnv);
  assert.equal(healthy.version, '1.1.0');
  assert.deepEqual(healthy.warnings, []);
  assert.deepEqual(healthy.tables, {
    notes_total: 1,
    user_notes: 1,
    mirror_notes: 0,
    shared_activity: 0,
    personal_memory: 0,
    episode_records: 0,
    chat_archive_messages: 0,
    document_operations: 0,
    working_context: 0,
  });
  assert.deepEqual(healthy.indexes.perf_v1_indexes, {
    supersedes: true,
    task_evidence: true,
    pending: true,
  });
  assert.deepEqual(healthy.indexes.notes_fts, {
    ready: true,
    indexed_notes: 1,
    searchable_notes: 1,
    coverage_pct: 100,
    normalizer: NOTES_FTS_NORMALIZER,
  });
  assert.equal(healthy.indexes.semantic_vectors.model, EMBEDDING_MODEL);
  assert.equal(healthy.indexes.semantic_vectors.daily_ai_limit, 500);
  assert.equal(healthy.indexes.semantic_vectors.enabled, false);
  assert.equal(healthy.sync_health.root_matches, true);
  assert.equal(healthy.sync_health.notes_stale, false);
  assert.equal(healthy.sync_health.sync_complete, true);
  assert.equal(healthy.sync_health.truncated_dir_count, 0);
  assert.equal(healthy.sessions.read_sessions_configured, true);
  assert.equal(healthy.sessions.d1_sessions_supported, false);

  // Now degrade every operational axis + plant privacy canaries
  const canaryVault = 'secret-vault-canary-999';
  const canaryFolder = 'private-folder-canary';
  const canaryBody = 'TOP_SECRET_NOTE_BODY_CANARY_XYZ';
  const canaryError = 'secret-internal-error-canary';
  const canaryPassword = 'SUPER_SECRET_PASSWORD_CANARY';

  sql.exec('DROP INDEX shared_activity_pending');
  sql.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('root',?)").run('wrong-root-canary');
  sql.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('sync_diagnostic',?)").run('root_mismatch');
  sql.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('last_full_scan_at',?)").run('2020-01-01T00:00:00.000Z');
  sql.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('sync_state',?)").run(JSON.stringify({
    generation: '2020-01-01T00:00:00.000Z',
    queue: [],
    pending: [],
    complete: false,
    skipped: [`${canaryFolder}/skipped-canary.md`, '[directory listing may be truncated]'],
    truncatedDirCount: 2,
  }));
  sql.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)").run(`activity_last_error:${canaryVault}`, JSON.stringify({ message: canaryError }));
  sql.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)").run(`memory_last_error:${canaryVault}`, 'background_retry');

  // Unindexed user note + mirror notes
  sql.prepare('INSERT INTO notes(path,content,lower_content,bytes,modified,etag,indexed_at,seen_generation) VALUES(?,?,?,?,?,?,?,?)')
    .run(`${canaryFolder}/diary.md`, canaryBody, canaryBody.toLowerCase(), 31, nowIso, 'e2', nowIso, nowIso);
  sql.prepare('INSERT INTO notes(path,content,lower_content,bytes,modified,etag,indexed_at,seen_generation) VALUES(?,?,?,?,?,?,?,?)')
    .run('Agent共享/活动记录/act_001.md', 'Mirror text', 'mirror text', 11, nowIso, 'e3', nowIso, nowIso);
  sql.prepare('INSERT INTO notes(path,content,lower_content,bytes,modified,etag,indexed_at,seen_generation) VALUES(?,?,?,?,?,?,?,?)')
    .run('Agent共享/Chat Archive/chat_001.md', 'Archive text', 'archive text', 12, nowIso, 'e4', nowIso, nowIso);

  // Pending queues & view conflict
  sql.prepare(`INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at,vault_synced)
    VALUES(?,?,?,?,?,?,?,?,0)`).run(canaryVault, 'ev_1', '{"summary":"secret"}', 'fp1', 'proj', 'task', nowIso, nowIso);
  sql.prepare(`INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,supersedes,revision,occurred_at,recorded_at,vault_synced)
    VALUES(?,?,?,?,?,?,?,NULL,1,?,?,0)`).run(canaryVault, 'mem_1', 'topic-1', 'decision', '{"summary":"secret"}', 'fp2', 'dk1', nowIso, nowIso);
  sql.prepare(`INSERT INTO episode_records(vault,episode_id,revision,capture_id,payload,evidence_payload,fingerprint,period_start,period_end,tags,recorded_at,vault_synced)
    VALUES(?,?,1,?,?,?,?,?,?,?,?,0)`).run(canaryVault, 'ep_1', 'cap_ep_1', '{}', '[]', 'fp3', '2026-01-01', '2026-01-01', '[]', nowIso);
  sql.prepare(`INSERT INTO chat_archive_messages(vault,conversation_id,message_id,capture_id,payload,fingerprint,occurred_at,recorded_at,vault_synced)
    VALUES(?,?,?,?,?,?,?,?,0)`).run(canaryVault, 'conv_1', 'msg_1', 'cap_1', '{}', 'fp4', nowIso, nowIso);
  sql.prepare(`INSERT INTO memory_views(vault,topic,content,sync_error) VALUES(?,?,?,'manual_view_conflict')`)
    .run(canaryVault, 'topic-1', canaryBody);
  sql.prepare(`INSERT INTO semantic_daily_usage(utc_day,reserved) VALUES(date('now'), 7)`).run();

  let busyInjected = 0;
  const flaky = createSqliteD1(sql, {
    onQuery(query) {
      if (query.includes('FROM index_meta') && ++busyInjected <= 2) {
        throw new Error('D1_ERROR: SQLITE_BUSY: database is locked');
      }
    },
  });

  const degraded = await getBridgeDiagnostics({
    ...healthyEnv,
    WEBDAV_ROOT: canaryVault,
    WEBDAV_PASSWORD: canaryPassword,
    D1_READ_SESSIONS: 'disabled',
    SEARCH_DB: flaky.db,
  });

  assert.equal(busyInjected, 3, 'getBridgeDiagnostics must retry transient SQLITE_BUSY errors');
  assert.deepEqual(degraded.warnings, [
    'missing_perf_indexes',
    'mirror_notes_present',
    'fts_backfill_pending',
    'directory_truncated',
    'notes_stale',
    'pending_vault_sync',
    'memory_view_conflicts',
    'background_sync_errors',
    'root_mismatch',
  ]);
  assert.equal(degraded.tables.notes_total, 4);
  assert.equal(degraded.tables.user_notes, 2);
  assert.equal(degraded.tables.mirror_notes, 2);
  assert.equal(degraded.indexes.perf_v1_indexes.pending, false);
  assert.equal(degraded.indexes.notes_fts.ready, false);
  assert.equal(degraded.indexes.notes_fts.indexed_notes, 1);
  assert.equal(degraded.indexes.notes_fts.searchable_notes, 2);
  assert.equal(degraded.indexes.notes_fts.coverage_pct, 50);
  assert.equal(degraded.indexes.semantic_vectors.daily_ai_used, 7);
  assert.deepEqual(degraded.queues, {
    activity_pending: 1,
    memory_pending: 1,
    episode_pending: 1,
    chat_archive_pending: 1,
    memory_view_conflicts: 1,
  });
  assert.equal(degraded.sync_health.truncated_dir_count, 2);
  assert.equal(degraded.sync_health.has_skipped, true);
  assert.deepEqual(degraded.sync_health.last_errors, {
    activity: true,
    memory: true,
    chat_archive: false,
    episode: false,
  });
  assert.equal(degraded.sessions.read_sessions_configured, false);

  // Strict privacy invariant: zero leakage of vault name, folder name, note body, password, or error string
  const serialized = JSON.stringify(degraded);
  for (const secret of [canaryVault, 'wrong-root-canary', canaryFolder, canaryBody, canaryError, canaryPassword]) {
    assert.equal(serialized.includes(secret), false, `diagnostics leaked sensitive string: ${secret}`);
  }

  // Pre-0009 DB tolerance: drop notes_fts, notes_fts_meta, semantic_vectors
  sql.exec('DROP TABLE notes_fts; DROP TABLE notes_fts_meta; DROP TABLE semantic_vectors;');
  const pre0009 = await getBridgeDiagnostics({ ...healthyEnv, WEBDAV_ROOT: canaryVault, SEARCH_DB: db });
  assert.equal(pre0009.indexes.notes_fts.ready, false);
  assert.equal(pre0009.indexes.notes_fts.indexed_notes, 0);
  assert.equal(pre0009.indexes.notes_fts.coverage_pct, 0);
  assert.equal(pre0009.indexes.semantic_vectors.count, 0);
  assert.ok(pre0009.warnings.includes('fts_backfill_pending'));

  sql.close();
});

test('real Miniflare workerd serves /health v1.1.0, MCP get_bridge_diagnostics with D1 sessions, and scope check', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import worker, { createMcpServer } from './src/index.ts';
        import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
        export default {
          async fetch(request, env, ctx) {
            const url = new URL(request.url);
            if (url.pathname === '/health') {
              return worker.fetch(request, { ...env, PUBLIC_ORIGIN: url.origin }, ctx);
            }
            const scopes = url.searchParams.get('noscope') ? [] : ['context:read'];
            const server = createMcpServer(env, scopes);
            const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            await server.connect(transport);
            return transport.handleRequest(request);
          }
        };
      `,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:*', 'node:*'],
    write: false,
  });

  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: '2026-11-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    d1Databases: { SEARCH_DB: 'isolated-sessions-diagnostics' },
    kvNamespaces: ['OAUTH_KV'],
    bindings: {
      ACCESS_MODE: 'vault',
      WEBDAV_ROOT: 'fixture',
      ALLOWED_NOTES: '',
      WEBDAV_USERNAME: 'fixture',
      WEBDAV_PASSWORD: 'fixture',
      OWNER_KEY_SHA256: '0'.repeat(64),
    },
  }));

  try {
    const db = await mf.getD1Database('SEARCH_DB');
    await db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8').split('\n').filter(l => !l.trimStart().startsWith('--')).join(' '));
    const nowIso = new Date().toISOString();
    await db.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('root','fixture')").run();
    await db.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('last_full_scan_at',?)").bind(nowIso).run();
    await db.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('sync_state',?)")
      .bind(JSON.stringify({ generation: nowIso, queue: [], pending: [], complete: true, skipped: [], truncatedDirCount: 0 })).run();

    // 1. /health reports version 1.1.0
    const healthRes = await mf.dispatchFetch('https://fixture.invalid/health');
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json() as { status: string; version: string };
    assert.equal(health.status, 'ok');
    assert.equal(health.version, '1.1.0');

    // 2. MCP initialize reports serverInfo.version === '1.1.0'
    const rpc = async (path: string, method: string, params: Record<string, unknown>) => {
      const res = await mf.dispatchFetch(`https://fixture.invalid${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return res.json() as Promise<any>;
    };

    const init = await rpc('/mcp', 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.version, '1.1.0');

    // 3. tools/list exposes read-only get_bridge_diagnostics
    const listed = await rpc('/mcp', 'tools/list', {});
    const diagTool = listed.result.tools.find((t: { name: string }) => t.name === 'get_bridge_diagnostics');
    assert.ok(diagTool, 'get_bridge_diagnostics must be registered in vault mode');
    assert.equal(diagTool.annotations?.readOnlyHint, true);

    // 4. Calling get_bridge_diagnostics over workerd D1 returns healthy report with d1_sessions_supported=true
    const call = await rpc('/mcp', 'tools/call', { name: 'get_bridge_diagnostics', arguments: {} });
    assert.ok(!call.result.isError, JSON.stringify(call));
    const report = JSON.parse(call.result.content[0].text);
    assert.equal(report.version, '1.1.0');
    assert.deepEqual(report.warnings, []);
    assert.equal(report.sessions.read_sessions_configured, true);
    assert.equal(report.sessions.d1_sessions_supported, true);
    assert.deepEqual(report.indexes.perf_v1_indexes, { supersedes: true, task_evidence: true, pending: true });

    // 5. Missing context:read scope is rejected cleanly
    const denied = await rpc('/mcp?noscope=1', 'tools/call', { name: 'get_bridge_diagnostics', arguments: {} });
    assert.equal(denied.result.isError, true);
    assert.ok(denied.result._meta['mcp/www_authenticate'][0].includes('context:read'));
  } finally {
    await mf.dispose();
  }
});

test('scheduled() runs FTS backfill and semantic vector sync sequentially before syncIndex, is 0-write when idle, and preserves failCheckpointAt isolation', async () => {
  // Part A: Sequential order + backfill + vector sync + 0-write idle round
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const nowIso = new Date().toISOString();
  sql.prepare("INSERT INTO index_meta(key,value) VALUES('root','fixture')").run();
  sql.prepare("INSERT INTO index_meta(key,value) VALUES('last_full_scan_at',?)").run(nowIso);
  sql.prepare("INSERT INTO index_meta(key,value) VALUES('sync_state',?)").run(JSON.stringify({
    generation: nowIso,
    queue: [],
    pending: [],
    complete: true,
    skipped: [],
    nextScanAfter: Date.now() + 600_000,
  }));
  // Seed one user note missing from notes_fts_meta and one synced memory eligible for vector sync
  sql.prepare('INSERT INTO notes(path,content,lower_content,bytes,modified,etag,indexed_at,seen_generation) VALUES(?,?,?,?,?,?,?,?)')
    .run('notes/garden.md', 'Spring garden plan for balcony herbs', 'spring garden plan for balcony herbs', 36, nowIso, 'e1', nowIso, nowIso);
  const memPayload = {
    memory_id: 'sched_mem_001',
    topic: 'gardening',
    type: 'preference',
    summary: 'Prefer growing rosemary and basil on sunny balcony',
    agent: 'Fixture',
    session_ref: 'fixture-session',
    source_refs: ['fixture:note'],
    evidence: 'user_statement',
    stance: 'confirmed',
    sensitivity: 'normal',
    occurred_at: '2026-01-01T00:00:00Z',
    valid_from: '2026-01-01T00:00:00Z',
    authorization_ref: 'fixture:authorized',
  };
  sql.prepare(`INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,supersedes,revision,occurred_at,recorded_at,vault_synced)
    VALUES('fixture','sched_mem_001','gardening','preference',?,'fp1','dk1',NULL,1,'2026-01-01T00:00:00Z',?,1)`)
    .run(JSON.stringify(memPayload), nowIso);

  const activeTasks = new Map<string, number>();
  let concurrentTasks = 0;
  let maxConcurrentTasks = 0;
  const order: string[] = [];
  const classifyTask = (query: string): string | null => {
    if (query.includes('chat_archive')) return 'chat_archive';
    if (query.includes('episode_records') && query.includes('retry_after')) return 'episode';
    if (query.includes('shared_activity') && query.includes('recorded_at')) return 'activity';
    if (query.includes('memory_views') || query.includes('memory_last_error')) return 'memory';
    if (query.includes('notes_fts')) return 'fts_backfill';
    if (query.includes('semantic_vectors') || query.includes('semantic_daily_usage')) return 'semantic_vectors';
    if (query.includes("key IN ('root','sync_state','sync_diagnostic')")) return 'sync_index';
    return null;
  };
  const logged = createSqliteD1(sql, {
    async onQuery(query) {
      const task = classifyTask(query);
      if (task) {
        if (order.at(-1) !== task) order.push(task);
        const count = (activeTasks.get(task) ?? 0) + 1;
        activeTasks.set(task, count);
        if (count === 1) {
          concurrentTasks++;
          maxConcurrentTasks = Math.max(maxConcurrentTasks, concurrentTasks);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 2));
      if (task) {
        const remaining = (activeTasks.get(task) ?? 1) - 1;
        if (remaining === 0) {
          activeTasks.delete(task);
          concurrentTasks--;
        } else {
          activeTasks.set(task, remaining);
        }
      }
    },
  });

  let aiCalls = 0;
  const mockAi = {
    async run(model: string, input: { text?: string[] }) {
      aiCalls++;
      assert.equal(model, EMBEDDING_MODEL);
      const count = Array.isArray(input.text) ? input.text.length : 1;
      return { data: Array.from({ length: count }, () => Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0.05))) };
    },
  };

  const env = {
    PUBLIC_ORIGIN: 'https://fixture.invalid',
    OWNER_KEY_SHA256: '0'.repeat(64),
    OAUTH_KV: {} as KVNamespace,
    OAUTH_PROVIDER: {} as any,
    ACCESS_MODE: 'vault',
    WEBDAV_ROOT: 'fixture',
    ALLOWED_NOTES: '',
    WEBDAV_USERNAME: 'fixture',
    WEBDAV_PASSWORD: 'fixture',
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: mockAi as any,
    SEARCH_DB: logged.db,
  };

  const originalFetch = globalThis.fetch;
  const mockFiles = new Map<string, { text: string; version: number }>();
  globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    assert.equal(u.origin, 'https://dav.jianguoyun.com', 'no real network allowed');
    const path = decodeURIComponent(u.pathname).replace('/dav/fixture/', '');
    if (init.method === 'MKCOL') return new Response(null, { status: 201 });
    const old = mockFiles.get(path);
    if (init.method === 'PUT') {
      mockFiles.set(path, { text: String(init.body ?? ''), version: (old?.version ?? 0) + 1 });
      return new Response(null, { status: 201 });
    }
    return old ? new Response(old.text, { headers: { etag: String(old.version) } }) : new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    const jobs1: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, env, {
      waitUntil(p: Promise<unknown>) { jobs1.push(p); },
      passThroughOnException() {},
    } as unknown as ExecutionContext);
    const settled1 = await Promise.allSettled(jobs1);
    assert.equal(settled1.filter(r => r.status === 'rejected').length, 0);
    assert.equal(maxConcurrentTasks, 1, 'distinct scheduled tasks must execute strictly sequentially without overlap');
    assert.ok(order.indexOf('fts_backfill') >= 0, `expected fts_backfill in ${JSON.stringify(order)}`);
    assert.ok(order.indexOf('semantic_vectors') > order.indexOf('fts_backfill'), `expected semantic_vectors after fts_backfill in ${JSON.stringify(order)}`);
    assert.ok(order.indexOf('sync_index') > order.indexOf('semantic_vectors'), `expected sync_index after semantic_vectors in ${JSON.stringify(order)}`);
    assert.equal(order.lastIndexOf('fts_backfill') < order.indexOf('semantic_vectors'), true, 'fts_backfill must finish before semantic_vectors starts');
    assert.equal(order.lastIndexOf('semantic_vectors') < order.indexOf('sync_index'), true, 'semantic_vectors must finish before sync_index starts');

    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM notes_fts_meta').get()!.n, 1);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM semantic_vectors').get()!.n, 1);
    assert.equal(aiCalls, 1);

    // Idle round: FTS backfill and semantic vector sync perform 0 writes and 0 AI calls
    const queryStart = logged.queries.length;
    const jobs2: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, env, {
      waitUntil(p: Promise<unknown>) { jobs2.push(p); },
      passThroughOnException() {},
    } as unknown as ExecutionContext);
    const settled2 = await Promise.allSettled(jobs2);
    assert.equal(settled2.filter(r => r.status === 'rejected').length, 0);
    assert.equal(aiCalls, 1, 'idle scheduled round must make 0 AI embedding calls');
    const idleFtsOrVectorWrites = logged.queries.slice(queryStart)
      .filter(q => q.kind === 'run' && (q.query.includes('notes_fts') || q.query.includes('semantic_vectors')));
    assert.equal(idleFtsOrVectorWrites.length, 0, 'idle scheduled round must perform 0 FTS/vector D1 writes');
  } finally {
    globalThis.fetch = originalFetch;
    sql.close();
  }

  // Part B: Real Miniflare workerd failCheckpointAt isolation still holds with v1.1.0 tasks in chain
  const files = new Map<string, string>([
    ['docs/one.md', 'First synthetic note'],
    ['docs/two.md', 'Second synthetic note'],
    ['docs/three.md', 'Third synthetic note'],
  ]);
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import worker, { createMcpServer } from './src/index.ts';
        import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
        export default {
          async fetch(request, env) {
            const path = new URL(request.url).pathname;
            if (path === '/cron') {
              const options = request.method === 'POST' ? await request.json() : {};
              let checkpoints = 0;
              if (options.failCheckpointAt) {
                const original = env.SEARCH_DB;
                env = { ...env, SEARCH_DB: { prepare(query) {
                  const statement = original.prepare(query);
                  if (!query.includes("VALUES('sync_state',?)")) return statement;
                  return { bind(...args) { const bound = statement.bind(...args); return { async run() {
                    if (++checkpoints >= options.failCheckpointAt) throw Error('Injected checkpoint outage');
                    return bound.run();
                  } }; } };
                } } };
              }
              const jobs = [];
              await worker.scheduled({}, env, { waitUntil(p) { jobs.push(p); } });
              const settled = await Promise.allSettled(jobs);
              return Response.json({ rejected: settled.filter(r => r.status === 'rejected').length, checkpoints });
            }
            const server = createMcpServer(env, ['context:read']);
            const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            await server.connect(transport);
            return transport.handleRequest(request);
          }
        };
      `,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:*', 'node:*'],
    write: false,
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: '2026-11-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    d1Databases: { SEARCH_DB: 'isolated-sched-checkpoint' },
    bindings: {
      ACCESS_MODE: 'vault',
      WEBDAV_ROOT: 'fixture',
      ALLOWED_NOTES: '',
      WEBDAV_USERNAME: 'fixture',
      WEBDAV_PASSWORD: 'fixture',
    },
    outboundService: async (request: Request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, 'https://dav.jianguoyun.com');
      assert.ok(url.pathname.startsWith('/dav/fixture/'));
      const path = decodeURIComponent(url.pathname.slice('/dav/fixture/'.length));
      if (request.method === 'PROPFIND') {
        const children = new Set<string>();
        for (const name of files.keys()) {
          if (name.startsWith(path)) {
            const rest = name.slice(path.length);
            const slash = rest.indexOf('/');
            children.add(slash < 0 ? name : path + rest.slice(0, slash + 1));
          }
        }
        const xml = [...children].sort().map(name => {
          const text = files.get(name);
          const dir = name.endsWith('/');
          return `<response><href>/dav/fixture/${encodeURI(name)}</href><propstat><status>HTTP/1.1 200 OK</status><prop><resourcetype>${dir ? '<collection/>' : ''}</resourcetype><getetag>1</getetag><getcontentlength>${text ? Buffer.byteLength(text) : 0}</getcontentlength><getlastmodified>Tue, 01 Jan 2030 00:00:00 GMT</getlastmodified></prop></propstat></response>`;
        }).join('');
        return new Response(`<multistatus xmlns="DAV:">${xml}</multistatus>`, { status: 207 });
      }
      const body = files.get(path);
      return body ? new Response(body, { headers: { etag: '1', 'last-modified': 'Tue, 01 Jan 2030 00:00:00 GMT' } }) : new Response(null, { status: 404 });
    },
  }));
  try {
    const db = await mf.getD1Database('SEARCH_DB');
    await db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8').split('\n').filter(l => !l.trimStart().startsWith('--')).join(' '));
    await db.prepare("INSERT OR IGNORE INTO index_meta VALUES('root','fixture')").run();

    const invokeCron = async (body: Record<string, unknown> = {}) => {
      const res = await mf.dispatchFetch('https://fixture.invalid/cron', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(res.status, 200, await res.clone().text());
      return res.json() as Promise<{ rejected: number; checkpoints: number }>;
    };
    const interrupted = await invokeCron({ failCheckpointAt: 2 });
    assert.equal(interrupted.rejected, 1, 'only syncIndex should reject on failCheckpointAt');
    const recovered = await invokeCron();
    assert.equal(recovered.rejected, 0);

    const mcpRes = await mf.dispatchFetch('https://fixture.invalid/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_bridge_diagnostics', arguments: {} } }),
    });
    assert.equal(mcpRes.status, 200);
    const rpc = await mcpRes.json() as any;
    assert.ok(!rpc.result.isError, JSON.stringify(rpc));
    const diag = JSON.parse(rpc.result.content[0].text);
    assert.equal(diag.version, '1.1.0');
    assert.equal(diag.tables.user_notes, 3);
    assert.equal(diag.indexes.notes_fts.ready, true);
    assert.deepEqual(diag.warnings, []);
  } finally {
    await mf.dispose();
  }
});

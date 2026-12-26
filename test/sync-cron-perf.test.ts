import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fixture } from './activity-fixture.js';
import { syncFixture, directory } from './sync-fixture.js';
import { appendActivity, getActivityContext, refreshActivityViews, syncActivities } from '../src/activity.js';
import { captureMemory, syncMemories, refreshMemoryTopic, MEMORY_SCOPE } from '../src/memory.js';
import { syncIndex, type SyncEnv } from '../src/sync.js';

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
const { default: worker } = await import('../src/index.js');

function activityEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: 'perf_act_001',
    project: 'project-alpha',
    project_name: 'Project Alpha',
    task_id: 'task-one',
    task_name: 'Task One',
    agent: 'FixtureAgent',
    session_ref: 'fixture-session',
    occurred_at: new Date(Date.now() - 60_000).toISOString(),
    kind: 'progress',
    evidence: 'observed_action',
    status: 'in_progress',
    summary: 'Synthetic progress entry',
    sources: ['fixture:source'],
    ...overrides,
  };
}

function memoryItem(overrides: Record<string, unknown> = {}) {
  return {
    memory_id: 'perf_mem_001',
    topic: 'topic-alpha',
    type: 'exploration',
    summary: 'Synthetic preference summary',
    context: 'Synthetic test context',
    agent: 'FixtureAgent',
    session_ref: 'fixture-session',
    source_refs: ['fixture:source'],
    evidence: 'user_statement',
    stance: 'considering',
    occurred_at: '2026-01-01T00:00:00Z',
    valid_from: '2026-01-01T00:00:00Z',
    authorization_ref: 'fixture:authorized',
    ...overrides,
  };
}

function wrapDbWithLog(sql: DatabaseSync, options: {
  onQuery?: (query: string, kind: 'run' | 'first' | 'all', args: unknown[]) => void | Promise<void>;
} = {}) {
  const queries: { query: string; kind: 'run' | 'first' | 'all'; args: unknown[] }[] = [];
  const db = {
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

test('incremental refreshActivityViews only updates changed project, handles day rollover and partial error recovery', async () => {
  const f = fixture();
  const requests: { method: string; path: string }[] = [];
  const failPaths = new Set<string>();
  const spyFetcher = (async (url: any, init: RequestInit = {}) => {
    const path = decodeURIComponent(new URL(url).pathname).replace('/dav/fixture/', '');
    const method = init.method || 'GET';
    requests.push({ method, path });
    if (failPaths.has(path)) return new Response(null, { status: 503 });
    return f.fetcher(url, init);
  }) as typeof fetch;

  await appendActivity(f.env, activityEvent({ event_id: 'perf_act_a1', project: 'project-alpha', project_name: 'Alpha' }), spyFetcher);
  await appendActivity(f.env, activityEvent({ event_id: 'perf_act_b1', project: 'project-beta', project_name: 'Beta' }), spyFetcher);
  assert.ok(f.files.has('Agent共享/项目/project-alpha.md'));
  assert.ok(f.files.has('Agent共享/项目/project-beta.md'));

  // Writing a second event to project-beta must update 最近动态.md and 项目/project-beta.md,
  // and must NOT touch (GET or PUT) untouched 项目/project-alpha.md.
  requests.length = 0;
  await appendActivity(f.env, activityEvent({
    event_id: 'perf_act_b2',
    project: 'project-beta',
    project_name: 'Beta',
    summary: 'Second beta update',
    occurred_at: new Date(Date.now() - 30_000).toISOString(),
  }), spyFetcher);
  assert.ok(requests.some(r => r.method === 'PUT' && r.path === 'Agent共享/最近动态.md'));
  assert.ok(requests.some(r => r.method === 'PUT' && r.path === 'Agent共享/项目/project-beta.md'));
  assert.equal(requests.filter(r => r.path === 'Agent共享/项目/project-alpha.md').length, 0, 'untouched project view must not be read or written');

  // Idle syncActivities must perform zero WebDAV requests and zero D1 writes.
  const logged = wrapDbWithLog(f.sql);
  requests.length = 0;
  await syncActivities({ ...f.env, SEARCH_DB: logged.db }, spyFetcher);
  assert.equal(requests.length, 0, 'idle syncActivities must not hit WebDAV');
  assert.equal(logged.queries.filter(q => q.kind === 'run').length, 0, 'idle syncActivities must perform zero D1 writes');

  // Day rollover: simulate saved revisions from a prior Beijing date.
  const oldGlobal = String(f.sql.prepare("SELECT value FROM index_meta WHERE key='activity_projection_revision:fixture'").get()!.value);
  const oldPerProj = JSON.parse(String(f.sql.prepare("SELECT value FROM index_meta WHERE key='activity_project_revisions:fixture'").get()!.value)) as Record<string, string>;
  f.sql.prepare("UPDATE index_meta SET value=? WHERE key='activity_projection_revision:fixture'").run(oldGlobal.replace(/\d{4}-\d{2}-\d{2}$/, '2020-01-01'));
  const stalePerProj = Object.fromEntries(Object.entries(oldPerProj).map(([k, v]) => [k, v.replace(/\d{4}-\d{2}-\d{2}$/, '2020-01-01')]));
  f.sql.prepare("UPDATE index_meta SET value=? WHERE key='activity_project_revisions:fixture'").run(JSON.stringify(stalePerProj));

  requests.length = 0;
  assert.equal(await refreshActivityViews(f.env, spyFetcher), true);
  assert.ok(requests.some(r => r.path === 'Agent共享/最近动态.md'));
  assert.ok(requests.some(r => r.path === 'Agent共享/项目/project-alpha.md'), 'day rollover refreshes project-alpha');
  assert.ok(requests.some(r => r.path === 'Agent共享/项目/project-beta.md'), 'day rollover refreshes project-beta');

  // Partial failure recovery: two projects change; the first succeeds and the second fails.
  // Insert directly (already vault_synced=1) to control exact refresh order deterministically.
  const now1 = new Date(Date.now() + 1000).toISOString();
  const now2 = new Date(Date.now() + 2000).toISOString();
  const evGamma = activityEvent({ event_id: 'perf_act_g1', project: 'project-gamma', project_name: 'Gamma', summary: 'Gamma work' });
  const evAlpha2 = activityEvent({ event_id: 'perf_act_a2', project: 'project-alpha', project_name: 'Alpha', summary: 'Alpha follow-up' });
  f.sql.prepare('INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at,vault_synced) VALUES(?,?,?,?,?,?,?,?,1)')
    .run('fixture', evAlpha2.event_id, JSON.stringify(evAlpha2), 'fp-a2', 'project-alpha', 'task-one', evAlpha2.occurred_at, now2);
  f.sql.prepare('INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at,vault_synced) VALUES(?,?,?,?,?,?,?,?,1)')
    .run('fixture', evGamma.event_id, JSON.stringify(evGamma), 'fp-g1', 'project-gamma', 'task-one', evGamma.occurred_at, now1);

  // project-alpha has newer recorded_at (now2 > now1), so project-alpha refreshes first and succeeds,
  // then project-gamma fails with 503.
  const globalBeforeFail = f.sql.prepare("SELECT value FROM index_meta WHERE key='activity_projection_revision:fixture'").get()!.value;
  failPaths.add('Agent共享/项目/project-gamma.md');
  requests.length = 0;
  await assert.rejects(refreshActivityViews(f.env, spyFetcher), /Activity view unavailable/);
  assert.equal(
    f.sql.prepare("SELECT value FROM index_meta WHERE key='activity_projection_revision:fixture'").get()!.value,
    globalBeforeFail,
    'global revision must not advance on partial failure',
  );
  const partialMap = JSON.parse(String(f.sql.prepare("SELECT value FROM index_meta WHERE key='activity_project_revisions:fixture'").get()!.value)) as Record<string, string>;
  assert.notEqual(partialMap['project-alpha'], oldPerProj['project-alpha'], 'succeeded project revision must be persisted on partial failure');
  assert.equal(partialMap['project-gamma'], undefined, 'failed project must not be marked refreshed');

  // Retry after WebDAV recovers: project-alpha and project-beta are skipped, ONLY project-gamma is refreshed.
  failPaths.clear();
  requests.length = 0;
  assert.equal(await refreshActivityViews(f.env, spyFetcher), true);
  assert.equal(requests.filter(r => r.path === 'Agent共享/项目/project-alpha.md').length, 0, 'previously succeeded project must be skipped on retry');
  assert.equal(requests.filter(r => r.path === 'Agent共享/项目/project-beta.md').length, 0, 'untouched project must remain skipped on retry');
  assert.ok(requests.some(r => r.method === 'PUT' && r.path === 'Agent共享/项目/project-gamma.md'), 'failed project must recover on retry');
  assert.notEqual(
    f.sql.prepare("SELECT value FROM index_meta WHERE key='activity_projection_revision:fixture'").get()!.value,
    globalBeforeFail,
    'global revision advances once all changed views succeed',
  );
  f.sql.close();
});

test('getActivityContext uses supersedes/task_evidence indexes and retries transient busy errors', async () => {
  const f = fixture();
  await appendActivity(f.env, activityEvent({ event_id: 'perf_idx_001', project: 'project-alpha' }), f.fetcher);
  await appendActivity(f.env, activityEvent({
    event_id: 'perf_idx_002',
    project: 'project-alpha',
    kind: 'correction',
    supersedes: 'perf_idx_001',
    summary: 'Corrected entry',
    occurred_at: new Date(Date.now() - 30_000).toISOString(),
  }), f.fetcher);

  // Verify EXPLAIN QUERY PLAN hits the new partial/expression indexes.
  const planRows = f.sql.prepare(`EXPLAIN QUERY PLAN
    SELECT a.* FROM shared_activity a WHERE a.vault=? AND a.occurred_at>=? AND a.occurred_at<? AND (?='' OR a.project=?)
    AND (a.occurred_at<? OR (a.occurred_at=? AND a.event_id<?))
    AND NOT EXISTS (SELECT 1 FROM shared_activity c WHERE c.vault=a.vault AND json_extract(c.payload,'$.supersedes') IS NOT NULL AND CAST(json_extract(c.payload,'$.supersedes') AS TEXT)=a.event_id)
    ORDER BY a.occurred_at DESC,a.event_id DESC LIMIT ?`).all('fixture', '2020-01-01', '9999', '', '', '9999', '9999', '~', 31) as { detail: string }[];
  assert.ok(planRows.some(r => r.detail.includes('shared_activity_supersedes')), JSON.stringify(planRows));

  const taskPlan = f.sql.prepare(`EXPLAIN QUERY PLAN
    WITH current AS (SELECT a.*,ROW_NUMBER() OVER(PARTITION BY a.task_id ORDER BY a.occurred_at DESC,a.recorded_at DESC,a.event_id DESC) AS rn
      FROM shared_activity a WHERE a.vault=? AND a.project=? AND json_extract(a.payload,'$.evidence') IN ('user_statement','observed_action')
      AND NOT EXISTS (SELECT 1 FROM shared_activity c WHERE c.vault=a.vault AND json_extract(c.payload,'$.supersedes') IS NOT NULL AND CAST(json_extract(c.payload,'$.supersedes') AS TEXT)=a.event_id))
    SELECT * FROM current WHERE rn=1 ORDER BY occurred_at DESC LIMIT 100`).all('fixture', 'project-alpha') as { detail: string }[];
  assert.ok(taskPlan.some(r => r.detail.includes('shared_activity_task_evidence')), JSON.stringify(taskPlan));
  assert.ok(taskPlan.some(r => r.detail.includes('shared_activity_supersedes')), JSON.stringify(taskPlan));

  // Verify retryOnBusy recovers from transient SQLITE_BUSY errors on both activity and task queries.
  let rowsAttempts = 0;
  let tasksAttempts = 0;
  const flaky = wrapDbWithLog(f.sql, {
    onQuery(query, kind) {
      if (kind === 'all' && query.includes('ORDER BY a.occurred_at DESC,a.event_id DESC LIMIT ?') && ++rowsAttempts <= 2) {
        throw new Error('D1_ERROR: SQLITE_BUSY: database is locked');
      }
      if (kind === 'all' && query.includes('ROW_NUMBER()') && ++tasksAttempts <= 1) {
        throw new Error('D1_ERROR: D1 DB is overloaded');
      }
    },
  });
  const ctx = await getActivityContext({ ...f.env, SEARCH_DB: flaky.db }, { project: 'project-alpha' });
  assert.equal(rowsAttempts, 3);
  assert.equal(tasksAttempts, 2);
  assert.equal(ctx.activities.length, 1);
  assert.equal(ctx.activities[0].event_id, 'perf_idx_002');
  assert.equal(ctx.tasks.length, 1);
  assert.equal(ctx.tasks[0].event_id, 'perf_idx_002');
  f.sql.close();
});

test('syncIndex UPDATE FROM adopts metadata, writes single checkpoint per step, respects SYNC_INTERVAL_MINUTES and conditional diagnostic delete', async () => {
  // 1. UPDATE ... FROM json_each metadata adoption without re-fetching content
  const f1 = syncFixture();
  f1.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)')
    .run('keep-etag.md', 'body one', 'body one', 8, '2026-01-01T00:00:00.000Z', null, '2026-01-01T00:00:00Z', 'old-gen');
  f1.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)')
    .run('keep-mod.md', 'body two', 'body two', 8, '2026-01-01T00:00:00.000Z', 'etag-stable', '2026-01-01T00:00:00Z', 'old-gen');

  const logged1 = wrapDbWithLog(f1.sql);
  const env1: SyncEnv = { ...f1.env, SEARCH_DB: logged1.db };
  let gets1 = 0;
  await syncIndex(env1, async (_url, init) => {
    if (init?.method === 'GET') { gets1++; return new Response('unexpected'); }
    return new Response(`<multistatus xmlns="DAV:">
      <response><href>/dav/fixture/keep-etag.md</href><propstat><status>HTTP/1.1 200 OK</status><prop><resourcetype/><getcontentlength>8</getcontentlength><getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</getlastmodified><getetag>adopted-etag</getetag></prop></propstat></response>
      <response><href>/dav/fixture/keep-mod.md</href><propstat><status>HTTP/1.1 200 OK</status><prop><resourcetype/><getcontentlength>8</getcontentlength><getetag>etag-stable</getetag></prop></propstat></response>
    </multistatus>`, { status: 207 });
  });
  assert.equal(gets1, 0, 'unchanged notes must not be re-fetched');
  const row1 = f1.sql.prepare("SELECT content,etag,modified,seen_generation FROM notes WHERE path='keep-etag.md'").get() as any;
  const row2 = f1.sql.prepare("SELECT content,etag,modified,seen_generation FROM notes WHERE path='keep-mod.md'").get() as any;
  const gen1 = f1.state().generation;
  assert.equal(row1.content, 'body one');
  assert.equal(row1.etag, 'adopted-etag');
  assert.equal(row1.seen_generation, gen1);
  assert.equal(row2.etag, 'etag-stable');
  assert.equal(row2.modified, '2026-01-01T00:00:00.000Z', 'COALESCE must preserve existing modified when incoming is null');
  assert.equal(row2.seen_generation, gen1);

  // Conditional sync_diagnostic DELETE: absent on normal run => 0 DELETE queries
  assert.equal(
    logged1.queries.filter(q => q.query.includes("DELETE FROM index_meta WHERE key='sync_diagnostic'")).length,
    0,
    'must not delete sync_diagnostic when absent',
  );

  // Default SYNC_INTERVAL_MINUTES = 10 minutes
  const defaultDelay = f1.state().nextScanAfter - Date.now();
  assert.ok(defaultDelay > 9 * 60_000 && defaultDelay <= 10 * 60_000 + 5_000, `expected ~10m delay, got ${defaultDelay}ms`);

  // Idle run within nextScanAfter must execute ZERO D1 writes
  const beforeIdleCount = logged1.queries.length;
  await syncIndex(env1, async () => { throw new Error('must not fetch while idle'); });
  const idleWrites = logged1.queries.slice(beforeIdleCount).filter(q => q.kind === 'run');
  assert.equal(idleWrites.length, 0, 'idle syncIndex must perform zero D1 writes');
  f1.sql.close();

  // 2. Single checkpoint per work item (no redundant pre-work or post-loop duplicate writes)
  const f2 = syncFixture();
  f2.sql.prepare("INSERT INTO index_meta VALUES('sync_state',?)").run(JSON.stringify({
    generation: new Date().toISOString(),
    pruneSafe: true,
    scanVersion: 2,
    rootComplete: true,
    queue: [],
    pending: Array.from({ length: 12 }, (_, i) => ({ path: `note-${i}.md`, type: 'note', bytes: 5, lastModified: null })),
    complete: false,
    skipped: [],
    retries: {},
    deferred: [],
  }));
  const logged2 = wrapDbWithLog(f2.sql);
  await syncIndex({ ...f2.env, SEARCH_DB: logged2.db }, async () => new Response('hello'));
  const cpWrites = logged2.queries.filter(q => q.kind === 'run' && q.query.includes("VALUES('sync_state',?)"));
  assert.equal(cpWrites.length, 10, '10-request budget batch should write sync_state exactly 10 times (1 per step, no pre-work or post-loop duplicate)');
  f2.sql.close();

  // 3. SYNC_INTERVAL_MINUTES override + clamping (2..60) + invalid fallback to 10
  for (const [val, expectedMin] of [['25', 25], ['1', 2], ['0', 2], ['120', 60], ['invalid', 10], ['', 10]] as const) {
    const fi = syncFixture();
    const before = Date.now();
    await syncIndex({ ...fi.env, SYNC_INTERVAL_MINUTES: val }, async () => directory());
    const deltaMin = (fi.state().nextScanAfter - before) / 60_000;
    assert.ok(deltaMin >= expectedMin - 0.1 && deltaMin <= expectedMin + 0.2, `SYNC_INTERVAL_MINUTES=${JSON.stringify(val)} expected ${expectedMin}m, got ${deltaMin}m`);
    fi.sql.close();
  }

  // 4. Conditional sync_diagnostic delete runs once when clearing root_mismatch, then zero times after
  const f4 = syncFixture();
  const logged4 = wrapDbWithLog(f4.sql);
  await syncIndex({ ...f4.env, WEBDAV_ROOT: 'other', SEARCH_DB: logged4.db }, async () => { throw new Error('must not fetch'); });
  assert.equal(f4.sql.prepare("SELECT value FROM index_meta WHERE key='sync_diagnostic'").get()!.value, 'root_mismatch');
  const beforeRecover = logged4.queries.length;
  await syncIndex({ ...f4.env, SEARCH_DB: logged4.db }, async () => directory());
  const recoverDeletes = logged4.queries.slice(beforeRecover).filter(q => q.query.includes("DELETE FROM index_meta WHERE key='sync_diagnostic'"));
  assert.equal(recoverDeletes.length, 1, 'must delete sync_diagnostic once when clearing mismatch');
  assert.equal(f4.sql.prepare("SELECT value FROM index_meta WHERE key='sync_diagnostic'").get(), undefined);
  f4.sql.close();
});

test('syncMemories skips redundant memory_views and empty cursor writes while preserving manual conflict detection', async () => {
  const f = fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();

  // Empty personal_memory: syncMemories must not write memory_view_cursor
  const emptyLog = wrapDbWithLog(f.sql);
  await syncMemories({ ...f.env, SEARCH_DB: emptyLog.db }, f.fetcher);
  assert.equal(emptyLog.queries.filter(q => q.kind === 'run').length, 0, 'empty syncMemories must perform zero D1 writes');
  assert.equal(f.sql.prepare("SELECT value FROM index_meta WHERE key='memory_view_cursor:fixture'").get(), undefined);

  // Capture a memory -> initial view is created and synced
  await captureMemory(f.env, memoryItem(), [MEMORY_SCOPE], f.fetcher);

  // First syncMemories sets cursor to '0' (for 1 topic) and skips memory_views write because unchanged
  const log1 = wrapDbWithLog(f.sql);
  await syncMemories({ ...f.env, SEARCH_DB: log1.db }, f.fetcher);
  assert.equal(
    log1.queries.filter(q => q.kind === 'run' && q.query.includes('memory_views')).length,
    0,
    'unchanged topic must not write memory_views',
  );

  // Second syncMemories with same unchanged revision skips BOTH WebDAV polling AND all D1 writes
  const log2 = wrapDbWithLog(f.sql);
  let idleFetches = 0;
  await syncMemories({ ...f.env, SEARCH_DB: log2.db }, (async (...args: Parameters<typeof fetch>) => {
    idleFetches++;
    return f.fetcher(...args);
  }) as typeof fetch);
  assert.equal(log2.queries.filter(q => q.kind === 'run').length, 0, 'steady-state idle syncMemories must perform zero D1 writes');
  assert.equal(idleFetches, 0, 'steady-state idle syncMemories must perform zero WebDAV fetches');

  // If sync_error was previously set (e.g. transient webdav_retry), refreshMemoryTopic MUST still write to clear it to NULL
  f.sql.prepare("UPDATE memory_views SET sync_error='webdav_retry' WHERE vault='fixture' AND topic='topic-alpha'").run();
  const cleared = await refreshMemoryTopic(f.env, 'topic-alpha', f.fetcher);
  assert.deepEqual(cleared, { updated: true, conflict: false });
  assert.equal(f.sql.prepare("SELECT sync_error FROM memory_views WHERE topic='topic-alpha'").get()!.sync_error, null);

  // Manual WebDAV edit is detected on refresh / new memory capture and kept visible by syncMemories without overwriting
  const topicPath = 'Agent共享/个人记忆/主题/topic-alpha.md';
  f.files.set(topicPath, { text: 'Owner manual edit', version: 99 });
  const putsBefore = f.puts;
  const conflictResult = await refreshMemoryTopic(f.env, 'topic-alpha', f.fetcher);
  assert.deepEqual(conflictResult, { updated: false, conflict: true });
  await assert.rejects(syncMemories(f.env, f.fetcher), /retry or conflict/);
  assert.equal(f.puts, putsBefore, 'manual edit must not be overwritten');
  assert.equal(f.files.get(topicPath)!.text, 'Owner manual edit');
  assert.equal(f.sql.prepare("SELECT sync_error FROM memory_views WHERE topic='topic-alpha'").get()!.sync_error, 'manual_view_conflict');
  f.sql.close();
});

test('scheduled() runs sequentially with independent rejection isolation, guards backup/error cleanup, and /health reports 1.1.0', async () => {
  // 1. /health version check
  const healthRes = await worker.fetch(new Request('https://fixture.invalid/health'), {
    PUBLIC_ORIGIN: 'https://fixture.invalid',
    OWNER_KEY_SHA256: '0'.repeat(64),
    OAUTH_KV: {} as KVNamespace,
    OAUTH_PROVIDER: {} as any,
    ACCESS_MODE: 'vault',
    WEBDAV_ROOT: 'fixture',
    ALLOWED_NOTES: '',
    WEBDAV_USERNAME: 'fixture',
    WEBDAV_PASSWORD: 'fixture',
  }, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json() as { version: string; status: string };
  assert.equal(healthBody.status, 'ok');
  assert.equal(healthBody.version, '1.1.1');

  // 2. Sequential execution order & zero overlap + idle guards
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  sql.prepare("INSERT INTO index_meta VALUES('sync_state',?)").run(JSON.stringify({
    generation: new Date().toISOString(),
    queue: [],
    pending: [],
    complete: true,
    skipped: [],
    nextScanAfter: Date.now() + 600_000,
  }));

  let inFlight = 0;
  let maxConcurrent = 0;
  const stageOrder: string[] = [];
  const recordStage = (name: string) => {
    if (stageOrder.at(-1) !== name) stageOrder.push(name);
  };
  const logged = wrapDbWithLog(sql, {
    async onQuery(query) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (query.includes('document_operations')) recordStage('document_operations');
      else if (query.includes('chat_archive')) recordStage('chat_archive');
      else if (query.includes('episode_records') || query.includes('episode_last_error')) recordStage('episode');
      else if (query.includes('shared_activity') || query.includes('activity_last_error')) recordStage('activity');
      else if (query.includes('personal_memory') || query.includes('memory_views') || query.includes('memory_last_error')) recordStage('memory');
      else if (query.includes("key IN ('root','sync_state','sync_diagnostic')")) recordStage('sync_index');
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
    },
  });

  const baseEnv = {
    PUBLIC_ORIGIN: 'https://fixture.invalid',
    OWNER_KEY_SHA256: '0'.repeat(64),
    OAUTH_KV: {} as KVNamespace,
    OAUTH_PROVIDER: {} as any,
    ACCESS_MODE: 'vault',
    WEBDAV_ROOT: 'fixture',
    ALLOWED_NOTES: '',
    WEBDAV_USERNAME: 'fixture',
    WEBDAV_PASSWORD: 'fixture',
    XHS_DOCUMENT_DIR: 'docs/ops',
    SEARCH_DB: logged.db,
  };

  const jobs1: Promise<unknown>[] = [];
  await worker.scheduled({} as ScheduledController, baseEnv, { waitUntil(p: Promise<unknown>) { jobs1.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext);
  const settled1 = await Promise.allSettled(jobs1);
  assert.equal(settled1.filter(r => r.status === 'rejected').length, 0);
  assert.equal(maxConcurrent, 1, 'scheduled tasks must execute sequentially without overlapping D1 queries');
  assert.deepEqual(stageOrder, ['document_operations', 'chat_archive', 'episode', 'activity', 'memory', 'sync_index']);

  // Verify idle guards skipped UPDATE document_operations and skipped DELETE on absent error keys
  assert.equal(logged.queries.filter(q => q.query.includes('UPDATE document_operations')).length, 0);
  assert.equal(logged.queries.filter(q => q.query.includes('DELETE FROM index_meta') && q.args.includes('activity_last_error:fixture')).length, 0);
  assert.equal(logged.queries.filter(q => q.query.includes('DELETE FROM index_meta') && q.args.includes('memory_last_error:fixture')).length, 0);

  // 3. When stale backup and error keys ARE present, scheduled() prunes backup and clears error keys
  sql.prepare(`INSERT INTO document_operations(vault,op,path,kind,payload,prior_etag,backup,result_hash,verified,created_at)
    VALUES('fixture','op-old','docs/ops/posts.md','append','{}','1','old-backup','hash',1,unixepoch()-3000000)`).run();
  sql.prepare("INSERT INTO index_meta VALUES('activity_last_error:fixture','{\"message\":\"old\"}')").run();
  sql.prepare("INSERT INTO index_meta VALUES('memory_last_error:fixture','background_retry')").run();
  const jobs2: Promise<unknown>[] = [];
  await worker.scheduled({} as ScheduledController, baseEnv, { waitUntil(p: Promise<unknown>) { jobs2.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext);
  const settled2 = await Promise.allSettled(jobs2);
  assert.equal(settled2.filter(r => r.status === 'rejected').length, 0);
  assert.equal(sql.prepare("SELECT backup FROM document_operations WHERE op='op-old'").get()!.backup, null);
  assert.equal(sql.prepare("SELECT value FROM index_meta WHERE key='activity_last_error:fixture'").get(), undefined);
  assert.equal(sql.prepare("SELECT value FROM index_meta WHERE key='memory_last_error:fixture'").get(), undefined);

  // 4. Independent rejection isolation: failing the first task rejects ONLY that waitUntil job
  //    while all remaining tasks still execute and fulfill.
  const ranAfterFailure: string[] = [];
  const failing = wrapDbWithLog(sql, {
    onQuery(query) {
      if (query.includes('document_operations')) throw new Error('Injected document_operations failure');
      if (query.includes('chat_archive')) ranAfterFailure.push('chat_archive');
      else if (query.includes('episode_records')) ranAfterFailure.push('episode');
      else if (query.includes('shared_activity')) ranAfterFailure.push('activity');
      else if (query.includes('personal_memory')) ranAfterFailure.push('memory');
      else if (query.includes("key IN ('root','sync_state','sync_diagnostic')")) ranAfterFailure.push('sync_index');
    },
  });
  const jobs3: Promise<unknown>[] = [];
  await worker.scheduled({} as ScheduledController, { ...baseEnv, SEARCH_DB: failing.db }, { waitUntil(p: Promise<unknown>) { jobs3.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext);
  const settled3 = await Promise.allSettled(jobs3);
  assert.equal(settled3.length, 8);
  assert.equal(settled3[0].status, 'rejected', 'failing task must reject its own waitUntil promise');
  assert.equal(settled3.slice(1).every(r => r.status === 'fulfilled'), true, 'subsequent tasks must remain isolated and fulfill');
  assert.equal(settled3.filter(r => r.status === 'rejected').length, 1);
  for (const expected of ['chat_archive', 'episode', 'activity', 'memory', 'sync_index']) {
    assert.ok(ranAfterFailure.includes(expected), `expected ${expected} to still run after earlier failure`);
  }
  sql.close();
});

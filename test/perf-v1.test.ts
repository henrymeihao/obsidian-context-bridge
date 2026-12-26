import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './activity-fixture.js';
import { recallMemory, type RecallExecution } from '../src/recall.js';
import { retrieveContext } from '../src/retrieval.js';
import { captureMemory, MEMORY_SCOPE } from '../src/memory.js';
import { appendActivity } from '../src/activity.js';
import { captureEpisode, EPISODE_SCOPE, recallEpisodes } from '../src/chat-archive.js';
import { indexStatus, searchContent, searchIndexedFilenames } from '../src/search.js';
import { ReadFailure, readToolResult, retryOnBusy } from '../src/read-diagnostics.js';
import { semanticSupplement } from '../src/semantic-lite.js';

function setup() {
  const f = fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  return f;
}

const noNetwork = (async () => { throw new Error('Unexpected network'); }) as typeof fetch;

test('EXPLAIN QUERY PLAN uses v1 partial/expression indexes and materialized candidate CTEs', async t => {
  const f = setup();
  t.after(() => f.sql.close());

  await captureMemory(f.env, {
    memory_id: 'mem_plan_old_01', topic: 'plan-topic', type: 'decision',
    summary: 'Initial kiln cooling schedule decision', context: 'Original synthetic context',
    agent: 'fixture', session_ref: 'fixture', source_refs: ['fixture:1'],
    evidence: 'user_statement', stance: 'confirmed',
    occurred_at: '2026-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00Z',
    authorization_ref: 'fixture',
  }, [MEMORY_SCOPE], f.fetcher);
  await captureMemory(f.env, {
    memory_id: 'mem_plan_new_02', topic: 'plan-topic', type: 'decision',
    summary: 'Revised kiln cooling schedule decision', context: 'Updated synthetic context',
    agent: 'fixture', session_ref: 'fixture', source_refs: ['fixture:2'],
    evidence: 'user_statement', stance: 'confirmed',
    occurred_at: '2026-02-01T00:00:00Z', valid_from: '2026-02-01T00:00:00Z',
    supersedes: 'mem_plan_old_01', authorization_ref: 'fixture',
  }, [MEMORY_SCOPE], f.fetcher);

  const actBase = {
    project: 'kiln-lab', project_name: 'Kiln Lab', task_id: 'cooling-curve', task_name: 'Cooling Curve',
    agent: 'fixture', session_ref: 'fixture', sources: ['fixture:a'],
    evidence: 'observed_action' as const, status: 'in_progress' as const,
  };
  await appendActivity(f.env, {
    ...actBase, event_id: 'act_plan_old_01', occurred_at: '2026-01-01T00:00:00Z',
    kind: 'progress', summary: 'Kiln Lab initial cooling test',
  }, f.fetcher);
  await appendActivity(f.env, {
    ...actBase, event_id: 'act_plan_corr_02', occurred_at: '2026-01-05T00:00:00Z',
    kind: 'correction', status: 'completed', supersedes: 'act_plan_old_01',
    summary: 'Kiln Lab corrected cooling test',
  }, f.fetcher);

  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
    'studio/KilnSchedule.md', 'Kiln cooling schedule notes', 'kiln cooling schedule notes',
    27, '2026-01-10T00:00:00Z', null, '2026-01-10T00:00:00Z', 'fixture',
  );

  const capturedSql: string[] = [];
  const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  const trackingEnv = {
    ...f.env,
    SEARCH_DB: {
      ...f.env.SEARCH_DB,
      prepare(sql: string) {
        capturedSql.push(sql);
        return origPrepare(sql);
      },
    } as unknown as D1Database,
  };

  await recallMemory(trackingEnv, { query: 'Kiln cooling schedule', mode: 'current' });
  const explain = (sql: string) =>
    (f.sql.prepare('EXPLAIN QUERY PLAN ' + sql).all() as Array<{ detail: string }>).map(r => r.detail).join('\n');

  const memorySql = capturedSql.find(s => s.includes('memory_candidates'));
  assert.ok(memorySql, 'memory_sql should use materialized memory_candidates CTE');
  const memoryPlan = explain(memorySql);
  assert.match(memoryPlan, /MATERIALIZE memory_candidates/);
  assert.match(memoryPlan, /USING INDEX memory_revision_parent/);

  const headsSql = capturedSql.find(s => s.includes('GROUP BY m.topic,m.type'));
  assert.ok(headsSql, 'heads_sql should run when memory candidates exist');
  assert.match(explain(headsSql), /USING INDEX memory_revision_parent/);

  const activitySql = capturedSql.find(s => s.includes('activity_candidates'));
  assert.ok(activitySql, 'activity_sql should use materialized activity_candidates CTE');
  const activityPlan = explain(activitySql);
  assert.match(activityPlan, /MATERIALIZE activity_candidates/);
  assert.match(activityPlan, /USING INDEX shared_activity_supersedes/);
  assert.match(activityPlan, /USING INDEX shared_activity_task_evidence/);

  const notesSql = capturedSql.find(s => s.includes('WITH candidates AS MATERIALIZED'));
  assert.ok(notesSql, 'notes_sql should preserve WITH candidates AS MATERIALIZED');
  assert.ok(!notesSql.includes('strftime('), 'notes_sql should skip strftime when no time range is set');
  assert.match(notesSql, /prepared_note AS MATERIALIZED/);

  // With explicit time filter, notes_sql must include strftime predicate.
  capturedSql.length = 0;
  await recallMemory(trackingEnv, { query: 'Kiln cooling schedule', from: '2026-01-01T00:00:00Z' });
  const timedNotesSql = capturedSql.find(s => s.includes('WITH candidates AS MATERIALIZED'));
  assert.ok(timedNotesSql?.includes('strftime('), 'notes_sql should include strftime when from/to is provided');

  // Retrieval timeline query should run filename_sql (materialized, no strftime without from/to)
  // and corrections lookup using shared_activity_supersedes.
  capturedSql.length = 0;
  const timeline = await retrieveContext(trackingEnv, { query: '为什么 Kiln Lab 调整了 cooling test？', limit: 10 }, noNetwork);
  assert.ok('corrections' in timeline && timeline.corrections.some(c => c.original === 'act_plan_old_01' && c.event_id === 'act_plan_corr_02'));

  const filenameSql = capturedSql.find(s => s.includes('filename_candidates'));
  assert.ok(filenameSql, 'filename_sql should use materialized filename_candidates CTE');
  assert.ok(!filenameSql.includes('strftime('), 'filename_sql should skip strftime when !from && !to');
  assert.match(explain(filenameSql), /MATERIALIZE filename_candidates/);

  const correctionsSql = capturedSql.find(s => s.includes("AS original") && s.includes('shared_activity'));
  assert.ok(correctionsSql, 'corrections query should execute for timeline activity hits');
  assert.match(explain(correctionsSql), /USING INDEX shared_activity_supersedes/);

  // Pending sync index plan proof.
  const pendingPlan = explain('SELECT 1 FROM shared_activity WHERE vault=? AND vault_synced=0 LIMIT 1');
  assert.match(pendingPlan, /USING COVERING INDEX shared_activity_pending/);
  const pendingQueuePlan = explain('SELECT * FROM shared_activity WHERE vault=? AND vault_synced=0 ORDER BY recorded_at, event_id LIMIT 5');
  assert.match(pendingQueuePlan, /USING INDEX shared_activity_pending/);

  // Semantic-lite eligibility SQL plan proof.
  capturedSql.length = 0;
  const baseline = await recallMemory(trackingEnv, { query: 'Kiln cooling schedule', mode: 'timeline' }, { retainCandidates: true });
  await semanticSupplement({
    env: {
      ...trackingEnv,
      SEMANTIC_LITE: 'enabled',
      SEMANTIC_POLICY: 'filtered-v1',
      AI: { async run() { return { response: [{ id: 0, score: 0.9 }] }; } },
    },
    baseline,
    matches: baseline.matches.slice(0, 1),
    projects: ['kiln-lab'],
    budget: 1024,
  });
  const eligibleSql = capturedSql.find(s => s.includes("SELECT 'memory' AS kind"));
  assert.ok(eligibleSql, 'semantic-lite eligible() SQL should be executed');
  const eligiblePlan = explain(eligibleSql);
  assert.match(eligiblePlan, /USING INDEX memory_revision_parent/);
  assert.match(eligiblePlan, /USING INDEX shared_activity_supersedes/);
});

test('materialized CTEs fold memory, activity and note path text once per row', async t => {
  const f = setup();
  t.after(() => f.sql.close());

  const terms = 'amber quartz cobalt copper silver violet indigo scarlet';
  await captureMemory(f.env, {
    memory_id: 'mem_fold_single_1', topic: 'fold-cost', type: 'exploration',
    summary: 'Fictional material summary', context: 'neutral '.repeat(440) + terms,
    agent: 'fixture', session_ref: 'fixture', source_refs: ['fixture:1'],
    evidence: 'user_statement', stance: 'confirmed',
    occurred_at: '2026-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00Z',
    authorization_ref: 'fixture',
  }, [MEMORY_SCOPE], f.fetcher);
  await appendActivity(f.env, {
    event_id: 'act_fold_single_1', project: 'fold-proj', project_name: 'Fold Proj',
    task_id: 'task-fold', task_name: 'Fold Task', agent: 'fixture', session_ref: 'fixture',
    occurred_at: '2026-01-01T00:00:00Z', kind: 'progress', evidence: 'observed_action',
    status: 'in_progress', summary: 'Activity ' + terms, details: 'detail '.repeat(440) + terms,
    sources: ['fixture:1'],
  }, f.fetcher);
  const notePath = 'Studio/FoldPathSample.md';
  const noteText = 'neutral line\n'.repeat(10) + terms;
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
    notePath, noteText, noteText.toLowerCase(), noteText.length, null, null, '2026-01-01', 'fixture',
  );

  let memoryBodyFolds = 0, activityBodyFolds = 0, notePathFolds = 0;
  f.sql.function('lower', { deterministic: true }, value => {
    if (value === null) return null;
    const text = String(value);
    if (text.length > 1000 && text.includes('Fictional material summary')) memoryBodyFolds++;
    if (text.length > 1000 && text.includes('Activity amber')) activityBodyFolds++;
    if (text === notePath) notePathFolds++;
    return text.replace(/[A-Z]/g, c => c.toLowerCase());
  });

  const result = await recallMemory(f.env, { query: terms });
  assert.ok(result.matches.some(m => m.id === 'mem_fold_single_1'));
  assert.ok(result.matches.some(m => m.id === 'act_fold_single_1'));
  assert.ok(result.matches.some(m => m.id === notePath));
  assert.equal(memoryBodyFolds, 1, `expected memory body folded once, got ${memoryBodyFolds}`);
  assert.equal(activityBodyFolds, 1, `expected activity body folded once, got ${activityBodyFolds}`);
  // Once in notes_sql (prepared_note) + once in excerpt_sql (folded_quote) = 2 total across 8+ tokens.
  assert.ok(notePathFolds <= 2, `expected note path folded <=2 times across 8+ tokens, got ${notePathFolds}`);
});

test('500-row synthetic shared_activity dataset matches reference semantics across current, timeline and as_of', async t => {
  const f = setup();
  t.after(() => f.sql.close());

  const insert = f.sql.prepare(
    'INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at,vault_synced) VALUES(?,?,?,?,?,?,?,?,?)',
  );

  interface SynthEvent {
    event_id: string;
    project: string;
    task_id: string;
    occurred_at: string;
    evidence: 'user_statement' | 'observed_action' | 'assistant_proposal' | 'inference';
    kind: string;
    status: string;
    summary: string;
    details: string;
    supersedes?: string;
    vault_synced: number;
  }

  const events: SynthEvent[] = [];
  const startMs = Date.parse('2026-01-01T00:00:00.000Z');
  let seq = 0;

  // 10 projects x 10 tasks x 5 events = 500 synthetic rows.
  for (let p = 0; p < 10; p++) {
    const project = `synth-proj-${String(p).padStart(2, '0')}`;
    for (let k = 0; k < 10; k++) {
      const taskId = `task-${String(k).padStart(2, '0')}`;
      const isNeedle = p === 3 && k < 4; // 4 tasks carry the needle keyword "basaltmatrix"
      const e0Id = `ev_p${p}_t${k}_0`;
      const e1Id = `ev_p${p}_t${k}_1`;
      const e2Id = `ev_p${p}_t${k}_2`;
      const e3Id = `ev_p${p}_t${k}_3`;
      const e4Id = `ev_p${p}_t${k}_4`;

      const rowDefs: Array<Omit<SynthEvent, 'project' | 'task_id'>> = [
        {
          event_id: e0Id,
          occurred_at: new Date(startMs + (seq++) * 3600_000).toISOString(),
          evidence: 'user_statement', kind: 'decision', status: 'planned',
          summary: isNeedle ? `basaltmatrix step0 task ${k} initial plan` : `routine step0 p${p} t${k}`,
          details: 'synthetic details 0', vault_synced: 1,
        },
        {
          event_id: e1Id,
          occurred_at: new Date(startMs + (seq++) * 3600_000).toISOString(),
          evidence: 'observed_action', kind: 'progress', status: 'in_progress',
          summary: isNeedle ? `basaltmatrix step1 task ${k} active progress` : `routine step1 p${p} t${k}`,
          details: 'synthetic details 1', vault_synced: k % 5 === 0 ? 0 : 1,
        },
        {
          event_id: e2Id,
          occurred_at: new Date(startMs + (seq++) * 3600_000).toISOString(),
          evidence: 'assistant_proposal', kind: 'discussion', status: 'discussed',
          summary: isNeedle ? `basaltmatrix step2 task ${k} proposal note` : `routine step2 p${p} t${k}`,
          details: 'synthetic proposal details', vault_synced: 1,
        },
        {
          // Corrects e1Id for even tasks; otherwise a later observed_action head.
          event_id: e3Id,
          occurred_at: new Date(startMs + (seq++) * 3600_000).toISOString(),
          evidence: 'observed_action',
          kind: k % 2 === 0 ? 'correction' : 'result',
          status: 'completed',
          ...(k % 2 === 0 ? { supersedes: e1Id } : {}),
          summary: isNeedle ? `basaltmatrix step3 task ${k} ${k % 2 === 0 ? 'corrected' : 'completed'}` : `routine step3 p${p} t${k}`,
          details: 'synthetic details 3', vault_synced: 1,
        },
        {
          // A trailing proposal after e3Id: must remain visible in current mode AND must NOT hide e3Id.
          event_id: e4Id,
          occurred_at: new Date(startMs + (seq++) * 3600_000).toISOString(),
          evidence: 'assistant_proposal', kind: 'observation', status: 'planned',
          summary: isNeedle ? `basaltmatrix step4 task ${k} followup proposal` : `routine step4 p${p} t${k}`,
          details: 'synthetic followup details', vault_synced: 1,
        },
      ];

      for (const def of rowDefs) {
        const full: SynthEvent = { ...def, project, task_id: taskId };
        events.push(full);
        const payload = JSON.stringify({
          event_id: full.event_id,
          project: full.project,
          project_name: `Synth Project ${p}`,
          aliases: [],
          task_id: full.task_id,
          task_name: `Task ${k}`,
          agent: 'fixture',
          session_ref: 'fixture-session',
          occurred_at: full.occurred_at,
          kind: full.kind,
          evidence: full.evidence,
          status: full.status,
          summary: full.summary,
          details: full.details,
          artifacts: [],
          sources: ['fixture:synthetic'],
          ...(full.supersedes ? { supersedes: full.supersedes } : {}),
        });
        insert.run('fixture', full.event_id, payload, `fp_${full.event_id}`, full.project, full.task_id, full.occurred_at, full.occurred_at, full.vault_synced);
      }
    }
  }

  assert.equal((f.sql.prepare('SELECT COUNT(*) AS n FROM shared_activity').get() as { n: number }).n, 500);

  // Ground-truth JS reference evaluator for current mode at a given as_of timestamp.
  const referenceCurrentIds = (atIso: string) => {
    const visible = events.filter(e => e.occurred_at <= atIso);
    const superseded = new Set(visible.map(e => e.supersedes).filter((s): s is string => !!s));
    return visible
      .filter(e => e.summary.includes('basaltmatrix'))
      .filter(e => !superseded.has(e.event_id))
      .filter(e => !visible.some(n =>
        n.project === e.project &&
        n.task_id === e.task_id &&
        (n.evidence === 'user_statement' || n.evidence === 'observed_action') &&
        (n.occurred_at > e.occurred_at || (n.occurred_at === e.occurred_at && n.event_id > e.event_id)),
      ))
      .map(e => e.event_id)
      .sort();
  };

  // 1. Current mode at present time.
  const nowIso = '2026-12-01T00:00:00.000Z';
  const t0 = performance.now();
  const currentRes = await recallMemory(f.env, { query: 'basaltmatrix', mode: 'current', as_of: nowIso, limit: 50 });
  const elapsedMs = performance.now() - t0;
  const actualCurrentIds = currentRes.matches.filter(m => m.kind === 'activity').map(m => m.id).sort();
  assert.deepEqual(actualCurrentIds, referenceCurrentIds(nowIso));
  assert.equal(actualCurrentIds.length, 8); // 4 tasks x (e3Id head + e4Id trailing proposal)
  assert.ok(elapsedMs < 500, `500-row current recall should be fast, took ${elapsedMs.toFixed(1)}ms`);

  // 2. Historical as_of between task 0's e2Id and e3Id (before task 0's correction ev_p3_t0_3).
  const task0e2 = events.find(e => e.event_id === 'ev_p3_t0_2')!;
  const asOfRes = await recallMemory(f.env, { query: 'basaltmatrix', mode: 'current', as_of: task0e2.occurred_at, limit: 50 });
  const actualAsOfIds = asOfRes.matches.filter(m => m.kind === 'activity').map(m => m.id).sort();
  assert.deepEqual(actualAsOfIds, referenceCurrentIds(task0e2.occurred_at));
  assert.ok(actualAsOfIds.includes('ev_p3_t0_1'), 'uncorrected event must remain visible before its correction timestamp');
  assert.ok(actualAsOfIds.includes('ev_p3_t0_2'), 'proposal after e1Id must remain visible');
  assert.ok(!actualAsOfIds.includes('ev_p3_t0_3'), 'future correction must not appear before as_of');

  // 3. Timeline mode returns all 20 matching events across the 4 needle tasks.
  const timelineRes = await recallMemory(f.env, { query: 'basaltmatrix', mode: 'timeline', as_of: nowIso, limit: 50 });
  const actualTimelineIds = timelineRes.matches.filter(m => m.kind === 'activity').map(m => m.id).sort();
  const expectedTimelineIds = events.filter(e => e.summary.includes('basaltmatrix')).map(e => e.event_id).sort();
  assert.deepEqual(actualTimelineIds, expectedTimelineIds);

  // 4. Retrieval timeline returns correction links for superseded events via shared_activity_supersedes.
  const retrieved = await retrieveContext(f.env, { query: '为什么 basaltmatrix 发生了变更？', limit: 30 }, noNetwork);
  assert.equal(retrieved.mode, 'timeline');
  assert.ok('corrections' in retrieved && retrieved.corrections.some(c => c.original === 'ev_p3_t0_1' && c.event_id === 'ev_p3_t0_3'));
  assert.ok('corrections' in retrieved && retrieved.corrections.some(c => c.original === 'ev_p3_t2_1' && c.event_id === 'ev_p3_t2_3'));
});

test('recallMemory, recallEpisodes and search tools recover from 2 transient busy/overloaded errors and fail safely on persistent lock', async t => {
  const f = setup();
  t.after(() => f.sql.close());

  await captureMemory(f.env, {
    memory_id: 'mem_retry_test_1', topic: 'retry-topic', type: 'preference',
    summary: 'Prefer quartzfilter recovery testing', context: 'Synthetic retry fixture',
    agent: 'fixture', session_ref: 'fixture', source_refs: ['fixture:r1'],
    evidence: 'user_statement', stance: 'confirmed',
    occurred_at: '2026-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00Z',
    authorization_ref: 'fixture',
  }, [MEMORY_SCOPE], f.fetcher);
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
    'notes/quartzfilter.md', 'quartzfilter note body', 'quartzfilter note body',
    22, '2026-01-01T00:00:00Z', null, '2026-01-01T00:00:00Z', 'fixture',
  );
  await captureEpisode(f.env, {
    capture_id: 'cap_retry_ep_1',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_retry_ep_1',
      source: { platform: 'chatgpt', agent: 'fixture', conversation_id: 'conv_retry_1', message_id: 'msg_retry_1', message_range: 'message 1' },
      occurred_at: '2026-01-02T00:00:00Z',
      evidence_type: 'user_statement',
      content: 'Testing quartzfilter episode recovery.',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_retry_test_1',
      title: 'Quartzfilter Episode Recovery',
      period: { start: '2026-01-02', end: '2026-01-02' },
      status: 'ongoing',
      context: 'Synthetic episode for retry verification.',
      events: ['Tested retry'],
      thoughts: ['Retries handle transient busy'],
      emotions: ['calm'],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_retry_ep_1'],
      tags: ['retry'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  // Helper wrapping SEARCH_DB to inject transient busy errors for matching SQL predicates.
  const withFaults = (matchSql: (sql: string) => boolean, failCount: number, message: string) => {
    let calls = 0;
    const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
    const db = {
      ...f.env.SEARCH_DB,
      prepare(sql: string) {
        const stmt = origPrepare(sql);
        if (!matchSql(sql)) return stmt;
        const wrap = (q: D1PreparedStatement): D1PreparedStatement => ({
          bind(...p: unknown[]) { return wrap(q.bind(...p)); },
          run() { return q.run(); },
          raw(opts?: unknown) { return (q as unknown as { raw(o?: unknown): Promise<unknown> }).raw(opts); },
          async first<T = unknown>(col?: string) {
            calls++;
            if (calls <= failCount) throw new Error(message);
            return col === undefined ? q.first<T>() : q.first<T>(col);
          },
          async all<T = unknown>() {
            calls++;
            if (calls <= failCount) throw new Error(message);
            return q.all<T>();
          },
        } as unknown as D1PreparedStatement);
        return wrap(stmt);
      },
    } as unknown as D1Database;
    return { env: { ...f.env, SEARCH_DB: db }, get calls() { return calls; } };
  };

  // 1. retryOnBusy unit behavior: retries busy up to delaysMs.length and rethrows original error.
  let directAttempts = 0;
  const recovered = await retryOnBusy(async () => {
    directAttempts++;
    if (directAttempts <= 2) throw new Error('D1_ERROR: D1 DB is overloaded');
    return 'recovered';
  }, [5, 10, 20]);
  assert.equal(recovered, 'recovered');
  assert.equal(directAttempts, 3);

  let exhaustedAttempts = 0;
  await assert.rejects(
    retryOnBusy(async () => {
      exhaustedAttempts++;
      throw new Error('D1_ERROR: SQLITE_BUSY');
    }, [5, 10]),
    /SQLITE_BUSY/,
  );
  assert.equal(exhaustedAttempts, 3); // 1 initial + 2 retries

  // 2. recallMemory recovers from 2 transient D1 overloaded failures on memory_sql.
  const memFault = withFaults(sql => sql.includes('memory_candidates'), 2, 'D1_ERROR: D1 DB is overloaded');
  const memOk = await recallMemory(memFault.env, { query: 'quartzfilter' });
  assert.equal(memFault.calls, 3);
  assert.ok(memOk.matches.some(m => m.id === 'mem_retry_test_1'));

  // 3. recallMemory recovers from 2 transient SQLITE_BUSY failures on notes_sql with noteReads cache.
  const noteFault = withFaults(sql => sql.includes('WITH candidates AS MATERIALIZED'), 2, 'D1_ERROR: SQLITE_BUSY');
  const sharedExec: RecallExecution = { noteReads: new Map() };
  const noteOk = await recallMemory(noteFault.env, { query: 'quartzfilter' }, sharedExec);
  assert.equal(noteFault.calls, 3);
  assert.equal(sharedExec.noteReads?.size, 1);
  assert.ok(noteOk.matches.some(m => m.id === 'notes/quartzfilter.md'));

  // 4. Exhausted busy retries on notes_sql evict failed entry from execution.noteReads and report safe busy failure.
  const permNoteFault = withFaults(sql => sql.includes('WITH candidates AS MATERIALIZED'), 99, 'D1_ERROR: D1 DB is overloaded');
  const evictedExec: RecallExecution = { noteReads: new Map() };
  await assert.rejects(
    () => recallMemory(permNoteFault.env, { query: 'quartzfilter' }, evictedExec),
    error => error instanceof ReadFailure && error.stage === 'notes_sql',
  );
  assert.equal(permNoteFault.calls, 4); // 1 initial + 3 default retries
  assert.equal(evictedExec.noteReads?.size, 0, 'failed noteReads promise must be evicted after retries exhaust');

  const safeFail = await readToolResult(
    () => recallMemory(permNoteFault.env, { query: 'quartzfilter' }),
    () => {},
  );
  assert.equal(safeFail.isError, true);
  assert.equal(safeFail._meta?.read_error.category, 'database');
  assert.equal(safeFail._meta?.read_error.stage, 'notes_sql');
  assert.equal(safeFail._meta?.read_error.reason, 'busy');
  assert.ok(!JSON.stringify(safeFail).includes('quartzfilter'));

  // 5. recallEpisodes recovers from 2 transient overloaded failures and rethrows original error on persistent lock.
  const epFault = withFaults(sql => sql.includes('FROM episode_records'), 2, 'D1_ERROR: D1 DB is overloaded');
  const epOk = await recallEpisodes(epFault.env, { query: 'quartzfilter', limit: 5 });
  assert.equal(epFault.calls, 3);
  assert.equal(epOk.matches.length, 1);
  assert.equal(epOk.matches[0].episode_id, 'ep_retry_test_1');

  const epPerm = withFaults(sql => sql.includes('FROM episode_records'), 99, 'D1_ERROR: database is locked');
  await assert.rejects(
    () => recallEpisodes(epPerm.env, { query: 'quartzfilter', limit: 5 }),
    error => !(error instanceof ReadFailure) && error instanceof Error && /database is locked/.test(error.message),
  );
  assert.equal(epPerm.calls, 4);

  // 6. search.ts helpers (indexStatus, searchIndexedFilenames, searchContent) recover from 2 transient busy errors.
  const statusFault = withFaults(sql => sql.includes('FROM index_meta'), 2, 'D1_ERROR: SQLITE_BUSY');
  const status = await indexStatus(statusFault.env);
  assert.equal(status.root, 'fixture');
  assert.equal(statusFault.calls, 3);

  const fnFault = withFaults(sql => sql.includes('FROM notes'), 2, 'D1_ERROR: D1 DB is overloaded');
  const fnRes = await searchIndexedFilenames(fnFault.env, { query: 'quartzfilter' });
  assert.equal(fnRes.matches[0]?.path, 'notes/quartzfilter.md');
  assert.equal(fnFault.calls, 3);

  const contentFault = withFaults(sql => sql.includes('FROM notes'), 2, 'D1_ERROR: SQLITE_BUSY');
  const contentRes = await searchContent(contentFault.env, { query: 'quartzfilter' });
  assert.equal(contentRes.matches[0]?.path, 'notes/quartzfilter.md');
  assert.equal(contentFault.calls, 3);
});

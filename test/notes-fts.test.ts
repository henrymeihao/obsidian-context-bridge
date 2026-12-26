import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fixture } from './activity-fixture.js';
import {
  NOTES_FTS_NORMALIZER,
  NOTES_FTS_OVERFLOW_ATOM,
  noteAtoms,
  buildFtsMatch,
  buildLiteralFtsMatch,
  upsertNoteFts,
  deleteNoteFts,
  backfillNotesFtsBatch,
} from '../src/notes-fts.js';
import { recallMemory, type RecallOptions } from '../src/recall.js';
import { candidateTerms, queryTerms } from '../src/recall-query.js';
import { indexStatus, searchContent, type SearchEnv, type SearchOptions } from '../src/search.js';

function seedNote(
  sql: DatabaseSync,
  path: string,
  content: string,
  opts: { modified?: string | null; indexedAt?: string } = {},
) {
  sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
    path,
    content,
    content.toLowerCase(),
    Buffer.byteLength(content),
    opts.modified ?? null,
    'etag-fixture',
    opts.indexedAt ?? '2026-01-15T00:00:00Z',
    'fixture-gen',
  );
}

function createCorpusFixture(options: { includeMirrors?: boolean } = {}) {
  const f = fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const baseMs = Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < 235; i++) {
    const mod = new Date(baseMs + i * 3600_000).toISOString();
    const content = `日常工作和学习笔记 ${i}，记录普通项目进展与随笔内容 alpha${i}。`;
    seedNote(f.sql, `diary/entry-${String(i).padStart(3, '0')}.md`, content, {
      modified: mod,
      indexedAt: '2026-01-15T00:00:00Z',
    });
  }
  const specials: Array<{ path: string; content: string; modified?: string | null; indexedAt?: string }> = [
    {
      path: 'travel/202504琥珀岛.md',
      content: '2025年4月琥珀岛旅行计划与摄影笔记，沿海岸线慢游。',
      modified: '2025-04-12T08:00:00Z',
    },
    {
      path: 'learning/陶艺入门.md',
      content: '陶艺入门学习笔记：拉坯手感与素烧温度记录。',
      modified: '2025-08-10T08:00:00Z',
    },
    {
      path: 'work/AI时代工程师的价值.md',
      content: 'AI时代工程师的核心价值在于系统抽象、验证边界与人工审查。',
      modified: '2026-02-01T08:00:00Z',
    },
    {
      path: 'knowledge/phase3.md',
      content: 'Phase 3 MCP connectivity test checklist.\nAlpha target line.\nalpha lowercase line.',
      modified: '2026-02-05T08:00:00Z',
    },
    {
      path: 'knowledge/fullwidth.md',
      content: '全角记录：ＱＵＡＲＴＺＮＥＥＤＬＥ 与 ＡＩ 工具对比。',
      modified: '2026-02-06T08:00:00Z',
    },
    {
      path: 'knowledge/ceramics.md',
      content: 'unrelated body without keyword',
      modified: '2026-02-07T08:00:00Z',
    },
    {
      path: 'knowledge/crlf-late.md',
      content: 'neutral line\r\n'.repeat(1000) + 'quartzneedle late evidence line\r\nAlpha second hit\r\n',
      modified: '2026-02-08T08:00:00Z',
    },
    {
      path: 'knowledge/cr-late.md',
      content: 'neutral line\r'.repeat(500) + 'quartzneedle cr evidence\r',
      modified: '2026-02-09T08:00:00Z',
    },
    {
      path: 'knowledge/titleonly.md',
      content: '\r\n \r\nfirst source line without title word',
      modified: '2026-02-10T08:00:00Z',
    },
    {
      path: 'knowledge/multi-a.md',
      content: '琥珀岛旅行第一段\n无关行\n琥珀岛旅行第二段\n琥珀岛旅行第三段',
      modified: '2026-02-11T08:00:00Z',
    },
    {
      path: 'knowledge/multi-b.md',
      content: '琥珀岛旅行第四段\n琥珀岛旅行第五段',
      modified: '2026-02-12T08:00:00Z',
    },
    {
      path: 'Agent共享/我的笔记.md',
      content: '用户自己写在 Agent共享 根目录下的笔记：obsidianbridge 自定义备注。',
      modified: '2026-02-13T08:00:00Z',
    },
    {
      path: 'work/2026-march.md',
      content: '三月里程碑总结：quartzneedle 性能压测完成。',
      modified: '2026-03-15T08:00:00Z',
    },
    {
      path: 'work/2026-april.md',
      content: '四月复盘：quartzneedle 线上验证通过。',
      modified: '2026-04-15T08:00:00Z',
    },
    {
      path: 'work/wording-synonym.md',
      content: '求职方向复盘与职业发展规划。',
      modified: '2026-04-16T08:00:00Z',
    },
  ];
  for (const note of specials) {
    seedNote(f.sql, note.path, note.content, { modified: note.modified, indexedAt: note.indexedAt });
  }
  if (options.includeMirrors) {
    const mirrors = [
      'Agent共享/最近动态.md',
      'Agent共享/活动记录/2026/ev1.md',
      'Agent共享/个人记忆/事件/mem1.md',
      'Agent共享/个人记忆/主题/topic.md',
      'Agent共享/项目/demo.md',
      'Agent共享/Chat Archive/2026/01/conv-1.md',
      'Agent共享/Episodes/2026/01/ep-1.md',
      'Agent共享/Evidence/2026/01/ev-1.md',
    ];
    for (const path of mirrors) {
      seedNote(f.sql, path, '镜像副本包含 琥珀岛旅行 quartzneedle obsidianbridge AI时代工程师。');
    }
  }
  return f;
}

function trackSql(env: SearchEnv) {
  const queries: string[] = [];
  const origPrepare = env.SEARCH_DB!.prepare.bind(env.SEARCH_DB);
  const wrappedDb = {
    ...env.SEARCH_DB,
    prepare(sql: string) {
      queries.push(sql);
      return origPrepare(sql);
    },
  } as unknown as D1Database;
  return { env: { ...env, SEARCH_DB: wrappedDb }, queries };
}

test('noteAtoms, buildFtsMatch and buildLiteralFtsMatch handle CJK, ASCII, mixed, fullwidth and fallbacks', () => {
  const atoms = new Set(
    noteAtoms('travel/2025琥珀岛.md', '第三阶段 AI时代 QuartzNeedle ＱＵＡＲＴＺ').split(' '),
  );
  // Hanzi bigrams & single chars
  assert.ok(atoms.has(`h${'琥'.codePointAt(0)!.toString(16)}z${'珀'.codePointAt(0)!.toString(16)}`));
  assert.ok(atoms.has(`h${'珀'.codePointAt(0)!.toString(16)}z${'岛'.codePointAt(0)!.toString(16)}`));
  assert.ok(atoms.has(`h${'时'.codePointAt(0)!.toString(16)}z${'代'.codePointAt(0)!.toString(16)}`));
  assert.ok(atoms.has(`c${'岛'.codePointAt(0)!.toString(16)}`));
  // ASCII words & trigrams (including normalized "第三阶段" -> "phase 3" and fullwidth "ＱＵＡＲＴＺ" -> "quartz")
  assert.ok(atoms.has('wtravel'));
  assert.ok(atoms.has('wquartzneedle'));
  assert.ok(atoms.has('aqua'));
  assert.ok(atoms.has('adle'));
  assert.ok(atoms.has('wphase'));
  assert.ok(atoms.has('wquartz'));
  assert.ok(atoms.has(`c${'Ｑ'.codePointAt(0)!.toString(16)}`));
  assert.ok(atoms.has(`c${'ｑ'.codePointAt(0)!.toString(16)}`));

  // Normal note must NOT emit zoverflow sentinel
  assert.ok(!atoms.has(NOTES_FTS_OVERFLOW_ATOM));

  // Very long ASCII token stays bounded without exploding atom size and emits leading zoverflow
  const hugeBlob = Array.from({ length: 10000 }, (_, i) => ((i * 7) % 36).toString(36)).join('');
  const hugeAtoms = noteAtoms('blob.md', hugeBlob);
  assert.ok(hugeAtoms.startsWith(`${NOTES_FTS_OVERFLOW_ATOM} `));
  assert.ok(Buffer.byteLength(hugeAtoms) <= 900_000);
  assert.ok(hugeAtoms.split(' ').length < 400);

  // buildFtsMatch: Hanzi bigram, single Hanzi, boundary word, ASCII substring, and real candidateTerms
  const hMatch = buildFtsMatch([{ term: '旅行计划', boundary: false, weight: 8 }]);
  assert.equal(
    hMatch,
    `("h${'旅'.codePointAt(0)!.toString(16)}z${'行'.codePointAt(0)!.toString(16)}") OR "${NOTES_FTS_OVERFLOW_ATOM}"`,
  );

  const singleHan = buildFtsMatch([{ term: '岛', boundary: false, weight: 2 }]);
  assert.equal(singleHan, `("c${'岛'.codePointAt(0)!.toString(16)}") OR "${NOTES_FTS_OVERFLOW_ATOM}"`);

  const wordMatch = buildFtsMatch([{ term: 'ai', boundary: true, weight: 8 }]);
  assert.equal(wordMatch, `("wai") OR "${NOTES_FTS_OVERFLOW_ATOM}"`);

  const subMatch = buildFtsMatch([{ term: 'phase 3', boundary: false, weight: 2 }]);
  assert.equal(subMatch, `("apha") OR "${NOTES_FTS_OVERFLOW_ATOM}"`);

  for (const query of [
    '找一下我2025年琥珀岛旅行的记录',
    'quartzneedle',
    'AI时代工程师还有什么价值？',
    'Phase 3 MCP connectivity test',
  ]) {
    const tokens = candidateTerms(queryTerms(query));
    const expr = buildFtsMatch(tokens);
    assert.ok(expr && expr.endsWith(` OR "${NOTES_FTS_OVERFLOW_ATOM}"`), `expected FTS match for ${query}`);
  }

  // Sound fallback to null for unrepresentable tokens
  assert.equal(buildFtsMatch([]), null);
  assert.equal(buildFtsMatch([{ term: '', boundary: false, weight: 1 }]), null);
  assert.equal(buildFtsMatch([{ term: 'ab', boundary: false, weight: 8 }]), null);
  assert.equal(buildFtsMatch([{ term: 'a', boundary: false, weight: 8 }]), null);
  assert.equal(buildFtsMatch([{ term: '--', boundary: false, weight: 8 }]), null);
  assert.equal(buildFtsMatch([{ term: 'a.b', boundary: false, weight: 8 }]), null);
  assert.equal(
    buildFtsMatch(Array.from({ length: 129 }, (_, i) => ({ term: `word${i}`, boundary: true, weight: 1 }))),
    null,
  );

  // buildLiteralFtsMatch: tight AND of bigrams / trigrams wrapped with OR zoverflow, safe fallbacks
  const litZh = buildLiteralFtsMatch('旅行计划');
  assert.equal(
    litZh,
    `(${[
      `"h${'旅'.codePointAt(0)!.toString(16)}z${'行'.codePointAt(0)!.toString(16)}"`,
      `"h${'行'.codePointAt(0)!.toString(16)}z${'计'.codePointAt(0)!.toString(16)}"`,
      `"h${'计'.codePointAt(0)!.toString(16)}z${'划'.codePointAt(0)!.toString(16)}"`,
    ].join(' AND ')}) OR "${NOTES_FTS_OVERFLOW_ATOM}"`,
  );
  const litEn = buildLiteralFtsMatch('QuartzNeedle');
  assert.ok(litEn);
  assert.ok(litEn.includes('"aqua"'));
  assert.ok(litEn.includes('"adle"'));
  assert.ok(litEn.endsWith(`) OR "${NOTES_FTS_OVERFLOW_ATOM}"`));
  assert.ok(litEn.slice(1, litEn.lastIndexOf(')')).split(' AND ').length <= 8);

  // Metacharacters remain safe alphanumeric atoms or fall back to null
  assert.equal(buildLiteralFtsMatch("' OR 1=1 --"), null);
  assert.equal(buildLiteralFtsMatch('a.b'), null);
  assert.equal(buildLiteralFtsMatch('ab'), null);
  assert.equal(buildLiteralFtsMatch('词'), null);
  assert.equal(buildLiteralFtsMatch(''), null);
  const quotedMeta = buildLiteralFtsMatch('"foo" AND (bar)');
  assert.equal(quotedMeta, `("afoo" AND "aand" AND "abar") OR "${NOTES_FTS_OVERFLOW_ATOM}"`);
});

test('backfillNotesFtsBatch skips mirrors, prunes orphans/mirrors, reindexes stale rows and does 0 writes when idle', async t => {
  const f = createCorpusFixture({ includeMirrors: true });
  t.after(() => f.sql.close());

  // Seed an orphan FTS row and a mirror FTS row to verify pruning.
  await upsertNoteFts(f.env.SEARCH_DB, 'deleted/orphan.md', 'orphan text', '2026-01-01T00:00:00Z');
  await upsertNoteFts(f.env.SEARCH_DB, 'Agent共享/Chat Archive/2026/01/conv-1.md', 'mirror text', '2026-01-01T00:00:00Z');
  // Seed a row with an outdated normalizer (and pre-0010 NULL fts_rowid).
  f.sql.prepare("INSERT INTO notes_fts(path,atoms) VALUES('travel/202504琥珀岛.md','old')").run();
  f.sql.prepare("INSERT INTO notes_fts_meta(path,indexed_at,normalizer) VALUES('travel/202504琥珀岛.md','2026-01-15T00:00:00Z','v0-old')").run();

  const statusBefore = await indexStatus(f.env);
  assert.equal(statusBefore.ftsReady, false);
  assert.equal(statusBefore.searchableNotes, 250);
  assert.equal(statusBefore.notes, 258); // 250 user notes + 8 mirrors
  assert.equal(statusBefore.ftsIndexedNotes, 0);

  let totalIndexed = 0;
  let totalPruned = 0;
  for (let round = 0; round < 15; round++) {
    const res = await backfillNotesFtsBatch(f.env, 25);
    totalIndexed += res.indexed;
    totalPruned += res.pruned;
    if (res.indexed === 0 && res.pruned === 0) break;
  }
  assert.equal(totalIndexed, 250);
  assert.equal(totalPruned, 2);

  const statusAfter = await indexStatus(f.env);
  assert.equal(statusAfter.ftsReady, true);
  assert.equal(statusAfter.searchableNotes, 250);
  assert.equal(statusAfter.ftsIndexedNotes, 250);
  assert.equal(
    (f.sql.prepare("SELECT COUNT(*) AS n FROM notes_fts_meta WHERE path='Agent共享/我的笔记.md'").get() as { n: number }).n,
    1,
    'user note under Agent共享/ must be indexed',
  );
  assert.equal(
    (f.sql.prepare("SELECT COUNT(*) AS n FROM notes_fts_meta WHERE path LIKE 'Agent共享/Chat Archive/%'").get() as { n: number }).n,
    0,
    'mirror notes must be excluded and pruned from FTS',
  );

  // Verify strictly 0 writes on subsequent idle backfill call.
  let writes = 0;
  const orig = f.env.SEARCH_DB;
  const countedDb = {
    async batch(stmts: D1PreparedStatement[]) {
      writes++;
      return orig.batch(stmts);
    },
    prepare(sql: string) {
      const stmt = orig.prepare(sql);
      const wrap = (q: D1PreparedStatement): D1PreparedStatement => ({
        bind(...p: unknown[]) { return wrap(q.bind(...p)); },
        first: (c?: string) => (c === undefined ? q.first() : q.first(c)),
        all: () => q.all(),
        raw: (o?: unknown) => (q as unknown as { raw(opt?: unknown): Promise<unknown> }).raw(o),
        async run() {
          writes++;
          return q.run();
        },
      } as unknown as D1PreparedStatement);
      return wrap(stmt);
    },
  } as unknown as D1Database;

  const idle = await backfillNotesFtsBatch({ ...f.env, SEARCH_DB: countedDb }, 25);
  assert.deepEqual(idle, { indexed: 0, pruned: 0 });
  assert.equal(writes, 0, 'idle backfill must perform 0 D1 writes');
});

test('pre-0009 DB without FTS tables degrades gracefully across upsert, delete, backfill, status, search and recall', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  sql.exec(schema.split('-- Additive v1.1.0 migration:')[0]);
  sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  seedNote(sql, 'notes/pre0009.md', '琥珀岛旅行 quartzneedle pre-migration note');

  // Deliberately omit db.batch to also verify sequential run fallback.
  const db = {
    prepare(query: string) {
      let args: any[] = [];
      const self = {
        bind(...values: any[]) { args = values; return self; },
        async run() { return sql.prepare(query).run(...args); },
        async first(col?: string) {
          const row = sql.prepare(query).get(...args) as Record<string, unknown> | undefined;
          return col ? row?.[col] ?? null : row ?? null;
        },
        async all() { return { results: sql.prepare(query).all(...args), success: true }; },
      };
      return self;
    },
  } as unknown as D1Database;
  const env: SearchEnv = {
    SEARCH_DB: db,
    ACCESS_MODE: 'vault',
    WEBDAV_ROOT: 'fixture',
    ALLOWED_NOTES: '',
    WEBDAV_USERNAME: 'fixture',
    WEBDAV_PASSWORD: 'fixture',
  };

  await upsertNoteFts(db, 'notes/pre0009.md', 'text', '2026-01-15T00:00:00Z');
  await deleteNoteFts(db, 'notes/pre0009.md');
  assert.deepEqual(await backfillNotesFtsBatch(env, 10), { indexed: 0, pruned: 0 });
  const status = await indexStatus(env);
  assert.equal(status.notes, 1);
  assert.equal(status.searchableNotes, 1);
  assert.equal(status.ftsIndexedNotes, 0);
  assert.equal(status.ftsReady, false);

  const searchRes = await searchContent(env, { query: 'quartzneedle' });
  assert.deepEqual(searchRes.matches.map(m => m.path), ['notes/pre0009.md']);
  const recallRes = await recallMemory(env, { query: '琥珀岛旅行' });
  assert.deepEqual(recallRes.matches.map(m => m.id), ['notes/pre0009.md']);
});

test('recallMemory produces 100% identical results WITH FTS5 vs WITHOUT FTS5 on 250-note corpus and falls back on direct SQL mutation', async t => {
  const withoutFts = createCorpusFixture({ includeMirrors: true });
  const withFts = createCorpusFixture({ includeMirrors: true });
  t.after(() => {
    withoutFts.sql.close();
    withFts.sql.close();
  });

  while ((await backfillNotesFtsBatch(withFts.env, 100)).indexed > 0) {}
  assert.equal((await indexStatus(withFts.env)).ftsReady, true);
  assert.equal((await indexStatus(withoutFts.env)).ftsReady, false);

  const cases: Array<{ name: string; options: RecallOptions; expectFts: boolean; expectId?: string }> = [
    { name: 'Chinese natural question', options: { query: '找一下我2025年琥珀岛旅行的记录', limit: 10 }, expectFts: true, expectId: 'travel/202504琥珀岛.md' },
    { name: 'Chinese learning note', options: { query: '找一下我的陶艺入门学习笔记', limit: 10 }, expectFts: true, expectId: 'learning/陶艺入门.md' },
    { name: 'Mixed CJK+ASCII', options: { query: 'AI时代工程师还有什么价值，我以前写过什么？', limit: 10 }, expectFts: true, expectId: 'work/AI时代工程师的价值.md' },
    { name: 'English word + CRLF/CR/fullwidth', options: { query: 'quartzneedle', limit: 10 }, expectFts: true, expectId: 'knowledge/crlf-late.md' },
    { name: 'Phase expansion Chinese -> English', options: { query: '第三阶段客户端联通性测试记忆', limit: 10 }, expectFts: true, expectId: 'knowledge/phase3.md' },
    { name: 'Focus filter', options: { query: '旅行记录', focus: ['琥珀岛'], limit: 10 }, expectFts: true, expectId: 'travel/202504琥珀岛.md' },
    { name: 'Topics filter on path', options: { query: 'ceramics', topics: ['ceramics'], limit: 10 }, expectFts: true, expectId: 'knowledge/ceramics.md' },
    { name: 'Time range filter', options: { query: 'quartzneedle', from: '2026-03-01T00:00:00Z', to: '2026-03-31T23:59:59Z', limit: 10 }, expectFts: true, expectId: 'work/2026-march.md' },
    { name: 'Wordings expansion', options: { query: '职业发展', wordings: ['求职'], limit: 10 }, expectFts: true, expectId: 'work/wording-synonym.md' },
    { name: 'Title-only note', options: { query: 'titleonly', limit: 10 }, expectFts: true, expectId: 'knowledge/titleonly.md' },
    { name: 'User note under Agent共享 root', options: { query: 'obsidianbridge', limit: 10 }, expectFts: true, expectId: 'Agent共享/我的笔记.md' },
  ];

  const fixedNow = '2026-05-01T00:00:00.000Z';
  for (const tc of cases) {
    const tracked = trackSql(withFts.env);
    const [a, b] = await Promise.all([
      recallMemory(withoutFts.env, { ...tc.options, as_of: fixedNow }),
      recallMemory(tracked.env, { ...tc.options, as_of: fixedNow }),
    ]);

    const notesSql = tracked.queries.find(q => q.includes('WITH candidates AS MATERIALIZED'));
    assert.ok(notesSql, `${tc.name}: notes_sql must keep WITH candidates AS MATERIALIZED`);
    assert.equal(notesSql.includes('notes_fts'), tc.expectFts, `${tc.name}: FTS5 activation mismatch`);
    assert.ok(tracked.queries.length <= 9, `${tc.name}: query count ${tracked.queries.length} exceeded 9`);

    assert.deepEqual(b.matches, a.matches, `${tc.name}: matches must match full scan identically`);
    assert.equal(b.insufficient_evidence, a.insufficient_evidence, tc.name);
    assert.deepEqual(b.truncation, a.truncation, tc.name);
    assert.equal(b.candidate_truncated, a.candidate_truncated, tc.name);
    if (tc.expectId) {
      assert.ok(b.matches.some(m => m.id === tc.expectId), `${tc.name}: expected ${tc.expectId}`);
    }
    // Verify mirror notes never leak in either mode.
    assert.ok(
      b.matches.every(m => !m.id.startsWith('Agent共享/Chat Archive/') && !m.id.startsWith('Agent共享/Episodes/') && !m.id.startsWith('Agent共享/Evidence/') && m.id !== 'Agent共享/最近动态.md'),
      `${tc.name}: mirror path leaked`,
    );
  }

  // Verify CRLF excerpt provenance specifically on FTS5 path.
  const crlf = await recallMemory(withFts.env, { query: 'quartzneedle', limit: 10 });
  const crlfHit = crlf.matches.find(m => m.id === 'knowledge/crlf-late.md');
  assert.ok(crlfHit);
  assert.equal(crlfHit.source.startLine, 1001);
  assert.equal(crlfHit.summary, 'quartzneedle late evidence line');

  // Direct SQL mutation without touching notes_fts_meta must safely fall back to canonical scan!
  withFts.sql.prepare('UPDATE notes SET content=?, lower_content=?, indexed_at=? WHERE path=?').run(
    '直接修改后的新内容：emeraldbeacon 里程碑。',
    '直接修改后的新内容：emeraldbeacon 里程碑。',
    '2026-06-01T00:00:00Z',
    'diary/entry-010.md',
  );
  const mutatedStatus = await indexStatus(withFts.env);
  assert.equal(mutatedStatus.ftsReady, false);
  assert.equal(mutatedStatus.ftsIndexedNotes, 249);

  const trackedFallback = trackSql(withFts.env);
  const fallbackRes = await recallMemory(trackedFallback.env, { query: 'emeraldbeacon', limit: 5 });
  assert.deepEqual(fallbackRes.matches.map(m => m.id), ['diary/entry-010.md']);
  const fallbackNotesSql = trackedFallback.queries.find(q => q.includes('WITH candidates AS MATERIALIZED'))!;
  assert.equal(fallbackNotesSql.includes('notes_fts'), false, 'stale FTS must fall back to full scan');

  // Re-backfill restores ftsReady and FTS5 path finds the mutated note.
  assert.deepEqual(await backfillNotesFtsBatch(withFts.env, 25), { indexed: 1, pruned: 0 });
  assert.equal((await indexStatus(withFts.env)).ftsReady, true);
  const trackedRecovered = trackSql(withFts.env);
  const recoveredRes = await recallMemory(trackedRecovered.env, { query: 'emeraldbeacon', limit: 5 });
  assert.deepEqual(recoveredRes.matches.map(m => m.id), ['diary/entry-010.md']);
  assert.ok(trackedRecovered.queries.find(q => q.includes('WITH candidates AS MATERIALIZED'))!.includes('notes_fts'));
});

test('searchContent produces 100% identical results & pagination WITH FTS5 vs WITHOUT FTS5 and falls back on direct SQL mutation', async t => {
  const withoutFts = createCorpusFixture({ includeMirrors: false });
  const withFts = createCorpusFixture({ includeMirrors: false });
  t.after(() => {
    withoutFts.sql.close();
    withFts.sql.close();
  });

  while ((await backfillNotesFtsBatch(withFts.env, 100)).indexed > 0) {}

  const searchCases: Array<{ name: string; options: SearchOptions; expectFts: boolean }> = [
    { name: 'Chinese literal', options: { query: '琥珀岛旅行', limit: 20 }, expectFts: true },
    { name: 'English case-insensitive', options: { query: 'QUARTZNEEDLE', limit: 20 }, expectFts: true },
    { name: 'English case-sensitive', options: { query: 'Alpha', caseSensitive: true, limit: 20 }, expectFts: true },
    { name: 'Path and glob scoped', options: { query: 'quartzneedle', path: 'knowledge', glob: 'knowledge/*-late.md', limit: 20 }, expectFts: true },
    { name: 'Regex falls back', options: { query: 'quartzneedle|陶艺', regex: true, limit: 20 }, expectFts: false },
    { name: 'Short 1-char falls back', options: { query: '岛', limit: 20 }, expectFts: false },
  ];

  for (const tc of searchCases) {
    const tracked = trackSql(withFts.env);
    const [a, b] = await Promise.all([
      searchContent(withoutFts.env, tc.options),
      searchContent(tracked.env, tc.options),
    ]);
    const contentSql = tracked.queries.find(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes'))!;
    assert.equal(contentSql.includes('notes_fts'), tc.expectFts, `${tc.name}: FTS5 activation mismatch`);
    assert.deepEqual(b, a, `${tc.name}: searchContent response must match full scan identically`);
  }

  // Exact cursor pagination across multiple files and multiple lines per file.
  const collectPages = async (env: SearchEnv) => {
    const pages: Array<{ hits: string[]; nextCursor: string | null }> = [];
    let cursor: string | undefined;
    do {
      const page = await searchContent(env, { query: '琥珀岛旅行', limit: 2, cursor });
      pages.push({
        hits: page.matches.map(m => `${m.path}:${m.lineNumber}:${m.column}`),
        nextCursor: page.nextCursor,
      });
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return pages;
  };
  const [pagesWithout, pagesWith] = await Promise.all([
    collectPages(withoutFts.env),
    collectPages(withFts.env),
  ]);
  assert.deepEqual(pagesWith, pagesWithout);
  assert.ok(pagesWith.length >= 3, 'should paginate across multiple pages');

  // Direct SQL mutation triggers safe fallback in searchContent too.
  withFts.sql.prepare('UPDATE notes SET content=?, lower_content=?, indexed_at=? WHERE path=?').run(
    'amberbeacon direct edit line',
    'amberbeacon direct edit line',
    '2026-06-02T00:00:00Z',
    'diary/entry-005.md',
  );
  const trackedMutated = trackSql(withFts.env);
  const mutatedSearch = await searchContent(trackedMutated.env, { query: 'amberbeacon' });
  assert.deepEqual(mutatedSearch.matches.map(m => m.path), ['diary/entry-005.md']);
  const mutatedSql = trackedMutated.queries.find(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes'))!;
  assert.equal(mutatedSql.includes('notes_fts'), false);
});

test('real Miniflare workerd D1 uses notes_fts virtual table index in EXPLAIN QUERY PLAN and passes recallMemory + searchContent end-to-end', async t => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { recallMemory } from './src/recall.ts';
        import { searchContent, indexStatus } from './src/search.ts';
        import { backfillNotesFtsBatch } from './src/notes-fts.ts';
        export default {
          async fetch(request, env) {
            const body = await request.json();
            if (body.action === 'backfill') {
              let indexed = 0, pruned = 0;
              while (true) {
                const r = await backfillNotesFtsBatch(env, 100);
                indexed += r.indexed; pruned += r.pruned;
                if (r.indexed === 0 && r.pruned === 0) break;
              }
              return Response.json({ indexed, pruned, status: await indexStatus(env) });
            }
            const captured = [];
            const orig = env.SEARCH_DB;
            const wrappedEnv = {
              ...env,
              SEARCH_DB: {
                prepare(sql) {
                  const stmt = orig.prepare(sql);
                  const record = { sql, args: [] };
                  captured.push(record);
                  const wrap = (q) => ({
                    bind(...params) {
                      record.args = params;
                      return wrap(q.bind(...params));
                    },
                    first: (col) => col === undefined ? q.first() : q.first(col),
                    all: () => q.all(),
                    run: () => q.run(),
                    raw: (opts) => q.raw(opts),
                  });
                  return wrap(stmt);
                },
                batch(stmts) { return orig.batch(stmts); },
              },
            };
            if (body.action === 'recall') {
              const result = await recallMemory(wrappedEnv, body.options);
              const entry = captured.find(e => e.sql.includes('WITH candidates AS MATERIALIZED')) || null;
              const plan = entry
                ? (await orig.prepare('EXPLAIN QUERY PLAN ' + entry.sql).bind(...entry.args).all()).results.map(r => r.detail)
                : [];
              return Response.json({ result, notesSql: entry?.sql || null, plan });
            }
            if (body.action === 'search') {
              const result = await searchContent(wrappedEnv, body.options);
              const entry = captured.find(e => e.sql.includes('SELECT path,content,indexed_at,modified,etag FROM notes')) || null;
              const plan = entry
                ? (await orig.prepare('EXPLAIN QUERY PLAN ' + entry.sql).bind(...entry.args).all()).results.map(r => r.detail)
                : [];
              return Response.json({ result, searchSql: entry?.sql || null, plan });
            }
            return new Response('unknown action', { status: 400 });
          },
        };
      `,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: outputFiles[0].text,
      compatibilityDate: '2026-11-01',
      d1Databases: { SEARCH_DB: 'isolated-notes-fts' },
      bindings: { ACCESS_MODE: 'vault', WEBDAV_ROOT: 'fixture', ALLOWED_NOTES: '' },
      outboundService: () => { throw new Error('No external network allowed'); },
    }),
  );
  t.after(() => mf.dispose());

  const db = await mf.getD1Database('SEARCH_DB');
  await db.exec(
    readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
      .split('\n')
      .filter(line => !line.trimStart().startsWith('--'))
      .join(' '),
  );
  await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();

  const insert = (path: string, text: string) =>
    db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').bind(
      path,
      text,
      text.toLowerCase(),
      Buffer.byteLength(text),
      '2026-01-10T00:00:00Z',
      'etag-workerd',
      '2026-01-15T00:00:00Z',
      'fixture',
    );

  for (let i = 0; i < 200; i += 25) {
    await db.batch(
      Array.from({ length: 25 }, (_, j) =>
        insert(`diary/day-${String(i + j).padStart(3, '0')}.md`, `日常记录 ${i + j}，普通背景文本。`),
      ),
    );
  }
  await db.batch([
    insert('travel/202504琥珀岛.md', '2025年琥珀岛旅行记录与摄影笔记。'),
    insert('knowledge/late.md', 'neutral\r\n'.repeat(500) + 'quartzneedle workerd evidence\r\n'),
    insert('work/AI工程师.md', 'AI时代工程师的核心判断力与系统设计。'),
  ]);

  const invoke = async (payload: unknown) => {
    const res = await mf.dispatchFetch('https://fixture.invalid/', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json() as Promise<any>;
  };

  const backfilled = await invoke({ action: 'backfill' });
  assert.equal(backfilled.indexed, 203);
  assert.equal(backfilled.pruned, 0);
  assert.equal(backfilled.status.ftsReady, true);
  assert.equal(backfilled.status.searchableNotes, 203);
  assert.equal(backfilled.status.ftsIndexedNotes, 203);

  for (const [query, expectedPath] of [
    ['找一下我2025年琥珀岛旅行的记录', 'travel/202504琥珀岛.md'],
    ['quartzneedle', 'knowledge/late.md'],
    ['AI时代工程师还有什么判断力？', 'work/AI工程师.md'],
  ]) {
    const res = await invoke({ action: 'recall', options: { query, limit: 5 } });
    assert.ok(res.notesSql?.includes('notes_fts'), `${query}: recall should join notes_fts`);
    assert.ok(
      res.plan.some((line: string) => /notes_fts.*VIRTUAL TABLE/i.test(line)),
      `${query}: expected notes_fts virtual table in EXPLAIN QUERY PLAN, got ${JSON.stringify(res.plan)}`,
    );
    const hit = res.result.matches.find((m: any) => m.id === expectedPath);
    assert.ok(hit, `${query}: expected ${expectedPath} in ${JSON.stringify(res.result.matches)}`);
    if (query === 'quartzneedle') {
      assert.equal(hit.source.startLine, 501);
      assert.equal(hit.summary, 'quartzneedle workerd evidence');
    }
  }

  const searchRes = await invoke({ action: 'search', options: { query: '琥珀岛旅行' } });
  assert.ok(searchRes.searchSql?.includes('notes_fts'), 'searchContent should use notes_fts');
  assert.ok(
    searchRes.plan.some((line: string) => /notes_fts.*VIRTUAL TABLE/i.test(line)),
    `expected notes_fts virtual table in searchContent EXPLAIN QUERY PLAN, got ${JSON.stringify(searchRes.plan)}`,
  );
  assert.deepEqual(searchRes.result.matches.map((m: any) => m.path), ['travel/202504琥珀岛.md']);
});

test('zoverflow sentinel prevents false negatives on 1080-char ASCII tokens and 450KB CJK notes', async t => {
  const withoutFts = fixture();
  const withFts = fixture();
  t.after(() => {
    withoutFts.sql.close();
    withFts.sql.close();
  });

  for (const f of [withoutFts, withFts]) {
    f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
    for (let i = 0; i < 40; i++) {
      seedNote(f.sql, `filler/n-${String(i).padStart(2, '0')}.md`, `普通日常填充笔记 ${i}，无目标关键词。`);
    }
  }

  // Case (a): 1080-char ASCII token (>64 chars, >256 distinct trigrams) ending in 2026quartzneedle.
  // Use base-36 pairs/triples over [a-z0-9] without 'q' so 'aqua' is guaranteed absent from the first 256 trigrams.
  const alphabet = 'abcdefghijklmno0123456789';
  let prefix = '';
  for (let i = 0; prefix.length < 1064; i++) {
    prefix += alphabet[i % alphabet.length] + alphabet[Math.floor(i / alphabet.length) % alphabet.length] + alphabet[(i * 7) % alphabet.length];
  }
  const longToken = prefix.slice(0, 1064) + '2026quartzneedle';
  assert.equal(longToken.length, 1080);
  const longTokenPath = 'edge/long-ascii-token.md';
  const longTokenAtoms = noteAtoms(longTokenPath, longToken);
  assert.ok(longTokenAtoms.startsWith(`${NOTES_FTS_OVERFLOW_ATOM} `), 'long ASCII token must emit leading zoverflow');
  assert.ok(!longTokenAtoms.includes(' aqua '), 'tail trigram aqua should have been capped, proving zoverflow rescues it');

  // Case (b): ~450 KB CJK note whose distinct Hanzi bigrams exceed MAX_ATOMS_BYTES (900,000 bytes),
  // with unique tail CJK + English keywords appended after the truncation boundary.
  const cjkPool = Array.from({ length: 340 }, (_, i) => String.fromCodePoint(0x4e00 + i));
  const chunks: string[] = [];
  let charCount = 0;
  outer: for (let step = 1; step < cjkPool.length; step++) {
    for (let i = 0; i < cjkPool.length; i++) {
      chunks.push(cjkPool[i], cjkPool[(i + step) % cjkPool.length]);
      charCount += 2;
      if (charCount >= 149_500) break outer;
    }
  }
  const tailCjk = '琥珀灯塔终章';
  const tailAscii = 'cobaltbeacon';
  const hugeCjkContent = `${chunks.join('')}\n尾段关键词：${tailCjk} ${tailAscii}\n`;
  const hugeCjkBytes = Buffer.byteLength(hugeCjkContent);
  assert.ok(hugeCjkBytes > 440_000 && hugeCjkBytes < 500_000, `expected ~450KB CJK note, got ${hugeCjkBytes} bytes`);
  const hugeCjkPath = 'edge/huge-cjk-note.md';
  const hugeCjkAtoms = noteAtoms(hugeCjkPath, hugeCjkContent);
  assert.ok(hugeCjkAtoms.startsWith(`${NOTES_FTS_OVERFLOW_ATOM} `), 'truncated 450KB CJK note must emit leading zoverflow');
  assert.ok(Buffer.byteLength(hugeCjkAtoms) <= 900_000, 'atoms must stay within MAX_ATOMS_BYTES');
  const tailBigram = `h${'琥'.codePointAt(0)!.toString(16)}z${'珀'.codePointAt(0)!.toString(16)}`;
  assert.ok(!hugeCjkAtoms.includes(tailBigram), 'tail CJK bigram should be past 900KB cutoff, proving zoverflow rescues it');
  assert.ok(!hugeCjkAtoms.includes(`w${tailAscii}`), 'tail ASCII word should be past 900KB cutoff, proving zoverflow rescues it');

  for (const f of [withoutFts, withFts]) {
    seedNote(f.sql, longTokenPath, longToken);
    seedNote(f.sql, hugeCjkPath, hugeCjkContent);
  }

  while ((await backfillNotesFtsBatch(withFts.env, 100)).indexed > 0) {}
  assert.equal((await indexStatus(withFts.env)).ftsReady, true);
  // Confirm normal filler notes do NOT carry zoverflow.
  const fillerAtoms = (
    withFts.sql.prepare("SELECT atoms FROM notes_fts WHERE path='filler/n-00.md'").get() as { atoms: string }
  ).atoms;
  assert.ok(!fillerAtoms.includes(NOTES_FTS_OVERFLOW_ATOM), 'normal notes must remain free of zoverflow');

  // Verify 100% equivalence for searchContent on both cases.
  for (const [query, expectedPath] of [
    ['quartzneedle', longTokenPath],
    ['2026quartzneedle', longTokenPath],
    [tailCjk, hugeCjkPath],
    [tailAscii, hugeCjkPath],
  ] as const) {
    const tracked = trackSql(withFts.env);
    const [canon, fts] = await Promise.all([
      searchContent(withoutFts.env, { query }),
      searchContent(tracked.env, { query }),
    ]);
    const searchSql = tracked.queries.find(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes'))!;
    assert.ok(searchSql.includes('notes_fts'), `searchContent(${query}) must use notes_fts`);
    assert.deepEqual(fts, canon, `searchContent(${query}) must match full scan identically`);
    assert.deepEqual(fts.matches.map(m => m.path), [expectedPath]);
  }

  // Verify 100% equivalence for recallMemory on both cases (including non-boundary long-token substring,
  // boundary query returning 0 hits identically, and both CJK + English tail keywords in the 450KB note).
  const fixedNow = '2026-05-01T00:00:00.000Z';
  for (const [query, expectedPath] of [
    ['2026quartzneedle', longTokenPath],
    ['quartzneedle', null],
    [tailCjk, hugeCjkPath],
    [tailAscii, hugeCjkPath],
  ] as const) {
    const tracked = trackSql(withFts.env);
    const [canon, fts] = await Promise.all([
      recallMemory(withoutFts.env, { query, as_of: fixedNow, limit: 5 }),
      recallMemory(tracked.env, { query, as_of: fixedNow, limit: 5 }),
    ]);
    const notesSql = tracked.queries.find(q => q.includes('WITH candidates AS MATERIALIZED'))!;
    assert.ok(notesSql.includes('notes_fts'), `recallMemory(${query}) must use notes_fts`);
    assert.deepEqual(fts.matches, canon.matches, `recallMemory(${query}) must match full scan identically`);
    if (expectedPath) {
      assert.deepEqual(fts.matches.map(m => m.id), [expectedPath]);
    } else {
      assert.equal(fts.matches.length, 0);
    }
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './activity-fixture.js';
import { captureMemory, MEMORY_SCOPE } from '../src/memory.js';
import { captureEpisode, EPISODE_SCOPE } from '../src/chat-archive.js';
import { backfillNotesFtsBatch } from '../src/notes-fts.js';
import { recallMemory } from '../src/recall.js';
import { retrieveContext } from '../src/retrieval.js';
import { searchContent, type SearchEnv } from '../src/search.js';
import { reranker, type RankInput, type SemanticEnv } from '../src/semantic-lite.js';
import {
  cosineFloatInt8,
  cosineInt8,
  EMBEDDING_DIMS,
  EMBEDDING_MODEL,
  quantizeInt8,
  syncSemanticVectors,
  vectorRecallCandidates,
} from '../src/semantic-vectors.js';

const when = '2026-03-15T00:00:00.000Z';
const noNetwork = (async () => { throw new Error('Unexpected network request'); }) as typeof fetch;

function setupDb() {
  const f = fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  return f;
}

function deterministicVec(dims: number, seed: number): number[] {
  let state = seed >>> 0;
  const out = new Array<number>(dims);
  for (let i = 0; i < dims; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const u1 = ((state >>> 8) / 0x01000000) * 2 - 1;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const u2 = ((state >>> 8) / 0x01000000) * 2 - 1;
    out[i] = (u1 + u2) * 0.5;
  }
  return out;
}

function floatCosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

test('searchContent uses notes_fts and preserves scan parity even when legacy mirror rows exist in notes', async t => {
  const withoutFts = setupDb();
  const withFts = setupDb();
  t.after(() => {
    withoutFts.sql.close();
    withFts.sql.close();
  });

  const seed = (sql: typeof withFts.sql, path: string, text: string) => {
    sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
      path, text, text.toLowerCase(), Buffer.byteLength(text), when, 'etag', when, 'gen',
    );
  };
  for (const f of [withoutFts, withFts]) {
    seed(f.sql, 'craft/celadon.md', '青瓷釉面开片实验记录，包含 cobaltglaze 配方。');
    seed(f.sql, 'Agent共享/最近动态.md', '旧版镜像缓存包含 cobaltglaze 配方，不应渗漏。');
    seed(f.sql, 'Agent共享/Chat Archive/2026/03/conv.md', '旧版聊天镜像 cobaltglaze 配方。');
  }
  while ((await backfillNotesFtsBatch(withFts.env, 50)).indexed > 0) {}

  const queries: string[] = [];
  const origPrepare = withFts.env.SEARCH_DB.prepare.bind(withFts.env.SEARCH_DB);
  const trackedEnv: SearchEnv = {
    ...withFts.env,
    SEARCH_DB: {
      ...withFts.env.SEARCH_DB,
      prepare(sql: string) {
        queries.push(sql);
        return origPrepare(sql);
      },
    } as unknown as D1Database,
  };

  const [scanRes, ftsRes] = await Promise.all([
    searchContent(withoutFts.env, { query: 'cobaltglaze' }),
    searchContent(trackedEnv, { query: 'cobaltglaze' }),
  ]);

  assert.deepEqual(ftsRes, scanRes);
  assert.deepEqual(ftsRes.matches.map(m => m.path), ['craft/celadon.md']);
  const contentSql = queries.find(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes')) ?? '';
  assert.ok(contentSql.includes('notes_fts'), 'searchContent must keep using notes_fts when legacy mirror rows exist');
});

test('reranker receives privacy-checked structured context for Episodes and Memory cues while never leaking private fields', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  await captureEpisode(f.env, {
    capture_id: 'cap_ep_rerank_01',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_rerank_01',
      source: { platform: 'chatgpt', conversation_id: 'conv-rr-1', message_range: 'm1' },
      occurred_at: when,
      evidence_type: 'user_statement',
      content: '野外风大测试挡风板效果。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_valley_stove_test',
      title: '周末河谷行随记',
      period: { start: '2026-03-14', end: '2026-03-15' },
      status: 'resolved',
      context: '测试钛合金酒精炉配折叠挡风板五分钟沸腾',
      events: [],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_rerank_01'],
      tags: ['camping'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  await captureMemory(f.env, {
    memory_id: 'mem_cues_rerank_01',
    topic: 'travel-rhythm',
    type: 'preference',
    summary: '京都慢游每天两个景点',
    context: 'private_secret_context_must_never_leak',
    cues: ['慢节奏出行', '行程留白'],
    agent: 'test',
    session_ref: 'sess-rr',
    source_refs: ['ref:rr'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-rr',
  }, [MEMORY_SCOPE], f.fetcher);

  const vecA = deterministicVec(32, 101);
  const vecB = deterministicVec(32, 202);
  const rankCalls: RankInput[] = [];
  const env: SearchEnv & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        if (model === EMBEDDING_MODEL) {
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(t => (/酒精炉|挡风板|河谷|burner|windproof|boiling/i.test(t) ? vecA : vecB)) };
        }
        assert.equal(model, reranker);
        const rankInput = input as RankInput;
        rankCalls.push(rankInput);
        return { response: [{ id: 0, score: 0.91 }] };
      },
    },
  };

  assert.equal((await syncSemanticVectors(env, 20)).embedded, 2);

  // Episode rerank receives full structured context ([camping] title: context), while supplement.summary remains title
  const epRes = await retrieveContext(env, { query: 'outdoor portable stove burner windproof boiling', limit: 5 }, noNetwork);
  assert.equal(epRes.matches.length, 0);
  assert.equal(epRes.insufficient_evidence, false, 'supplement rescue must clear insufficient_evidence');
  assert.ok(!epRes.routing.gaps.some(g => g.includes('No attributable evidence found')));
  assert.ok('supplement' in epRes && epRes.supplement);
  assert.equal(epRes.supplement.kind, 'episode');
  assert.equal(epRes.supplement.summary, '周末河谷行随记');
  assert.equal(rankCalls.length, 1);
  assert.ok(rankCalls[0].contexts[0].text.includes('钛合金酒精炉配折叠挡风板'), 'reranker must see episode context');

  // Memory rerank receives cues, NEVER private memory.context
  const memRes = await retrieveContext(env, { query: 'how relaxed should our sightseeing schedule be', limit: 5 }, noNetwork);
  assert.ok('supplement' in memRes && memRes.supplement);
  assert.equal(memRes.supplement.summary, '京都慢游每天两个景点');
  assert.equal(rankCalls.length, 2);
  assert.ok(rankCalls[1].contexts[0].text.includes('慢节奏出行'));
  assert.ok(!JSON.stringify(rankCalls).includes('private_secret_context_must_never_leak'));
});

test('filtered-v1 allows 181-400 char summaries, checks plainText before clipping, trims >8192B pools, and allows 3-char Han queries', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  const baseMem = {
    type: 'preference' as const,
    agent: 'test',
    session_ref: 'sess-cap',
    source_refs: ['ref:cap'],
    evidence: 'user_statement' as const,
    stance: 'confirmed' as const,
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-cap',
  };

  // 1. 210-char clean summary (previously dropped at >180 chars)
  const longClean = '异步队列租户分区熔断退避架构原则：' + '在高并发场景下优先保障核心租户吞吐稳定并隔离慢消费积压。'.repeat(7);
  assert.ok(longClean.length > 180 && longClean.length <= 400);
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_long_clean_01',
    topic: 'queue-arch',
    summary: longClean,
  }, [MEMORY_SCOPE], f.fetcher);

  // 2. 3-char Han target ("写字笔")
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_pen_3char_01',
    topic: 'stationery',
    summary: '日常手写偏爱零点五毫米细尖中性墨水书写工具',
  }, [MEMORY_SCOPE], f.fetcher);

  const vecLong = deterministicVec(32, 301);
  const vecPen = deterministicVec(32, 401);
  const rankCalls: RankInput[] = [];
  const env: SearchEnv & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        if (model === EMBEDDING_MODEL) {
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(t => (/写字笔|书写工具|墨水/.test(t) ? vecPen : vecLong)) };
        }
        const rankInput = input as RankInput;
        rankCalls.push(rankInput);
        return { response: [{ id: 0, score: 0.92 }] };
      },
    },
  };

  assert.equal((await syncSemanticVectors(env, 20)).embedded, 2);

  // 210-char summary survives rerank instead of silent drop
  const longRes = await retrieveContext(
    env,
    { query: 'asynchronous messaging partition isolation circuit breaker', limit: 5, semantic_budget_bytes: 2048 },
    noNetwork,
  );
  assert.ok('supplement' in longRes && longRes.supplement);
  assert.equal(longRes.supplement.summary, longClean);
  assert.equal(longRes.semantic_lite?.status, 'added');

  // 3-char Han query passes gate; 2-char Han and 3-char ASCII still skipped
  const threeHan = await retrieveContext(env, { query: '写字笔', limit: 5 }, noNetwork);
  assert.ok('supplement' in threeHan && threeHan.supplement);
  assert.equal(threeHan.supplement.summary, '日常手写偏爱零点五毫米细尖中性墨水书写工具');

  const prevRankCalls = rankCalls.length;
  const twoHan = await retrieveContext(env, { query: '墨水', limit: 5 }, noNetwork);
  assert.ok('semantic_lite' in twoHan && twoHan.semantic_lite?.status === 'skipped');
  const threeAscii = await retrieveContext(env, { query: 'pen', limit: 5 }, noNetwork);
  assert.ok('semantic_lite' in threeAscii && threeAscii.semantic_lite?.status === 'skipped');
  assert.equal(rankCalls.length, prevRankCalls);

  // >8192B pool in filtered-v1 trims cleanly instead of aborting with input_limit
  for (let i = 0; i < 22; i++) {
    await captureMemory(f.env, {
      ...baseMem,
      memory_id: `mem_trim_${String(i).padStart(2, '0')}`,
      topic: `trim-topic-${i}`,
      summary: `长文本陶艺烧窑温度控制记录编号${i}，` + '包含升温曲线釉面状态与窑炉通风细节说明。'.repeat(6),
    }, [MEMORY_SCOPE], f.fetcher);
  }
  const trimRes = await retrieveContext(
    { ...env, SEMANTIC_VECTORS: 'disabled' },
    { query: '请帮我汇总关于长文本陶艺烧窑温度控制的全部个人偏好记录', limit: 1 },
    noNetwork,
  );
  assert.ok('semantic_lite' in trimRes && trimRes.semantic_lite?.status === 'added');
  assert.ok((trimRes.semantic_lite?.candidates ?? 0) > 0 && (trimRes.semantic_lite?.candidates ?? 0) < 20);
  assert.ok((trimRes.semantic_lite?.input_bytes ?? 0) <= 8192);
});

test('vectorRecallCandidates iterative hydration rescues in-window target behind >24 out-of-window distractors', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  const baseMem = {
    type: 'preference' as const,
    agent: 'test',
    session_ref: 'sess-win',
    source_refs: ['ref:win'],
    evidence: 'user_statement' as const,
    stance: 'confirmed' as const,
    authorization_ref: 'auth-win',
  };

  for (let i = 0; i < 28; i++) {
    await captureMemory(f.env, {
      ...baseMem,
      memory_id: `mem_old_dist_${String(i).padStart(2, '0')}`,
      topic: `old-dist-${i}`,
      summary: `去年山脊徒步装备记录 ${i}：防风帐篷测试`,
      occurred_at: '2025-05-01T00:00:00.000Z',
      valid_from: '2025-05-01T00:00:00.000Z',
    }, [MEMORY_SCOPE], f.fetcher);
  }
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_in_window_2026',
    topic: 'april-camp',
    summary: '四月野外露营轻量避风外帐配置复盘',
    occurred_at: '2026-04-10T00:00:00.000Z',
    valid_from: '2026-04-10T00:00:00.000Z',
  }, [MEMORY_SCOPE], f.fetcher);

  const highVec = deterministicVec(32, 505);
  const medVec = highVec.map((v, i) => (i % 4 === 0 ? v * 0.5 : v));
  const env: SearchEnv & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(_model: string, input: unknown) {
        const texts = (input as { text: string[] }).text;
        return { data: texts.map(t => (t.includes('四月野外露营') ? medVec : highVec)) };
      },
    },
  };

  assert.equal((await syncSemanticVectors(env, 100)).embedded, 29);

  const res = await vectorRecallCandidates({
    env,
    query: '四月露营防风外帐配置',
    asOf: '2026-05-01T00:00:00.000Z',
    projects: [],
    excludePaths: new Set(),
    budget: 1024,
    from: '2026-04-01T00:00:00.000Z',
    to: '2026-04-30T23:59:59.000Z',
  });
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].hit.id, 'mem_in_window_2026');
});

test('cosineFloatInt8 reduces quantization error on smooth and rogue-outlier vectors and handles edge cases', () => {
  let sumFloatInt8 = 0;
  let sumInt8Int8 = 0;
  let maxFloatInt8 = 0;
  const pairs = 40;
  for (let i = 0; i < pairs; i++) {
    const q = deterministicVec(EMBEDDING_DIMS, 701 + i * 2);
    const d = deterministicVec(EMBEDDING_DIMS, 702 + i * 2);
    const qRogue = [...q];
    const dRogue = [...d];
    qRogue[13] = 15 * Math.max(...q.map(Math.abs));
    qRogue[501] = -12 * Math.max(...q.map(Math.abs));
    dRogue[13] = 14 * Math.max(...d.map(Math.abs));
    dRogue[501] = -11 * Math.max(...d.map(Math.abs));

    const truth = floatCosine(qRogue, dRogue);
    const errFloatInt8 = Math.abs(cosineFloatInt8(qRogue, quantizeInt8(dRogue)) - truth);
    const errInt8Int8 = Math.abs(cosineInt8(quantizeInt8(qRogue), quantizeInt8(dRogue)) - truth);
    sumFloatInt8 += errFloatInt8;
    sumInt8Int8 += errInt8Int8;
    maxFloatInt8 = Math.max(maxFloatInt8, errFloatInt8);
  }
  assert.ok(maxFloatInt8 < 0.005, `expected bounded float-int8 error, got ${maxFloatInt8}`);
  assert.ok(sumFloatInt8 < sumInt8Int8, `expected lower mean error for float*int8 (${sumFloatInt8 / pairs}) vs int8*int8 (${sumInt8Int8 / pairs})`);

  // Edge cases
  assert.equal(cosineFloatInt8([], new Uint8Array(0)), 0);
  assert.equal(cosineFloatInt8([1, 2], new Uint8Array(1)), 0);
  assert.equal(cosineFloatInt8([0, 0, 0], quantizeInt8([1, 2, 3])), 0);
  assert.equal(cosineFloatInt8([Number.NaN, 1, 2], quantizeInt8([1, 2, 3])), 0);
});

test('recallMemory tokenizes Episode lexical queries and avoids question-gram title inflation on notes', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  // 1. Episode lexical matching on natural-language Chinese question (not verbatim substring)
  await captureEpisode(f.env, {
    capture_id: 'cap_ep_lex_01',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_lex_01',
      source: { platform: 'chatgpt', conversation_id: 'conv-lex-1', message_range: 'm1' },
      occurred_at: when,
      evidence_type: 'user_statement',
      content: '在暗房第一次放大黑白银盐照片，显影液控制二十度。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_darkroom_lex_01',
      title: '黑白银盐暗房首印体验',
      period: { start: '2026-03-10', end: '2026-03-10' },
      status: 'resolved',
      context: '测试不同曝光秒数的试条对比',
      events: ['完成四张暗房放大样片'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_lex_01'],
      tags: ['photography', 'darkroom'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  const epLex = await recallMemory(f.env, { query: '之前在暗房冲印银盐照片的体验是什么', limit: 5 });
  assert.ok(epLex.matches.some(h => h.kind === 'episode' && h.id === 'ep_darkroom_lex_01:r1'));

  // 2. Question-gram title inflation: a note titled with "为什么-什么" must not outrank a note titled with content terms
  const seed = (path: string, content: string) => {
    f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
      path, content, content.toLowerCase(), Buffer.byteLength(content), when, 'etag', when, 'gen',
    );
  };
  seed('diary/我为什么之前什么都没记录.md', '随笔里偶尔提到青瓷拉坯。');
  seed('craft/青瓷拉坯记录.md', '青瓷拉坯步骤与修坯要点整理。');

  const titleRes = await recallMemory(f.env, { query: '我为什么之前关注青瓷拉坯？', limit: 5 });
  assert.equal(titleRes.matches[0]?.id, 'craft/青瓷拉坯记录.md');
});

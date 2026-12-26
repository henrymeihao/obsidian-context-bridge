import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './activity-fixture.js';
import { appendActivity } from '../src/activity.js';
import { captureChatArchive, captureEpisode, CHAT_ARCHIVE_SCOPE, EPISODE_SCOPE } from '../src/chat-archive.js';
import { captureMemory, MEMORY_SCOPE } from '../src/memory.js';
import { retrieveContext } from '../src/retrieval.js';
import { reranker, type RankInput, type SemanticEnv } from '../src/semantic-lite.js';
import {
  cosineInt8,
  EMBEDDING_DIMS,
  EMBEDDING_MODEL,
  embedText,
  quantizeInt8,
  syncSemanticVectors,
  toUint8Array,
  vectorIndexStats,
  vectorRecallCandidates,
} from '../src/semantic-vectors.js';

const when = '2026-01-15T00:00:00.000Z';
const noNetwork = (async () => { throw new Error('Unexpected network request'); }) as typeof fetch;

function floatCosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / Math.sqrt(na * nb);
}

function deterministicVec(dims: number, seed: number): number[] {
  let state = seed >>> 0;
  const out = new Array<number>(dims);
  for (let i = 0; i < dims; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    // Map to [-1, 1] with non-uniform distribution similar to real embeddings.
    const u1 = ((state >>> 8) / 0x01000000) * 2 - 1;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const u2 = ((state >>> 8) / 0x01000000) * 2 - 1;
    out[i] = (u1 + u2) * 0.5;
  }
  return out;
}

function mixVec(a: number[], b: number[], weightA: number, weightB: number): number[] {
  return a.map((v, i) => v * weightA + b[i] * weightB);
}

function reserved(f: Pick<ReturnType<typeof fixture>, 'sql'>): number {
  const row = f.sql.prepare("SELECT reserved FROM semantic_daily_usage WHERE utc_day=date('now')").get() as
    | { reserved: number }
    | undefined;
  return row?.reserved ?? 0;
}

function setupDb() {
  const f = fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  return f;
}

test('quantizeInt8 and cosineInt8 achieve >0.999 accuracy vs float32 cosine at 1024 dims', () => {
  const baseA = deterministicVec(EMBEDDING_DIMS, 101);
  const baseB = deterministicVec(EMBEDDING_DIMS, 202);
  const pairs: Array<[number[], number[]]> = [
    [baseA, baseA],
    [baseA, mixVec(baseA, baseB, 0.9, 0.4)],
    [baseA, mixVec(baseA, baseB, 0.5, 0.85)],
    [baseA, baseB],
    [baseA, baseA.map(v => -v)],
    [baseA, mixVec(baseA, baseB, -0.7, 0.7)],
  ];

  for (const [x, y] of pairs) {
    const qx = quantizeInt8(x);
    const qy = quantizeInt8(y);
    assert.equal(qx.byteLength, EMBEDDING_DIMS);
    assert.equal(qy.byteLength, EMBEDDING_DIMS);
    const expected = floatCosine(x, y);
    const actual = cosineInt8(qx, qy);
    const err = Math.abs(actual - expected);
    assert.ok(err < 0.001, `expected |${actual} - ${expected}| < 0.001, got ${err}`);
  }

  // Self-similarity of quantized vector is exact 1.0, and opposite is -1.0.
  const qSelf = quantizeInt8(baseA);
  assert.ok(cosineInt8(qSelf, qSelf) > 0.999999);
  assert.ok(cosineInt8(qSelf, quantizeInt8(baseA.map(v => -v))) < -0.999999);

  // Edge cases: zero, empty, mismatched length, non-finite.
  assert.equal(cosineInt8(quantizeInt8([0, 0, 0, 0]), quantizeInt8([1, 2, 3, 4])), 0);
  assert.equal(cosineInt8(new Uint8Array(0), new Uint8Array(0)), 0);
  assert.equal(cosineInt8(new Uint8Array([10, 20]), new Uint8Array([10])), 0);
  assert.equal(cosineInt8(quantizeInt8([Number.NaN, 1, 2]), quantizeInt8([1, 1, 2])), 0);
});

test('toUint8Array decodes Uint8Array, ArrayBuffer, ArrayBufferView and number[] BLOB forms', () => {
  const vec = quantizeInt8(deterministicVec(32, 77));

  // Direct Uint8Array
  assert.deepEqual(toUint8Array(vec), vec);

  // Sliced Uint8Array with non-zero byteOffset
  const padded = new Uint8Array(vec.length + 6);
  padded.set(vec, 3);
  const slice = padded.subarray(3, 3 + vec.length);
  const decodedSlice = toUint8Array(slice);
  assert.ok(decodedSlice);
  assert.equal(cosineInt8(decodedSlice, vec), 1);

  // ArrayBuffer
  const copyBuf = vec.slice().buffer;
  assert.deepEqual(toUint8Array(copyBuf), vec);

  // Int8Array (ArrayBufferView) with byteOffset
  const int8View = new Int8Array(padded.buffer, 3, vec.length);
  const decodedView = toUint8Array(int8View);
  assert.ok(decodedView);
  assert.deepEqual(decodedView, vec);

  // Unsigned number[] (D1 REST / Miniflare style)
  const unsignedArray = Array.from(vec);
  assert.deepEqual(toUint8Array(unsignedArray), vec);

  // Signed number[]
  const signedArray = Array.from(new Int8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  assert.deepEqual(toUint8Array(signedArray), vec);

  // Invalid values fail cleanly
  assert.equal(toUint8Array(null), null);
  assert.equal(toUint8Array('not-bytes'), null);
  assert.equal(toUint8Array([0, 256]), null);
  assert.equal(toUint8Array([-129, 0]), null);
  assert.equal(toUint8Array([1.5, 2]), null);
});

test('embedText validates response shape, count, finite values and dimension consistency', async () => {
  const captured: Array<{ model: string; input: unknown; hasSignal: boolean }> = [];
  const controller = new AbortController();
  const validVec = deterministicVec(24, 9);
  const ai = {
    async run(model: string, input: unknown, options?: { signal?: AbortSignal }) {
      captured.push({ model, input, hasSignal: Boolean(options?.signal) });
      return { data: [validVec, validVec] };
    },
  };

  assert.deepEqual(await embedText(ai, []), []);
  assert.equal(captured.length, 0);

  const ok = await embedText(ai, ['alpha', 'beta'], controller.signal);
  assert.equal(ok.length, 2);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].model, EMBEDDING_MODEL);
  assert.deepEqual(captured[0].input, { text: ['alpha', 'beta'] });
  assert.equal(captured[0].hasSignal, true);

  const badResponses: unknown[] = [
    {},
    { data: [validVec] }, // count mismatch for 2 inputs
    { data: [new Array(8).fill(1), new Array(8).fill(1)] }, // dims < 16
    { data: [validVec, deterministicVec(20, 10)] }, // inconsistent dims
    { data: [validVec, [...validVec.slice(0, 23), Number.NaN]] }, // non-finite
  ];
  for (const reply of badResponses) {
    await assert.rejects(
      embedText({ async run() { return reply; } }, ['a', 'b']),
      /Invalid embedding response|Inconsistent embedding dimensions/,
    );
  }
});

test('syncSemanticVectors embeds eligible memory/activity/episode in 1 batch, skips ineligible/PII, prunes stale, and does 0 writes when idle', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  const baseMem = {
    type: 'preference' as const,
    agent: 'test',
    session_ref: 'sess-1',
    source_refs: ['ref:1'],
    evidence: 'user_statement' as const,
    stance: 'confirmed' as const,
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-1',
  };

  // 1. Eligible memory
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_ok_01',
    topic: 'travel-style',
    summary: '京都慢游每天两个景点',
    context: '私人备注上下文不参与直接嵌入',
    cues: ['慢节奏旅行'],
  }, [MEMORY_SCOPE], f.fetcher);

  // 2. Sensitive memory (must skip)
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_sens_02',
    topic: 'health-log',
    summary: '年度体检结果记录',
    sensitivity: 'sensitive',
    sensitive_authorization_ref: 'auth-sens',
  }, [MEMORY_SCOPE], f.fetcher);

  // 3. Third-party memory (must skip)
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_tp_03',
    topic: 'external-note',
    summary: '合作方沟通风格记录',
    sensitivity: 'third_party',
    sensitive_authorization_ref: 'auth-tp',
  }, [MEMORY_SCOPE], f.fetcher);

  // 4. Normal memory containing PII / blocked text (must skip via plainText)
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_pii_04',
    topic: 'contact-note',
    summary: '备用联系号码 138 0000 0000',
  }, [MEMORY_SCOPE], f.fetcher);

  // 5. Expired memory (must skip)
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_exp_05',
    topic: 'seasonal-plan',
    summary: '春季陶艺展参观计划',
    valid_until: '2026-02-01T00:00:00.000Z',
  }, [MEMORY_SCOPE], f.fetcher);

  // 6. Unsynced memory (must skip)
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_unsync_06',
    topic: 'draft-pref',
    summary: '未同步的陶瓷釉色偏好',
  }, [MEMORY_SCOPE], f.fetcher);
  f.sql.prepare("UPDATE personal_memory SET vault_synced=0 WHERE memory_id='mem_vec_unsync_06'").run();

  // 7. Superseded memory + active replacement
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_old_07',
    topic: 'tea-habit',
    summary: '上午习惯喝手冲黑咖啡',
  }, [MEMORY_SCOPE], f.fetcher);
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_new_08',
    topic: 'tea-habit',
    summary: '上午改为喝烘焙乌龙茶',
    supersedes: 'mem_vec_old_07',
    occurred_at: '2026-01-20T00:00:00.000Z',
    valid_from: '2026-01-20T00:00:00.000Z',
  }, [MEMORY_SCOPE], f.fetcher);

  // 8. Eligible activity (observed_action) + ineligible activities (user_statement, discussion, inference, unsynced)
  const actBase = {
    project: 'kiln-craft',
    project_name: 'Kiln Craft',
    task_id: 'glaze-run',
    task_name: 'Glaze Run',
    occurred_at: when,
    agent: 'test',
    session_ref: 'sess-1',
    sources: ['src:1'],
  };
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_vec_ok_01',
    kind: 'decision',
    evidence: 'observed_action',
    status: 'completed',
    summary: '改用低温无铅透明釉料',
    details: 'raw private details never sent',
  }, f.fetcher);
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_vec_user_stmt_01b',
    task_id: 'glaze-user-stmt',
    kind: 'decision',
    evidence: 'user_statement',
    status: 'completed',
    summary: '用户口头确认不参与自动活动向量嵌入',
  }, f.fetcher);
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_vec_disc_02',
    task_id: 'glaze-chat',
    kind: 'discussion',
    evidence: 'observed_action',
    status: 'discussed',
    summary: '闲聊釉料供应商报价',
  }, f.fetcher);
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_vec_inf_03',
    task_id: 'glaze-guess',
    kind: 'result',
    evidence: 'inference',
    status: 'discussed',
    summary: '推测降温曲线可以缩短',
  }, f.fetcher);
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_vec_unsync_04',
    task_id: 'glaze-pend',
    kind: 'progress',
    evidence: 'observed_action',
    status: 'in_progress',
    summary: '尚未同步到库的试烧记录',
  }, f.fetcher);
  f.sql.prepare("UPDATE shared_activity SET vault_synced=0 WHERE event_id='act_vec_unsync_04'").run();

  // 9. Eligible episode + sensitive-context episode
  await captureEpisode(f.env, {
    capture_id: 'cap_vec_ep_01',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_vec_ep_01',
      source: { platform: 'chatgpt', conversation_id: 'conv-vec-1', message_range: 'm1' },
      occurred_at: when,
      evidence_type: 'user_statement',
      content: '周末在山谷徒步测试了轻量化帐篷。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_vec_ok_01',
      title: '山谷轻量化露营体验',
      period: { start: '2026-01-14', end: '2026-01-15' },
      status: 'resolved',
      context: '秋冬季风大时单杆帐篷搭建效率不错',
      events: ['完成两小时山脊徒步'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_vec_ep_01'],
      tags: ['outdoor'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  await captureEpisode(f.env, {
    capture_id: 'cap_vec_ep_02',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_vec_ep_02',
      source: { platform: 'chatgpt', conversation_id: 'conv-vec-2', message_range: 'm1' },
      occurred_at: when,
      evidence_type: 'user_statement',
      content: '普通记录',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_vec_priv_02',
      title: '周末安排整理',
      period: { start: '2026-01-14', end: '2026-01-15' },
      status: 'ongoing',
      context: '包含敏感词 password 不能上传',
      events: [],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_vec_ep_02'],
      tags: ['weekend'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  // 10. Raw note & raw chat archive (MUST NEVER be embedded)
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
    'diary/raw-note.md', 'raw private diary body never embedded', 'raw private diary body never embedded',
    37, when, null, when, 'fixture',
  );
  await captureChatArchive(f.env, {
    capture_id: 'cap_vec_chat_01',
    source: {
      platform: 'chatgpt',
      client: 'test',
      agent: 'test',
      conversation_id: 'conv-raw-1',
      source_window: 'turn 1',
      capture_boundary: 'selected_messages',
    },
    messages: [{
      message_id: 'msg_vec_raw_01',
      role: 'user',
      occurred_at: when,
      content: 'raw chat transcript must never be sent to embeddings',
    }],
  }, [CHAT_ARCHIVE_SCOPE], f.fetcher);

  // Instrument DB writes and AI calls
  let writeOps = 0;
  const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  const origBatch = f.env.SEARCH_DB.batch.bind(f.env.SEARCH_DB);
  const trackedDb = {
    ...f.env.SEARCH_DB,
    prepare(sql: string) {
      const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
      const stmt = origPrepare(sql);
      const wrap = (s: D1PreparedStatement): D1PreparedStatement => ({
        bind(...params: unknown[]) { return wrap(s.bind(...params)); },
        run() { if (isWrite) writeOps++; return s.run(); },
        first(col?: string) { if (isWrite) writeOps++; return col === undefined ? s.first() : s.first(col); },
        all() { if (isWrite) writeOps++; return s.all(); },
        raw(opts?: unknown) { return (s as unknown as { raw(o?: unknown): Promise<unknown> }).raw(opts); },
      } as unknown as D1PreparedStatement);
      return wrap(stmt);
    },
    batch(stmts: D1PreparedStatement[]) {
      return origBatch(stmts);
    },
  } as unknown as D1Database;

  const embedBatches: string[][] = [];
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEARCH_DB: trackedDb,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        assert.equal(model, EMBEDDING_MODEL);
        const texts = (input as { text: string[] }).text;
        embedBatches.push(texts);
        return { data: texts.map((_, idx) => deterministicVec(32, idx + 1)) };
      },
    },
  };

  // First sync: 4 eligible records (mem_vec_ok_01, mem_vec_new_08, act_vec_ok_01, ep_vec_ok_01) in 1 batch!
  const first = await syncSemanticVectors(env, 20);
  assert.equal(first.embedded, 4);
  assert.equal(first.pruned, 0);
  assert.equal(first.skipped, 2); // mem_vec_pii_04 + ep_vec_priv_02 rejected by plainText
  assert.equal(embedBatches.length, 1);
  assert.equal(embedBatches[0].length, 4);
  assert.equal(reserved(f), 1);

  const sentBlob = embedBatches[0].join('\n');
  assert.ok(sentBlob.includes('京都慢游每天两个景点'));
  assert.ok(sentBlob.includes('上午改为喝烘焙乌龙茶'));
  assert.ok(sentBlob.includes('改用低温无铅透明釉料'));
  assert.ok(sentBlob.includes('山谷轻量化露营体验'));
  for (const forbidden of [
    '年度体检',
    '合作方沟通',
    '138 0000 0000',
    '春季陶艺展',
    '未同步的陶瓷',
    '手冲黑咖啡',
    '用户口头确认不参与自动活动向量嵌入',
    '闲聊釉料',
    '推测降温',
    '尚未同步到库',
    'password',
    'raw private',
    'raw chat transcript',
    '私人备注上下文',
  ]) {
    assert.ok(!sentBlob.includes(forbidden), `must never send forbidden text: ${forbidden}`);
  }

  const stats = await vectorIndexStats(f.env.SEARCH_DB, 'fixture');
  assert.deepEqual(stats, { count: 4, model: EMBEDDING_MODEL });

  // Second sync (idle): 0 AI calls AND 0 D1 writes!
  writeOps = 0;
  const second = await syncSemanticVectors(env, 20);
  assert.equal(second.embedded, 0);
  assert.equal(second.pruned, 0);
  assert.equal(embedBatches.length, 1);
  assert.equal(writeOps, 0, `idle sync must perform 0 D1 writes, got ${writeOps}`);
  assert.equal(reserved(f), 1);

  // Supersede mem_vec_ok_01 with a newer revision, and mark act_vec_ok_01 unsynced:
  // Next sync must prune both old vectors and embed the new revision.
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_vec_ok_01_v2',
    topic: 'travel-style',
    summary: '关西旅行改为每天只安排一个核心去处',
    supersedes: 'mem_vec_ok_01',
    occurred_at: '2026-01-25T00:00:00.000Z',
    valid_from: '2026-01-25T00:00:00.000Z',
  }, [MEMORY_SCOPE], f.fetcher);
  f.sql.prepare("UPDATE shared_activity SET vault_synced=0 WHERE event_id='act_vec_ok_01'").run();

  const third = await syncSemanticVectors(env, 20);
  assert.equal(third.pruned, 2);
  assert.equal(third.embedded, 1);
  assert.equal(embedBatches.length, 2);
  assert.equal(reserved(f), 2);
  const statsAfter = await vectorIndexStats(f.env.SEARCH_DB, 'fixture');
  assert.equal(statsAfter.count, 3);

  // Graceful behavior when semantic_vectors table does not exist
  f.sql.exec('DROP TABLE semantic_vectors');
  assert.deepEqual(await syncSemanticVectors(env, 20), { embedded: 0, skipped: 0, pruned: 0 });
  assert.deepEqual(await vectorIndexStats(f.env.SEARCH_DB, 'fixture'), { count: 0, model: EMBEDDING_MODEL });
  assert.equal(embedBatches.length, 2);
});

test('true zero-lexical-overlap multilingual semantic recall works via retrieveContext for memories and episodes', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  await captureMemory(f.env, {
    memory_id: 'mem_kyoto_pace_01',
    topic: 'travel-pace',
    type: 'preference',
    summary: '京都慢游每天两个景点',
    context: '之前实测超过三个点就会太累',
    agent: 'test',
    session_ref: 'sess-travel',
    source_refs: ['travel:note'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-travel',
  }, [MEMORY_SCOPE], f.fetcher);

  await captureEpisode(f.env, {
    capture_id: 'cap_camping_ep_01',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_camping_ep_01',
      source: { platform: 'chatgpt', conversation_id: 'conv-camp', message_range: 'm1' },
      occurred_at: when,
      evidence_type: 'user_statement',
      content: '搭帐篷防风效果挺好',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_alpine_camp_01',
      title: '高山草甸单杆帐篷防风实测',
      period: { start: '2026-01-12', end: '2026-01-13' },
      status: 'resolved',
      context: '夜里阵风很强但双门拉绳稳住了外帐',
      events: [],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_camping_ep_01'],
      tags: ['camping'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  // Semantic topic vectors (orthogonal clusters in 32 dims)
  const travelCluster = new Array(32).fill(0).map((_, i) => (i < 8 ? 1 : 0));
  const campCluster = new Array(32).fill(0).map((_, i) => (i >= 8 && i < 16 ? 1 : 0));
  const otherCluster = new Array(32).fill(0).map((_, i) => (i >= 16 && i < 24 ? 1 : 0));

  const encodeSemantic = (text: string): number[] => {
    if (/京都|景点|日本|节奏|sightseeing|schedule|relaxed/i.test(text)) return travelCluster;
    if (/帐篷|防风|草甸|露营|camping|windproof|shelter/i.test(text)) return campCluster;
    return otherCluster;
  };

  const aiLog: Array<{ model: string; input: unknown }> = [];
  let rerankScore = 0.92;
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        aiLog.push({ model, input });
        if (model === EMBEDDING_MODEL) {
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(encodeSemantic) };
        }
        assert.equal(model, reranker);
        const rankInput = input as RankInput;
        assert.ok(rankInput.contexts.length >= 1);
        return { response: [{ id: 0, score: rerankScore }] };
      },
    },
  };

  // Sync vectors first (1 AI call)
  const synced = await syncSemanticVectors(env, 20);
  assert.equal(synced.embedded, 2);
  assert.equal(aiLog.length, 1);

  // 1. Paraphrased Chinese query with ZERO lexical overlap against "京都慢游每天两个景点"
  const zhResult = await retrieveContext(env, { query: '上次去日本怎么安排节奏的', limit: 5 }, noNetwork);
  assert.equal(zhResult.matches.length, 0, 'lexical recall should have 0 matches');
  assert.ok('supplement' in zhResult && zhResult.supplement);
  assert.equal(zhResult.supplement.kind, 'memory');
  assert.equal(zhResult.supplement.summary, '京都慢游每天两个景点');
  assert.match(zhResult.supplement.source.citation, /^【Agent共享\/个人记忆\/事件\/mem_kyoto_pace_01\.md:L\d+】$/);
  assert.equal(zhResult.semantic_lite?.status, 'added');
  assert.equal(zhResult.semantic_lite?.calls, 2); // 1 embed + 1 rerank

  // 2. Cross-lingual English query with ZERO lexical overlap matching the same Chinese memory
  const enResult = await retrieveContext(env, { query: 'how relaxed should our sightseeing schedule be', limit: 5 }, noNetwork);
  assert.equal(enResult.matches.length, 0);
  assert.ok('supplement' in enResult && enResult.supplement);
  assert.equal(enResult.supplement.summary, '京都慢游每天两个景点');
  assert.equal(enResult.semantic_lite?.status, 'added');

  // 3. Zero-lexical-overlap query matching the Episode record
  const epResult = await retrieveContext(env, { query: 'outdoor shelter windproof test', limit: 5 }, noNetwork);
  assert.equal(epResult.matches.length, 0);
  assert.ok('supplement' in epResult && epResult.supplement);
  assert.equal(epResult.supplement.kind, 'episode');
  assert.equal(epResult.supplement.summary, '高山草甸单杆帐篷防风实测');
  assert.match(epResult.supplement.source.citation, /^【Agent共享\/Episodes\/2026\/01\/ep_alpine_camp_01\.md:L1】$/);

  // 4. Reranker remains authoritative: low reranker score suppresses supplement
  rerankScore = 0.21;
  const lowScore = await retrieveContext(env, { query: '上次去日本怎么安排节奏的', limit: 5 }, noNetwork);
  assert.ok('semantic_lite' in lowScore && lowScore.semantic_lite?.status === 'low_score');
  assert.ok(!('supplement' in lowScore));
  rerankScore = 0.92;

  // 5. Live eligibility gate: mutating memory sensitivity in D1 immediately blocks recall even before vector pruning
  f.sql.prepare("UPDATE personal_memory SET payload=json_set(payload,'$.sensitivity','sensitive') WHERE memory_id='mem_kyoto_pace_01'").run();
  const afterSensitive = await retrieveContext(env, { query: '上次去日本怎么安排节奏的', limit: 5 }, noNetwork);
  assert.ok(!('supplement' in afterSensitive));
  assert.ok('semantic_lite' in afterSensitive && afterSensitive.semantic_lite?.status === 'skipped');
});

test('vectorRecallCandidates decodes D1-style number[] BLOB rows cleanly', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  await captureMemory(f.env, {
    memory_id: 'mem_blob_num_01',
    topic: 'design-note',
    type: 'preference',
    summary: '界面排版保持高留白比例',
    agent: 'test',
    session_ref: 'sess-blob',
    source_refs: ['design:1'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-blob',
  }, [MEMORY_SCOPE], f.fetcher);

  const vec = deterministicVec(32, 333);
  const ai = {
    async run(model: string, input: unknown) {
      assert.equal(model, EMBEDDING_MODEL);
      const texts = (input as { text: string[] }).text;
      return { data: texts.map(() => vec) };
    },
  };
  const syncEnv = { ...f.env, SEMANTIC_LITE: 'enabled', SEMANTIC_POLICY: 'filtered-v1', AI: ai };
  assert.equal((await syncSemanticVectors(syncEnv, 20)).embedded, 1);

  // Wrap DB to return vector BLOB column as plain number[] (as Cloudflare D1 REST can return)
  const origPrepare = f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  const restLikeDb = {
    ...f.env.SEARCH_DB,
    prepare(sql: string) {
      const stmt = origPrepare(sql);
      if (!sql.includes('FROM semantic_vectors')) return stmt;
      const wrap = (s: D1PreparedStatement): D1PreparedStatement => ({
        bind(...params: unknown[]) { return wrap(s.bind(...params)); },
        run() { return s.run(); },
        first(col?: string) { return col === undefined ? s.first() : s.first(col); },
        async all<T>() {
          const res = await s.all<Record<string, unknown>>();
          return {
            ...res,
            results: res.results.map(r => ({
              ...r,
              vector: r.vector instanceof Uint8Array ? Array.from(r.vector) : r.vector,
            })) as T[],
          };
        },
        raw(opts?: unknown) { return (s as unknown as { raw(o?: unknown): Promise<unknown> }).raw(opts); },
      } as unknown as D1PreparedStatement);
      return wrap(stmt);
    },
  } as unknown as D1Database;

  const recalled = await vectorRecallCandidates({
    env: { ...syncEnv, SEARCH_DB: restLikeDb },
    query: '页面布局风格偏好',
    asOf: new Date().toISOString(),
    projects: [],
    excludePaths: new Set(),
    budget: 1024,
  });
  assert.equal(recalled.calls, 1);
  assert.equal(recalled.scanned, 1);
  assert.equal(recalled.hits.length, 1);
  assert.equal(recalled.hits[0].hit.id, 'mem_blob_num_01');
  assert.ok(recalled.hits[0].similarity > 0.999);
});

test('opt-outs, empty semantic_vectors, sensitive queries and daily limit make zero embedding calls', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  await captureMemory(f.env, {
    memory_id: 'mem_optout_01',
    topic: 'travel-pace',
    type: 'preference',
    summary: '京都慢游每天两个景点',
    agent: 'test',
    session_ref: 'sess-opt',
    source_refs: ['opt:1'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-opt',
  }, [MEMORY_SCOPE], f.fetcher);

  let embedCalls = 0;
  let rerankCalls = 0;
  const vec = deterministicVec(32, 42);
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        if (model === EMBEDDING_MODEL) {
          embedCalls++;
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(() => vec) };
        }
        rerankCalls++;
        return { response: [{ id: 0, score: 0.9 }] };
      },
    },
  };

  // 1. Empty semantic_vectors table: 0 embedding calls even on zero-lexical-overlap query!
  const emptyRes = await retrieveContext(env, { query: '上次去日本怎么安排节奏的', limit: 5 }, noNetwork);
  assert.equal(emptyRes.matches.length, 0);
  assert.equal(embedCalls, 0);
  assert.equal(rerankCalls, 0);
  assert.equal(reserved(f), 0);

  // Sync 1 vector so semantic_vectors is populated for opt-out checks below
  assert.equal((await syncSemanticVectors(env, 20)).embedded, 1);
  assert.equal(embedCalls, 1);
  assert.equal(reserved(f), 1);

  // 2. All opt-outs MUST make 0 embedding calls and 0 quota reservations
  await retrieveContext(env, { query: '上次去日本怎么安排节奏的', semantic_budget_bytes: 0 }, noNetwork);
  await retrieveContext(env, { query: '上次去日本怎么安排节奏的', strategy: 'lexical' }, noNetwork);
  await retrieveContext(env, { query: '上次去日本怎么安排节奏的', as_of: '2026-04-01T00:00:00Z' }, noNetwork);
  await retrieveContext({ ...env, SEMANTIC_VECTORS: 'disabled' }, { query: '上次去日本怎么安排节奏的' }, noNetwork);
  await retrieveContext(env, { query: '我的密码怎么安排节奏的' }, noNetwork);
  await retrieveContext(env, { query: 'demo＠example.org 日本节奏' }, noNetwork);
  await retrieveContext(env, { query: '上次去日本怎么安排节奏的', topics: ['unrelated-topic'] }, noNetwork);

  assert.equal(embedCalls, 1, 'none of the opt-outs should invoke bge-m3');
  assert.equal(rerankCalls, 0);
  assert.equal(reserved(f), 1);

  // 3. Daily limit reached: 0 AI calls, returns status='daily_limit'
  f.sql.prepare("UPDATE semantic_daily_usage SET reserved=500 WHERE utc_day=date('now')").run();
  const limited = await retrieveContext(env, { query: '上次去日本怎么安排节奏的' }, noNetwork);
  assert.ok('semantic_lite' in limited && limited.semantic_lite?.status === 'daily_limit');
  assert.equal(limited.semantic_lite.calls, 0);
  assert.equal(embedCalls, 1);
  assert.equal(rerankCalls, 0);
});

test('hybrid fusion merges deduplicated lexical and vector candidates before cross-encoder rerank', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  // Lexical matches will find the first two records (limit=1 -> 1 in matches, 1 in lexical pool).
  await captureMemory(f.env, {
    memory_id: 'mem_hybrid_lex_01',
    topic: 'kiln-schedule',
    type: 'preference',
    summary: '烧窑节奏采用低温慢升曲线',
    agent: 'test',
    session_ref: 'sess-hyb',
    source_refs: ['hyb:1'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-hyb',
  }, [MEMORY_SCOPE], f.fetcher);
  await captureMemory(f.env, {
    memory_id: 'mem_hybrid_lex_02',
    topic: 'kiln-notes',
    type: 'preference',
    summary: '烧窑节奏需要记录升温区间',
    agent: 'test',
    session_ref: 'sess-hyb',
    source_refs: ['hyb:2'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-hyb',
  }, [MEMORY_SCOPE], f.fetcher);

  // Zero-lexical-overlap memory + observed_action activity discoverable via semantic vectors
  await captureMemory(f.env, {
    memory_id: 'mem_hybrid_vec_03',
    topic: 'clay-drying',
    type: 'preference',
    summary: '素坯入炉前静置三天自然阴干',
    agent: 'test',
    session_ref: 'sess-hyb',
    source_refs: ['hyb:2b'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-hyb',
  }, [MEMORY_SCOPE], f.fetcher);
  await appendActivity(f.env, {
    event_id: 'act_hybrid_vec_01',
    project: 'ceramic-lab',
    project_name: 'Ceramic Lab',
    task_id: 'firing-curve',
    task_name: 'Firing Curve',
    occurred_at: when,
    agent: 'test',
    session_ref: 'sess-hyb',
    kind: 'decision',
    evidence: 'observed_action',
    status: 'completed',
    summary: '电炉升温阶段改为每小时六十度保温',
    sources: ['hyb:3'],
  }, f.fetcher);

  const alignedVec = deterministicVec(32, 909);
  const rankCalls: RankInput[] = [];
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        if (model === EMBEDDING_MODEL) {
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(() => alignedVec) };
        }
        assert.equal(model, reranker);
        const rankInput = input as RankInput;
        rankCalls.push(rankInput);
        // Reranker prefers the vector-recalled candidate
        const actIdx = rankInput.contexts.findIndex(c => c.text === '电炉升温阶段改为每小时六十度保温');
        const memIdx = rankInput.contexts.findIndex(c => c.text === '素坯入炉前静置三天自然阴干');
        const pick = actIdx >= 0 ? actIdx : (memIdx >= 0 ? memIdx : 0);
        return { response: [{ id: pick, score: 0.95 }] };
      },
    },
  };

  assert.equal((await syncSemanticVectors(env, 20)).embedded, 4);

  // Unscoped query under filtered-v1: merges lexical + vector memories, excludes unscoped activity
  const unscoped = await retrieveContext(env, { query: '烧窑节奏怎么控制', limit: 1 }, noNetwork);
  assert.equal(unscoped.matches.length, 1);
  assert.equal(rankCalls.length, 1);
  const unscopedTexts = rankCalls[0].contexts.map(c => c.text);
  assert.equal(new Set(unscopedTexts).size, unscopedTexts.length);
  assert.ok(!unscopedTexts.includes(unscoped.matches[0].summary));
  assert.ok(unscopedTexts.includes('素坯入炉前静置三天自然阴干'));
  assert.ok(!unscopedTexts.includes('电炉升温阶段改为每小时六十度保温'), 'unscoped filtered-v1 query must not include activity vectors');
  assert.ok('supplement' in unscoped && unscoped.supplement);
  assert.equal(unscoped.supplement.kind, 'memory');
  assert.equal(unscoped.supplement.summary, '素坯入炉前静置三天自然阴干');
  assert.equal(unscoped.semantic_lite?.status, 'added');
  assert.equal(unscoped.semantic_lite?.calls, 2);

  // Scoped query (topics: ['ceramic-lab']): includes observed_action activity vector
  const scoped = await retrieveContext(env, { query: '烧窑节奏怎么控制', topics: ['ceramic-lab'], limit: 1 }, noNetwork);
  assert.ok('supplement' in scoped && scoped.supplement);
  assert.equal(scoped.supplement.kind, 'activity');
  assert.equal(scoped.supplement.summary, '电炉升温阶段改为每小时六十度保温');
  assert.equal(scoped.semantic_lite?.status, 'added');
});

test('explicit types, from and to filters strictly constrain vector recall without leaking out-of-scope records', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  await captureMemory(f.env, {
    memory_id: 'mem_scope_dec_01',
    topic: 'studio-layout',
    type: 'decision',
    summary: '工作室工作台采用橡木台面',
    agent: 'test',
    session_ref: 'sess-scope',
    source_refs: ['scope:1'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: '2026-01-15T00:00:00.000Z',
    valid_from: '2026-01-15T00:00:00.000Z',
    authorization_ref: 'auth-scope',
  }, [MEMORY_SCOPE], f.fetcher);

  await appendActivity(f.env, {
    event_id: 'act_scope_obs_01',
    project: 'studio-layout',
    project_name: 'Studio Layout',
    task_id: 'bench-setup',
    task_name: 'Bench Setup',
    occurred_at: '2026-01-15T00:00:00.000Z',
    agent: 'test',
    session_ref: 'sess-scope',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '完成了工作室照明灯带布线安装',
    sources: ['scope:2'],
  }, f.fetcher);

  await captureEpisode(f.env, {
    capture_id: 'cap_scope_ep_01',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_scope_ep_01',
      source: { platform: 'chatgpt', conversation_id: 'conv-scope', message_range: 'm1' },
      occurred_at: '2026-01-15T00:00:00.000Z',
      evidence_type: 'user_statement',
      content: '一月中旬整理了工坊动线。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_scope_jan_01',
      title: '一月工坊动线调整复盘',
      period: { start: '2026-01-14', end: '2026-01-16' },
      status: 'resolved',
      context: '把原料架挪到了靠窗一侧',
      events: [],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_scope_ep_01'],
      tags: ['studio-layout'],
    },
  }, [EPISODE_SCOPE], f.fetcher);

  const alignedVec = deterministicVec(32, 515);
  let embedCalls = 0;
  let rerankCalls = 0;
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        if (model === EMBEDDING_MODEL) {
          embedCalls++;
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(() => alignedVec) };
        }
        rerankCalls++;
        return { response: [{ id: 0, score: 0.94 }] };
      },
    },
  };

  assert.equal((await syncSemanticVectors(env, 20)).embedded, 3);
  embedCalls = 0;
  rerankCalls = 0;

  // 1. types: ['preference'] must NOT return decision memory, activity, or episode (and makes 0 AI calls!)
  const wrongType = await retrieveContext(env, {
    query: '之前空间布置怎么选的',
    types: ['preference'],
    topics: ['studio-layout'],
  }, noNetwork);
  assert.ok(!('supplement' in wrongType));
  assert.equal(embedCalls, 0);
  assert.equal(rerankCalls, 0);

  // 2. types: ['decision'] returns ONLY the decision memory (never activity or episode)
  const rightType = await retrieveContext(env, {
    query: '之前空间布置怎么选的',
    types: ['decision'],
    topics: ['studio-layout'],
  }, noNetwork);
  assert.ok('supplement' in rightType && rightType.supplement);
  assert.equal(rightType.supplement.kind, 'memory');
  assert.equal(rightType.supplement.summary, '工作室工作台采用橡木台面');

  // 3. Out-of-range future window [March 2026]: leaks ZERO Jan 2026 records (memory, activity, episode)
  const marchRange = await retrieveContext(env, {
    query: '之前空间布置怎么选的',
    topics: ['studio-layout'],
    from: '2026-03-01T00:00:00Z',
    to: '2026-03-31T23:59:59Z',
  }, noNetwork);
  assert.ok(!('supplement' in marchRange));

  // 4. Historical upper bound (to: Dec 2025): leaks ZERO Jan 2026 records
  const beforeJan = await retrieveContext(env, {
    query: '之前空间布置怎么选的',
    topics: ['studio-layout'],
    to: '2025-12-31T23:59:59Z',
  }, noNetwork);
  assert.ok(!('supplement' in beforeJan));

  // 5. Matching time window [Jan 2026]: returns the Jan 2026 record cleanly
  const inRange = await retrieveContext(env, {
    query: '之前空间布置怎么选的',
    types: ['decision'],
    from: '2026-01-01T00:00:00Z',
    to: '2026-01-31T23:59:59Z',
  }, noNetwork);
  assert.ok('supplement' in inRange && inRange.supplement);
  assert.equal(inRange.supplement.summary, '工作室工作台采用橡木台面');
});

test('syncSemanticVectors excludes conflicted memory heads (including sensitive peers) and prunes newly conflicted vectors', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  const baseMem = {
    type: 'preference' as const,
    agent: 'test',
    session_ref: 'sess-conf',
    source_refs: ['conf:1'],
    evidence: 'user_statement' as const,
    stance: 'confirmed' as const,
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-conf',
  };

  // Pre-existing pair of conflicting normal memories on same (topic, type)
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_conf_a_01',
    topic: 'desk-lamp',
    summary: '书桌台灯偏好暖白光色温',
  }, [MEMORY_SCOPE], f.fetcher);
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_conf_b_02',
    topic: 'desk-lamp',
    summary: '书桌台灯偏好冷白光色温',
  }, [MEMORY_SCOPE], f.fetcher);

  // Clean unconflicted memory that will later gain a sensitive conflicting peer
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_solo_c_03',
    topic: 'chair-note',
    summary: '办公椅需要腰托支撑调节',
  }, [MEMORY_SCOPE], f.fetcher);

  const sent: string[] = [];
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        assert.equal(model, EMBEDDING_MODEL);
        const texts = (input as { text: string[] }).text;
        sent.push(...texts);
        return { data: texts.map((_, i) => deterministicVec(32, 600 + i)) };
      },
    },
  };

  // First sync: ONLY mem_solo_c_03 is embedded; conflicting mem_conf_a_01 / mem_conf_b_02 never leave to AI!
  const first = await syncSemanticVectors(env, 20);
  assert.equal(first.embedded, 1);
  assert.equal(first.pruned, 0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes('办公椅需要腰托支撑调节'));
  assert.ok(!sent.join('\n').includes('书桌台灯'));

  // Now add a SENSITIVE peer with the same (topic, type) as mem_solo_c_03:
  // Next sync must prune mem_solo_c_03's vector and make 0 AI calls!
  await captureMemory(f.env, {
    ...baseMem,
    memory_id: 'mem_sens_peer_04',
    topic: 'chair-note',
    summary: '腰椎复查后的座椅高度建议',
    sensitivity: 'sensitive',
    sensitive_authorization_ref: 'auth-sens-peer',
  }, [MEMORY_SCOPE], f.fetcher);

  const second = await syncSemanticVectors(env, 20);
  assert.equal(second.embedded, 0);
  assert.equal(second.pruned, 1);
  assert.equal(sent.length, 1, 'no AI call should be made when only pruning conflicted vectors');
  assert.equal((await vectorIndexStats(f.env.SEARCH_DB, 'fixture')).count, 0);
});

test('plainText checks full unclipped text and constituent fields before 400-char clipping', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  const padding = '陶艺工作室常规记录内容用于测试长度边界检查'.repeat(18); // ~360 chars
  await captureMemory(f.env, {
    memory_id: 'mem_clip_sec_01',
    topic: 'craft-clip',
    type: 'preference',
    summary: padding,
    cues: ['前置提示词补齐长度到边界位置', '边界后紧跟password秘密令牌不能泄漏'],
    agent: 'test',
    session_ref: 'sess-clip',
    source_refs: ['clip:1'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-clip',
  }, [MEMORY_SCOPE], f.fetcher);

  // Also test a secret straddling char 400 inside a single long summary (no cues)
  const straddleSummary = '清'.repeat(383) + 'password秘密令牌';
  await captureMemory(f.env, {
    memory_id: 'mem_clip_sec_02',
    topic: 'craft-clip-2',
    type: 'preference',
    summary: straddleSummary,
    agent: 'test',
    session_ref: 'sess-clip',
    source_refs: ['clip:2'],
    evidence: 'user_statement',
    stance: 'confirmed',
    occurred_at: when,
    valid_from: when,
    authorization_ref: 'auth-clip',
  }, [MEMORY_SCOPE], f.fetcher);

  let aiCalls = 0;
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(_model: string, input: unknown) {
        aiCalls++;
        const texts = (input as { text: string[] }).text;
        return { data: texts.map(() => deterministicVec(32, 700)) };
      },
    },
  };

  const res = await syncSemanticVectors(env, 20);
  assert.equal(res.embedded, 0);
  assert.equal(res.skipped, 2);
  assert.equal(aiCalls, 0);
});

test('filtered-v1 activity vector policy blocks unscoped queries and user_statement activities even if vector row exists', async t => {
  const f = setupDb();
  t.after(() => f.sql.close());

  const actBase = {
    project: 'glaze-ops',
    project_name: 'Glaze Ops',
    task_id: 'batch-1',
    task_name: 'Batch One',
    occurred_at: when,
    agent: 'test',
    session_ref: 'sess-pol',
    sources: ['pol:1'],
  };
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_pol_user_01',
    kind: 'decision',
    evidence: 'user_statement',
    status: 'completed',
    summary: '用户口述的试烧参数记录',
  }, f.fetcher);
  await appendActivity(f.env, {
    ...actBase,
    event_id: 'act_pol_obs_02',
    task_id: 'batch-2',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '实测完成低温烧成曲线验证',
  }, f.fetcher);

  const vec = deterministicVec(32, 808);
  let embedCalls = 0;
  const env: typeof f.env & SemanticEnv = {
    ...f.env,
    SEMANTIC_LITE: 'enabled',
    SEMANTIC_POLICY: 'filtered-v1',
    AI: {
      async run(model: string, input: unknown) {
        if (model === EMBEDDING_MODEL) {
          embedCalls++;
          const texts = (input as { text: string[] }).text;
          return { data: texts.map(() => vec) };
        }
        return { response: [{ id: 0, score: 0.93 }] };
      },
    },
  };

  // syncSemanticVectors embeds ONLY the observed_action activity (skips user_statement activity)
  const synced = await syncSemanticVectors(env, 20);
  assert.equal(synced.embedded, 1);
  assert.equal((await vectorIndexStats(f.env.SEARCH_DB, 'fixture')).count, 1);

  // Manually inject a stale vector row for the user_statement activity to test recall-time gate
  f.sql.prepare(
    'INSERT INTO semantic_vectors(vault, kind, record_id, topic, record_type, text_hash, model, dims, vector, updated_at) '
    + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('fixture', 'activity', 'act_pol_user_01', 'glaze-ops', 'decision', 'manual', EMBEDDING_MODEL, 32, quantizeInt8(vec), when);

  // Unscoped query: only activity vectors exist -> filtered-v1 makes 0 embedding calls!
  embedCalls = 0;
  const unscoped = await vectorRecallCandidates({
    env,
    query: '窑炉温度测试结果',
    asOf: new Date().toISOString(),
    projects: [],
    excludePaths: new Set(),
    budget: 1024,
  });
  assert.equal(unscoped.hits.length, 0);
  assert.equal(unscoped.calls, 0);
  assert.equal(embedCalls, 0);

  // Scoped query: returns ONLY observed_action (act_pol_obs_02), NEVER user_statement (act_pol_user_01)!
  const scoped = await vectorRecallCandidates({
    env,
    query: '窑炉温度测试结果',
    asOf: new Date().toISOString(),
    projects: ['glaze-ops'],
    excludePaths: new Set(),
    budget: 1024,
  });
  assert.equal(scoped.calls, 1);
  assert.equal(scoped.hits.length, 1);
  assert.equal(scoped.hits[0].hit.id, 'act_pol_obs_02');
});

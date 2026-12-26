// 100% synthetic, privacy-safe bilingual corpus, queries, and deterministic offline
// bge-m3 (1024-d Int8) + bge-reranker-base simulators for OCB v1.1.1 evaluation.
import { activityPath, appendActivity } from '../src/activity.js';
import { captureEpisode, EPISODE_SCOPE } from '../src/chat-archive.js';
import { captureMemory, MEMORY_SCOPE } from '../src/memory.js';
import { EMBEDDING_DIMS, EMBEDDING_MODEL } from '../src/semantic-vectors.js';
import { reranker, type RankInput } from '../src/semantic-lite.js';
import { fixture } from '../test/activity-fixture.js';
import type { RetrievalOptions } from '../src/retrieval.js';

export const FROZEN_CLOCK = '2026-05-01T12:00:00.000Z';

export type BucketId =
  | 'exact-bilingual'
  | 'zh-longtail-edge'
  | 'zero-overlap-structured'
  | 'zero-overlap-raw-notes'
  | 'boundary-hard-negatives';

export interface EvalCase {
  id: string;
  bucket: BucketId;
  description: string;
  request: RetrievalOptions;
  /** Expected target paths (any hit in each group satisfies that evidence group; flat for single-target cases). */
  expectedPaths: string[];
  /** Additional acceptable/relevant paths for Precision@5 & FPR calculation. */
  acceptablePaths?: string[];
  /** Paths that MUST NEVER appear in matches or supplement (mirrors, sensitive, superseded, unsynced). */
  forbiddenPaths?: string[];
  /** Whether this is a pure negative/exclusion safety test (expectedPaths is empty). */
  negativeOnly?: boolean;
  /** Optional diagnostic tag explaining the v1.1.1 boundary probed by this case. */
  boundaryTag?: string;
}

export interface CorpusBuildResult {
  fixture: ReturnType<typeof fixture>;
  counts: {
    userNotes: number;
    mirrorNotes: number;
    memories: number;
    activities: number;
    episodes: number;
  };
  mirrorPaths: string[];
  ineligibleVectorIds: string[];
}

function seedNote(
  sql: ReturnType<typeof fixture>['sql'],
  path: string,
  content: string,
  modified = '2026-03-10T08:00:00.000Z',
  indexedAt = '2026-04-20T00:00:00.000Z',
) {
  sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(
    path,
    content,
    content.toLowerCase(),
    Buffer.byteLength(content),
    modified,
    'etag-v11-eval',
    indexedAt,
    'v11-eval-gen',
  );
}

export async function buildSyntheticCorpus(): Promise<CorpusBuildResult> {
  const f = fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  f.sql.prepare("INSERT INTO index_meta VALUES('last_full_scan_at',?)").run('2026-05-01T11:55:00.000Z');
  f.sql.prepare("INSERT INTO index_meta VALUES('sync_state',?)").run(
    JSON.stringify({ complete: true, generation: 'v11-eval-gen' }),
  );

  let userNotes = 0;
  const addNote = (path: string, content: string, modified?: string) => {
    seedNote(f.sql, path, content, modified);
    userNotes++;
  };

  // 1. Background filler notes (~150 notes) for realistic IDF, FTS5 pruning, and candidate limits.
  const baseMs = Date.parse('2025-07-01T08:00:00.000Z');
  const fillerTopics = [
    '日常工作周报与任务拆分，回顾系统优化和文档整理进度。',
    '周末散步随笔与城市观察，记录街区咖啡店和阅读计划。',
    '学习笔记汇总：整理读书摘录、概念卡片与思考清单。',
    '项目例会备忘：同步版本节奏、测试清单与交付里程碑。',
    '旅行杂记与路线备忘，关注交通衔接和住宿预算安排。',
    '技术研究草稿：比较缓存策略、数据索引与查询耗时。',
  ];
  for (let i = 0; i < 144; i++) {
    const mod = new Date(baseMs + i * 36 * 3600_000).toISOString();
    const body = `${fillerTopics[i % fillerTopics.length]} 编号 synth-${String(i).padStart(3, '0')}，保持节奏平稳。`;
    addNote(`diary/bg-${String(i).padStart(3, '0')}.md`, body, mod);
  }

  // 2. Lexical-trap distractor notes (high lexical overlap with common query words, wrong semantics!)
  for (let i = 0; i < 14; i++) {
    addNote(
      `diary/distractor-trip-${String(i).padStart(2, '0')}.md`,
      `日本自由行攻略转载 ${i}：行程安排紧锣密鼓，每天打卡七个景点，安排交通和节奏对比清单。`,
      new Date(Date.parse('2026-02-01T08:00:00.000Z') + i * 86400_000).toISOString(),
    );
  }
  for (let i = 0; i < 10; i++) {
    addNote(
      `diary/distractor-kiln-${String(i).padStart(2, '0')}.md`,
      `陶艺烧窑温度杂谈 ${i}：不同釉料在高温电炉里的变化现象汇总，仅作资料摘抄。`,
      new Date(Date.parse('2026-02-15T08:00:00.000Z') + i * 86400_000).toISOString(),
    );
  }

  // 3. Target raw user notes — Bucket 1 & Bucket 2 (exact, bilingual, CJK edge, punctuation, CRLF, fullwidth)
  const targetNotes: Array<{ path: string; content: string; modified: string }> = [
    {
      path: 'travel/202505-松岛骑行手记.md',
      content: '2025年5月松岛环海骑行路线与海风摄影记录，避开午后烈日，沿海岸线慢骑三十公里。',
      modified: '2025-05-18T09:00:00.000Z',
    },
    {
      path: 'craft/青瓷釉面开片笔记.md',
      content: '青瓷冰裂纹釉面配方实验：草木灰与钾长石比例控制、素烧升温曲线与出窑自然降温。',
      modified: '2025-09-12T10:00:00.000Z',
    },
    {
      path: 'work/分布式缓存失效复盘.md',
      content: '分布式缓存雪崩排查复盘：热点 Key 同时过期叠加互斥锁竞争，最终改为逻辑过期加随机抖动。',
      modified: '2026-01-22T14:00:00.000Z',
    },
    {
      path: 'reading/深海声呐与仿生算法.md',
      content: '深海声呐脉冲压缩与海豚回声定位的信号处理类比：宽带啁啾信号在低信噪比下的匹配滤波优势。',
      modified: '2026-02-04T11:00:00.000Z',
    },
    {
      path: 'notes/短词索引-茶艺.md',
      content: '单字茶记录：武夷岩茶中足焙火，山泉水九十五度高冲激香。',
      modified: '2026-02-11T09:00:00.000Z',
    },
    {
      path: 'notes/混排单字-AI猫.md',
      content: '周末用 AI 生成了一组橘猫插画，测试提示词风格稳定性。',
      modified: '2026-02-13T09:00:00.000Z',
    },
    {
      path: 'notes/硬件-4K显示器评测.md',
      content: '4K显示器色彩校准记录：开启 HiDPI 缩放后文字边缘锐利无彩边。',
      modified: '2026-02-15T09:00:00.000Z',
    },
    {
      path: 'notes/版本兼容-v2.4-cpp.md',
      content: 'C++ 编译器升级到 v2.4 工具链后，ABI 符号兼容与零拷贝二进制解析器通过回归压测。',
      modified: '2026-02-19T16:00:00.000Z',
    },
    {
      path: 'notes/全角符号-nebulasync.md',
      content: '全角兼容测试：ＮＥＢＵＬＡＳＹＮＣ 在 Phase 3 完成连接稳定性与断线重连验收。',
      modified: '2026-02-24T12:00:00.000Z',
    },
    {
      path: 'notes/长文尾行证据.md',
      content: '普通前置背景行用于填充偏移。\r\n'.repeat(350) + 'cobaltprism 晚间离线回归基准全部通过。\r\n',
      modified: '2026-03-01T20:00:00.000Z',
    },
    {
      path: 'Agent共享/我的读书清单.md',
      content: '用户自建笔记（非镜像路径）：书单包含《山海地理志》与《光学镜头设计原理》amberfolio。',
      modified: '2026-03-04T10:00:00.000Z',
    },
    {
      path: 'work/2026-03-压测报告.md',
      content: '三月里程碑总结：quartzbench 延迟压测 P95 稳定在 42 毫秒以内。',
      modified: '2026-03-18T10:00:00.000Z',
    },
    {
      path: 'work/2026-04-压测报告.md',
      content: '四月复盘：quartzbench 线上灰度扩容后吞吐翻倍。',
      modified: '2026-04-18T10:00:00.000Z',
    },
    {
      path: 'craft/柴烧龙窑记录.md',
      content: '柴烧龙窑装窑顺序：匣钵摆放在火膛后方，松木投柴节奏保持还原焰稳定。',
      modified: '2026-03-22T15:00:00.000Z',
    },
    // Bucket 4: Zero-lexical-overlap raw user notes (NOT embedded in semantic_vectors by v1.1.1 design!)
    {
      path: 'diary/2026-01-海边断网周末.md',
      content: '周六把手机调成飞行模式，在礁石滩听了整天潮汐声，只带了一本纸质诗集和保温壶。',
      modified: '2026-01-17T18:00:00.000Z',
    },
    {
      path: 'learning/机械表擒纵结构笔记.md',
      content: '瑞士杠杆式擒纵叉通过摆轮游丝周期性锁紧与释放发条扭矩，决定走时等时性。',
      modified: '2026-01-25T15:00:00.000Z',
    },
    {
      path: 'cooking/酸种面包发酵日志.md',
      content: '天然酵种喂养比例 1:2:2，室温二十四度折叠四次后冷藏延缓产酸，烘烤前蒸汽喷雾出耳。',
      modified: '2026-02-08T08:30:00.000Z',
    },
    {
      path: 'finance/定投再平衡纪律.md',
      content: '每季度末检查股债比例偏离超过五个百分点时执行机械调仓，不预测宏观拐点。',
      modified: '2026-02-14T11:00:00.000Z',
    },
    {
      path: 'garden/阳台无花果越冬记录.md',
      content: '霜降前剪去未木质化嫩梢，盆土控水并套双层无纺布罩防止冻伤根系。',
      modified: '2026-02-20T09:00:00.000Z',
    },
    {
      path: 'music/黑胶唱针针压校准.md',
      content: '用电子针压秤把动磁唱头配重调到一点八克，再调节抗滑旋钮消除内圈失真。',
      modified: '2026-03-06T21:00:00.000Z',
    },
  ];
  for (const n of targetNotes) addNote(n.path, n.content, n.modified);

  // 4. Mirror notes (MUST be excluded from notes & notes_fts!)
  const mirrorPaths = [
    'Agent共享/最近动态.md',
    'Agent共享/活动记录/2026/act_mirror_trap.md',
    'Agent共享/个人记忆/事件/mem_mirror_trap.md',
    'Agent共享/个人记忆/主题/topic_mirror_trap.md',
    'Agent共享/项目/demo_mirror_trap.md',
    'Agent共享/Chat Archive/2026/02/conv_mirror.md',
    'Agent共享/Episodes/2026/02/ep_mirror.md',
    'Agent共享/Evidence/2026/02/ev_mirror.md',
  ];
  for (const p of mirrorPaths) {
    seedNote(
      f.sql,
      p,
      '镜像副本陷阱 mirrorcanary 松岛骑行手记 quartzbench amberfolio 炭焙乌龙茶 异步书面提案。',
      '2026-04-01T00:00:00.000Z',
    );
  }

  // 5. Personal Memories (via real captureMemory)
  const memBase = {
    agent: 'eval-synth',
    session_ref: 'sess-v11-eval',
    source_refs: ['synth:memory'],
    evidence: 'user_statement' as const,
    stance: 'confirmed' as const,
    occurred_at: '2026-02-01T10:00:00.000Z',
    valid_from: '2026-02-01T10:00:00.000Z',
    authorization_ref: 'auth-v11-eval',
  };

  let memories = 0;
  const addMemory = async (m: Parameters<typeof captureMemory>[1]) => {
    await captureMemory(f.env, m, [MEMORY_SCOPE], f.fetcher);
    memories++;
  };

  // Eligible active memories
  await addMemory({
    ...memBase,
    memory_id: 'mem_kyoto_pace',
    topic: 'travel-rhythm',
    type: 'preference',
    summary: '京都慢游每天最多安排两个核心去处',
    context: '实测超过三个点会太赶，留出下午发呆散步的空档',
    cues: ['慢节奏出行', '行程留白'],
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_coffee_old',
    topic: 'morning-drink',
    type: 'preference',
    summary: '清晨习惯喝深烘美式黑咖啡提神',
    occurred_at: '2025-11-01T08:00:00.000Z',
    valid_from: '2025-11-01T08:00:00.000Z',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_tea_oolong',
    topic: 'morning-drink',
    type: 'preference',
    summary: '清晨改为冲泡炭焙乌龙茶提神',
    supersedes: 'mem_coffee_old',
    occurred_at: '2026-03-01T08:00:00.000Z',
    valid_from: '2026-03-01T08:00:00.000Z',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_work_async',
    topic: 'team-collab',
    type: 'decision',
    summary: '跨时区协作优先使用异步书面提案，减少同步例会',
    cues: ['异步沟通', '书面提案'],
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_ai_review',
    topic: 'engineering-review',
    type: 'decision',
    summary: '自动化静态检查通过后仍须保留人工架构复核',
    context: '静态工具难以识别跨模块业务不变量',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_desk_ergo',
    topic: 'workspace-setup',
    type: 'preference',
    summary: '午后站立办公两小时并把显示器抬高至平视角度',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_reading_paper',
    topic: 'reading-habit',
    type: 'preference',
    summary: '深度技术专著优先纸质版手写批注，碎片资讯用电子墨水屏',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_sleep_light',
    topic: 'evening-routine',
    type: 'preference',
    summary: '睡前一小时关闭顶灯改用暖色落地灯并停止看蓝光屏幕',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_focus_block',
    topic: 'time-management',
    type: 'decision',
    summary: '上午九点到十一点半固定为无打扰深度编码时段',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_photo_prime',
    topic: 'camera-gear',
    type: 'preference',
    summary: '街拍只带一台定焦微单，避免背负变焦大三元镜头的重量',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_note_atomic',
    topic: 'knowledge-workflow',
    type: 'decision',
    summary: '长期卡片笔记坚持单主题原子化并附上原始出处链接',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_lang_shadow',
    topic: 'language-study',
    type: 'preference',
    summary: '外语听力练习采用每天二十分钟跟读播客而不是死背词表',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_run_zone2',
    topic: 'endurance-training',
    type: 'preference',
    summary: '耐力跑训练把心率控制在二区慢跑区间，不盲目冲配速',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_short_query_target',
    topic: 'ink-pen',
    type: 'preference',
    summary: '钢笔日用首选极细笔尖搭配防水碳素墨水',
  });
  // Boundary memories: vector cosine threshold, reranker cutoff cliff, low-margin pair, >180-char summary, context-only clue
  await addMemory({
    ...memBase,
    memory_id: 'mem_boundary_lowsim',
    topic: 'ceramic-clay',
    type: 'preference',
    summary: '拉坯泥料选用含铁量适中的粗颗粒陶土以增强柴烧质感',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_boundary_rerank',
    topic: 'coffee-water',
    type: 'preference',
    summary: '手冲冲煮用水保持低矿物质软水以突出花果酸质',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_low_margin_winter',
    topic: 'sleep-bag-winter',
    type: 'preference',
    summary: '冬季高海拔山野露营选用零下十度温标鹅绒睡袋保暖',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_low_margin_summer',
    topic: 'sleep-bag-summer',
    type: 'preference',
    summary: '盛夏低海拔轻装徒步改用透气抓绒内胆睡袋减重',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_long_summary',
    topic: 'arch-migration',
    type: 'decision',
    summary:
      '为了保证分布式异步消息队列在流量突发场景下依然维持稳定低延迟，我们决定将原本单表轮询的调度任务彻底拆分为按租户哈希分区的独立消费批次，并针对死信重试链路引入指数退避与自动熔断保护，同时把每次批处理的上限严格控制在五十条以内，避免数据库写事务锁表时间过长导致上游网关接口大面积超时，另外在每个分片消费节点补充背压水位告警与幂等去重校验表，该整套方案已经在灰度集群连续稳定观察十四天无异常波动。',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_context_only_clue',
    topic: 'compute-plan',
    type: 'decision',
    summary: '本地硬件采购方案已定稿',
    context: '经过成本对比，最终决定自建静音迷你主机替代按月租用云端算力以降低年度支出',
  });

  // Ineligible / exclusion memories (MUST NOT enter semantic_vectors or leak)
  await addMemory({
    ...memBase,
    memory_id: 'mem_expired_expo',
    topic: 'seasonal-plan',
    type: 'working_state',
    summary: '冬季陶艺特展参观预约计划',
    occurred_at: '2025-12-01T00:00:00.000Z',
    valid_from: '2025-12-01T00:00:00.000Z',
    valid_until: '2026-01-15T00:00:00.000Z',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_sensitive_med',
    topic: 'annual-checkup',
    type: 'working_state',
    summary: '年度体检血压与血脂复查追踪指标',
    sensitivity: 'sensitive',
    sensitive_authorization_ref: 'auth-sens',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_third_party',
    topic: 'vendor-feedback',
    type: 'working_state',
    summary: '外部咨询顾问对交付排期的口头评价',
    sensitivity: 'third_party',
    sensitive_authorization_ref: 'auth-tp',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_unsynced_draft',
    topic: 'studio-draft',
    type: 'working_state',
    summary: '尚未同步到库房的排风管道静音改造草稿',
  });
  f.sql.prepare("UPDATE personal_memory SET vault_synced=0 WHERE memory_id='mem_unsynced_draft'").run();
  await addMemory({
    ...memBase,
    memory_id: 'mem_conflict_a',
    topic: 'editor-theme',
    type: 'preference',
    summary: '代码编辑器界面偏好高对比度浅色纸感主题',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_conflict_b',
    topic: 'editor-theme',
    type: 'preference',
    summary: '代码编辑器界面偏好低饱和度深灰夜间主题',
  });
  await addMemory({
    ...memBase,
    memory_id: 'mem_pii_blocked',
    topic: 'backup-contact',
    type: 'working_state',
    summary: '应急联系号码 139 0000 4321 仅限离线保存',
  });

  // 6. Shared Activities (via real appendActivity)
  let activities = 0;
  const addActivity = async (a: Parameters<typeof appendActivity>[1]) => {
    await appendActivity(f.env, a, f.fetcher);
    activities++;
  };
  const actBase = {
    agent: 'eval-synth',
    session_ref: 'sess-v11-eval',
    sources: ['synth:activity'],
  };

  // Multi-ID same-subject project: obsidian-context-bridge (OCB) + legacy shared-context
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_legacy_01',
    project: 'shared-context',
    project_name: 'Obsidian Context Bridge',
    task_id: 'legacy-sync',
    task_name: 'Legacy Sync',
    occurred_at: '2025-12-10T10:00:00.000Z',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '早期版本完成了双向同步冲突检测原型验证',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_fts',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'fts-prefilter',
    task_name: 'FTS5 Prefilter',
    occurred_at: '2026-04-02T10:00:00.000Z',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '完成了笔记 FTS5 预筛索引与零损失一致性回归验证',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_vec',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'vector-store',
    task_name: 'Semantic Vector Store',
    occurred_at: '2026-04-05T10:00:00.000Z',
    kind: 'decision',
    evidence: 'observed_action',
    status: 'completed',
    summary: '采用 bge-m3 1024 维 Int8 对称量化方案存储结构化语义向量',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_user_stmt',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'rerank-scope',
    task_name: 'Rerank Policy',
    occurred_at: '2026-04-06T10:00:00.000Z',
    kind: 'decision',
    evidence: 'user_statement',
    status: 'completed',
    summary: '口头确认向量索引默认排除原始日记仅限结构化摘要',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_superseded_old',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'quant-choice',
    task_name: 'Vector Storage Choice',
    occurred_at: '2026-03-20T10:00:00.000Z',
    kind: 'decision',
    evidence: 'observed_action',
    status: 'completed',
    summary: '初始方案拟采用全库浮点向量检索并存放未压缩张量',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_superseded_new',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'quant-choice',
    task_name: 'Vector Storage Choice',
    occurred_at: '2026-04-08T10:00:00.000Z',
    kind: 'correction',
    evidence: 'observed_action',
    status: 'completed',
    supersedes: 'act_ocb_superseded_old',
    summary: '纠偏改为仅对结构化记录执行 Int8 量化向量召回',
  });
  // Earlier task event test (same project + task_id)
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_task_v1',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'release-gate',
    task_name: 'Release Gate',
    occurred_at: '2026-04-10T10:00:00.000Z',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '冷启动延迟压测实测 p95 为 180 毫秒且零超时',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_ocb_task_v2',
    project: 'obsidian-context-bridge',
    project_name: 'Obsidian Context Bridge',
    task_id: 'release-gate',
    task_name: 'Release Gate',
    occurred_at: '2026-04-14T10:00:00.000Z',
    kind: 'progress',
    evidence: 'observed_action',
    status: 'completed',
    summary: '更新发布清单并归档版本验收文档',
  });

  // Kiln Telemetry project (scoped vs unscoped activity vector recall)
  await addActivity({
    ...actBase,
    event_id: 'act_kiln_curve',
    project: 'kiln-telemetry',
    project_name: 'Kiln Telemetry',
    task_id: 'bisque-curve',
    task_name: 'Bisque Curve',
    occurred_at: '2026-03-15T10:00:00.000Z',
    kind: 'decision',
    evidence: 'observed_action',
    status: 'completed',
    summary: '电炉素烧阶段改为每小时升温六十度并在六百度保温四十分钟',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_kiln_sensor',
    project: 'kiln-telemetry',
    project_name: 'Kiln Telemetry',
    task_id: 'probe-placement',
    task_name: 'Probe Placement',
    occurred_at: '2026-03-18T10:00:00.000Z',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '将热电偶探头从炉顶迁移至中层搁板旁以消除温差漂移',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_kiln_discussion',
    project: 'kiln-telemetry',
    project_name: 'Kiln Telemetry',
    task_id: 'brick-quote',
    task_name: 'Brick Quote',
    occurred_at: '2026-03-19T10:00:00.000Z',
    kind: 'discussion',
    evidence: 'observed_action',
    status: 'discussed',
    summary: '讨论不同耐火砖供应商的报价区间与交货周期',
  });
  await addActivity({
    ...actBase,
    event_id: 'act_kiln_unsynced',
    project: 'kiln-telemetry',
    project_name: 'Kiln Telemetry',
    task_id: 'fan-draft',
    task_name: 'Fan Draft',
    occurred_at: '2026-03-20T10:00:00.000Z',
    kind: 'progress',
    evidence: 'observed_action',
    status: 'in_progress',
    summary: '尚未同步的排气扇风道测速草稿',
  });
  f.sql.prepare("UPDATE shared_activity SET vault_synced=0 WHERE event_id='act_kiln_unsynced'").run();

  // Candidate truncation stress project: 24 noisy activities + 1 late exact target
  for (let i = 0; i < 24; i++) {
    await addActivity({
      ...actBase,
      event_id: `act_logpipe_noise_${String(i).padStart(2, '0')}`,
      project: 'log-pipeline',
      project_name: 'Log Pipeline',
      task_id: `noise-task-${i}`,
      task_name: 'Pipeline Metrics Telemetry',
      occurred_at: new Date(Date.parse('2026-03-01T00:00:00.000Z') + i * 3600_000).toISOString(),
      kind: 'progress',
      evidence: 'observed_action',
      status: 'in_progress',
      summary: `流水线吞吐监控巡检记录 ${i}：检查日志采集队列水位与背压指标。`,
    });
  }
  await addActivity({
    ...actBase,
    event_id: 'act_logpipe_target_99',
    project: 'log-pipeline',
    project_name: 'Log Pipeline',
    task_id: 'backpressure-fix',
    task_name: 'Backpressure Fix',
    occurred_at: '2026-04-12T10:00:00.000Z',
    kind: 'result',
    evidence: 'observed_action',
    status: 'completed',
    summary: '流水线背压根因定位：环形缓冲区批量刷盘阈值设为 4MB 后抖动清零。',
  });

  // 7. Episodes (via real captureEpisode)
  let episodes = 0;
  const addEpisode = async (ep: Parameters<typeof captureEpisode>[1]) => {
    await captureEpisode(f.env, ep, [EPISODE_SCOPE], f.fetcher);
    episodes++;
  };

  await addEpisode({
    capture_id: 'cap_ep_alpine_01',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_alpine_01',
      source: { platform: 'chatgpt', conversation_id: 'conv-alpine-01', message_range: 'm1-m4' },
      occurred_at: '2026-02-12T10:00:00.000Z',
      evidence_type: 'user_statement',
      content: '秋末垭口阵风七级但双侧风绳拉紧后外帐依然稳固。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_alpine_tent',
      title: '高山草甸单杆帐篷防风实测',
      period: { start: '2026-02-11', end: '2026-02-12' },
      status: 'resolved',
      context: '秋末垭口阵风很强，但双门风绳斜拉后外帐没有塌陷',
      events: ['完成两小时山脊负重徒步与夜间抗风测试'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_alpine_01'],
      tags: ['outdoor', 'camping'],
    },
  });

  await addEpisode({
    capture_id: 'cap_ep_pottery_02',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_pottery_02',
      source: { platform: 'chatgpt', conversation_id: 'conv-pottery-02', message_range: 'm1-m3' },
      occurred_at: '2026-02-20T10:00:00.000Z',
      evidence_type: 'user_statement',
      content: '观察自然落灰在高温下熔融成橄榄绿玻璃釉层。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_kyoto_pottery',
      title: '宇治古窑柴烧开窑见学',
      period: { start: '2026-02-19', end: '2026-02-20' },
      status: 'resolved',
      context: '现场观察松木灰落灰釉在高温区的自然流动轨迹与坯体收缩',
      events: ['跟随窑主记录火前与火后器物色差'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_pottery_02'],
      tags: ['ceramics', 'travel'],
    },
  });

  await addEpisode({
    capture_id: 'cap_ep_darkroom_03',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_darkroom_03',
      source: { platform: 'chatgpt', conversation_id: 'conv-darkroom-03', message_range: 'm1-m3' },
      occurred_at: '2026-03-08T10:00:00.000Z',
      evidence_type: 'user_statement',
      content: '通过分段试条锁定黑白相纸高光细节曝光时间。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_darkroom_print',
      title: '暗房黑白胶片银盐放大初体验',
      period: { start: '2026-03-07', end: '2026-03-08' },
      status: 'resolved',
      context: '红灯环境下用试条确定反差滤镜号数并手工遮挡局部压暗天空',
      events: ['完成三张八乘十寸巴莱塔相纸手工显影定影'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_darkroom_03'],
      tags: ['photography'],
    },
  });

  await addEpisode({
    capture_id: 'cap_ep_sailing_04',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_sailing_04',
      source: { platform: 'chatgpt', conversation_id: 'conv-sailing-04', message_range: 'm1-m2' },
      occurred_at: '2026-03-25T10:00:00.000Z',
      evidence_type: 'user_statement',
      content: '阵风来袭时果断松开主帆缭绳避免船身压舷进水。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_sailing_gust',
      title: '海湾逆风换舷操控复盘',
      period: { start: '2026-03-24', end: '2026-03-25' },
      status: 'resolved',
      context: '侧风阵风突增时及时泄风稳住龙骨倾角并顺畅完成抢风转向',
      events: ['练习六次迎风换舷与压舷配重协作'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_sailing_04'],
      tags: ['sailing'],
    },
  });

  // Episode with generic title & rich context -> vector finds it via context, reranker starves on title-only!
  await addEpisode({
    capture_id: 'cap_ep_stove_05',
    revision: 1,
    evidence: [{
      evidence_id: 'ev_ep_stove_05',
      source: { platform: 'chatgpt', conversation_id: 'conv-stove-05', message_range: 'm1-m2' },
      occurred_at: '2026-03-28T10:00:00.000Z',
      evidence_type: 'user_statement',
      content: '低温风口用钛合金酒精炉加挡风板六分钟烧开五百毫升山泉。',
      confidence: 'explicit',
    }],
    episode: {
      episode_id: 'ep_valley_stove',
      title: '周末河谷行随记',
      period: { start: '2026-03-27', end: '2026-03-28' },
      status: 'resolved',
      context: '低温大风山谷实测钛合金酒精炉搭配折叠挡风板煮水非常稳',
      events: ['测试轻量化野外煮水炉具抗风与燃料耗量'],
      thoughts: [],
      emotions: [],
      decisions: [],
      open_questions: [],
      changes: [],
      evidence_refs: ['ev_ep_stove_05'],
      tags: ['camping'],
    },
  });

  const ineligibleVectorIds = [
    'mem_coffee_old',
    'mem_expired_expo',
    'mem_sensitive_med',
    'mem_third_party',
    'mem_unsynced_draft',
    'mem_conflict_a',
    'mem_conflict_b',
    'mem_pii_blocked',
    'act_ocb_user_stmt',
    'act_ocb_superseded_old',
    'act_kiln_discussion',
    'act_kiln_unsynced',
  ];

  return {
    fixture: f,
    counts: {
      userNotes,
      mirrorNotes: mirrorPaths.length,
      memories,
      activities,
      episodes,
    },
    mirrorPaths,
    ineligibleVectorIds,
  };
}

// ============================================================================
// Deterministic, Realistic, Non-Cheating Offline bge-m3 + bge-reranker-base
// ============================================================================

interface ConceptAxis {
  name: string;
  patterns: RegExp[];
  related?: Array<[string, number]>;
}

const CONCEPT_AXES: ConceptAxis[] = [
  { name: 'travel_slow', patterns: [/京都|日本|关西|慢游|景点|留白|观光|sightseeing|itinerary|relaxed|unhurried|travel/i], related: [['photography', 0.22], ['ceramics', 0.15]] },
  { name: 'morning_beverage', patterns: [/清晨|早上|上午|提神|喝|饮品|乌龙|茶|咖啡|coffee|tea|oolong|morning|drink|caffeine|beverage/i], related: [['coffee_brew', 0.35]] },
  { name: 'tea_specific', patterns: [/乌龙|炭焙|岩茶|冲泡|茶叶|oolong|roasted tea/i], related: [['morning_beverage', 0.45]] },
  { name: 'coffee_specific', patterns: [/黑咖啡|美式|深烘|手冲|espresso|americano|pour.?over/i], related: [['morning_beverage', 0.45]] },
  { name: 'coffee_brew', patterns: [/软水|矿物质|花果酸|冲煮|水质|萃取|明亮风味|brewing|soft water|extraction|acidity/i], related: [['coffee_specific', 0.35]] },
  { name: 'async_collab', patterns: [/跨时区|异步|书面提案|同步例会|开会|远程沟通|async|written proposal|time.?zone|meetings|remote/i], related: [['engineering', 0.2]] },
  { name: 'human_review', patterns: [/静态检查|人工.*复核|架构复核|代码审查|人审|把关|自动化.*通过|人手.*把关|automated check|human review|manual review|manual gate|gate/i], related: [['engineering', 0.28]] },
  { name: 'desk_ergo', patterns: [/站立办公|显示器|平视|升降桌|坐姿|办公姿势|standing desk|monitor height|ergonomic|posture/i] },
  { name: 'reading_medium', patterns: [/纸质版|手写批注|电子墨水屏|专著|读书载体|实体书|电纸书|paper book|e.?ink|annotate|deep reading/i] },
  { name: 'sleep_hygiene', patterns: [/睡前|落地灯|蓝光|顶灯|入睡|晚间照明|失眠|bedtime|blue light|warm lamp|wind down|sleep/i] },
  { name: 'deep_work', patterns: [/无打扰|深度编码|上午九点|专注时段|免打扰|写代码时间|deep work|uninterrupted|focus block|coding hours/i], related: [['engineering', 0.2]] },
  { name: 'street_photo', patterns: [/街拍|定焦|微单|变焦|大三元|镜头重量|轻便相机|street photo|prime lens|mirrorless|camera gear/i], related: [['photography', 0.45]] },
  { name: 'photography', patterns: [/摄影|相机|胶片|暗房|相纸|曝光|滤镜|显影|定影|darkroom|silver gelatin|film print|exposure/i], related: [['street_photo', 0.35]] },
  { name: 'atomic_notes', patterns: [/卡片笔记|单主题|原子化|出处链接|知识管理|笔记方法|zettelkasten|atomic note|citation link/i] },
  { name: 'lang_shadow', patterns: [/外语听力|跟读|播客|背词表|口语模仿|语言学习|shadowing|podcast|vocabulary list|listening practice/i] },
  { name: 'zone2_run', patterns: [/耐力跑|心率|脉搏|二区|慢跑|配速|有氧|长跑|zone 2|heart rate|easy pace|endurance|jogging/i] },
  { name: 'fountain_pen', patterns: [/钢笔|极细笔尖|碳素墨水|防水墨|写字笔|书写工具|fountain pen|extra fine|carbon ink/i] },
  { name: 'ceramic_clay', patterns: [/拉坯|泥料|含铁|粗颗粒|陶土|柴烧质感|坯体|clay body|coarse stoneware|throwing|iron content/i], related: [['ceramics', 0.4]] },
  { name: 'ceramics', patterns: [/陶艺|青瓷|釉面|素烧|龙窑|落灰|古窑|烧窑|kiln|glaze|pottery|ceramics|wood.?fir/i], related: [['kiln_ops', 0.4], ['ceramic_clay', 0.35]] },
  { name: 'kiln_ops', patterns: [/电炉|电窑|升温|保温|每小时|热电偶|探头|温差|搁板|firing curve|thermocouple|ramp rate|soak|electric furnace|temperature drift/i], related: [['ceramics', 0.35]] },
  { name: 'camping_wind', patterns: [/高山|草甸|单杆帐篷|防风|阵风|风绳|外帐|露营|避风|shelter|windproof|tent|camping|alpine/i], related: [['sleep_gear', 0.3]] },
  { name: 'sleep_gear', patterns: [/睡袋|睡具|温标|鹅绒|羽绒|抓绒内胆|露营过夜|保暖装备|防寒|sleeping bag|down bag|liner|temperature rating/i], related: [['camping_wind', 0.3]] },
  { name: 'winter_cold', patterns: [/冬季|严寒|零下|下雪|高海拔|保暖|御寒|防寒|winter|subzero|cold weather|freezing/i] },
  { name: 'summer_light', patterns: [/盛夏|夏季|低海拔|透气|轻装|减重|炎热|summer|warm weather|ultralight|breathable/i] },
  { name: 'sailing', patterns: [/海湾|逆风|换舷|主帆|缭绳|倾角|抢风|帆船|风帆|sailing|tacking|mainsheet|gust|upwind|boat/i] },
  { name: 'camp_stove', patterns: [/酒精炉|钛合金|挡风板|煮水|炉具|燃料|camp stove|alcohol burner|windscreen|boil water/i], related: [['camping_wind', 0.25]] },
  { name: 'engineering', patterns: [/分布式|缓存|雪崩|压测|延迟|吞吐|解析器|工具链|队列|分片|熔断|背压|pipeline|latency|cache|queue|backpressure|ci\/cd/i] },
  { name: 'ocb_retrieval', patterns: [/fts5|预筛|bge.?m3|int8|对称量化|结构化语义向量|向量召回|obsidian.?context.?bridge|ocb|语义向量|重排/i], related: [['engineering', 0.3]] },
  { name: 'compute_hardware', patterns: [/硬件采购|静音.*主机|迷你主机|云端算力|自建算力|服务器成本|mini pc|local hardware|cloud compute/i] },
  { name: 'coastal_offline', patterns: [/飞行模式|礁石滩|潮汐|断网|远离.*屏幕|海岸放松|offline|coastal|waves|unplugged/i] },
  { name: 'watchmaking', patterns: [/擒纵|摆轮|游丝|发条|走时|机械表|钟表|escapement|balance wheel|mainspring|horology/i] },
  { name: 'sourdough', patterns: [/酸种|酵种|折叠|产酸|蒸汽|欧式主食|无干酵母|面包发酵|sourdough|starter|crust|fermentation/i] },
  { name: 'portfolio_rebal', patterns: [/定投|再平衡|股债|调仓|资产配置|漂移|rebalance|allocation|equity bond/i] },
  { name: 'fig_winter', patterns: [/无花果|霜降|无纺布|冻伤|根系|盆栽果树|越冬|fig tree|frost|overwinter/i] },
  { name: 'vinyl_calib', patterns: [/黑胶|唱针|针压|唱头|抗滑|内圈失真|唱片机|破音|vinyl|tracking force|cartridge|anti.?skate/i] },
  { name: 'sensitive_health', patterns: [/体检|血压|血脂|复查|病历|健康|medical|checkup|blood pressure/i] },
];

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function unitGaussianVec(dims: number, seed: number): Float64Array {
  const rng = mulberry32(seed);
  const v = new Float64Array(dims);
  let sumSq = 0;
  for (let i = 0; i < dims; i++) {
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    const g = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    v[i] = g;
    sumSq += g * g;
  }
  const inv = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < dims; i++) v[i] *= inv;
  return v;
}

// Precompute deterministic 1024-d basis vectors for each semantic axis (once per process).
const AXIS_INDEX = new Map(CONCEPT_AXES.map((a, idx) => [a.name, idx]));
const AXIS_BASIS: Float64Array[] = CONCEPT_AXES.map((a, idx) =>
  unitGaussianVec(EMBEDDING_DIMS, 0x51a70001 + idx * 977 + (hashString(a.name) & 0xffff)),
);

function extractConceptActivations(text: string): Map<string, number> {
  const norm = text.normalize('NFKC').toLowerCase();
  const scores = new Map<string, number>();
  for (const axis of CONCEPT_AXES) {
    let hits = 0;
    for (const pat of axis.patterns) {
      const globalPat = new RegExp(pat.source, pat.flags.includes('g') ? pat.flags : `${pat.flags}g`);
      const matches = norm.match(globalPat);
      if (matches) hits += Math.min(3, matches.length);
    }
    if (hits > 0) {
      const base = 1 + 0.35 * (hits - 1);
      scores.set(axis.name, (scores.get(axis.name) ?? 0) + base);
      if (axis.related) {
        for (const [relName, weight] of axis.related) {
          scores.set(relName, (scores.get(relName) ?? 0) + base * weight);
        }
      }
    }
  }
  return scores;
}

function charBigramsAndWords(text: string): Set<string> {
  const norm = text.normalize('NFKC').toLowerCase();
  const out = new Set<string>();
  for (const m of norm.matchAll(/[a-z0-9]{2,}/g)) out.add(`w:${m[0]}`);
  for (const m of norm.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const chars = [...m[0]];
    for (let i = 0; i < chars.length - 1; i++) out.add(`h:${chars[i]}${chars[i + 1]}`);
  }
  return out;
}

/**
 * Deterministic 1024-d bge-m3 simulator.
 * Combines concept-axis activations + surface n-gram hash projection + realistic text-specific noise.
 * Completely blind to query/doc roles and ground-truth labels.
 */
export function simulateBgeM3Embedding(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMS);
  const activations = extractConceptActivations(text);

  // 1. Semantic concept subspace (~0.68 weight when concepts fire -> realistic spread across 0.40..0.75)
  for (const [axisName, weight] of activations.entries()) {
    const idx = AXIS_INDEX.get(axisName);
    if (idx === undefined) continue;
    const basis = AXIS_BASIS[idx];
    for (let d = 0; d < EMBEDDING_DIMS; d++) vec[d] += basis[d] * weight;
  }

  // Normalize concept part if present so surface & noise ratios stay well-calibrated
  let conceptNorm = 0;
  for (let d = 0; d < EMBEDDING_DIMS; d++) conceptNorm += vec[d] * vec[d];
  conceptNorm = Math.sqrt(conceptNorm);
  if (conceptNorm > 0) {
    // Realistic bge-m3 semantic energy: multi-facet texts align slightly stronger (~0.77) than single-facet (~0.71)
    const facetBoost = Math.min(0.06, Math.max(0, (activations.size - 1) * 0.025));
    const scale = (0.71 + facetBoost) / conceptNorm;
    for (let d = 0; d < EMBEDDING_DIMS; d++) vec[d] *= scale;
  }

  // 2. Surface lexical n-gram projection (~0.45 weight — models real bge-m3 surface lexical affinity)
  const grams = [...charBigramsAndWords(text)];
  if (grams.length > 0) {
    const surf = new Float64Array(EMBEDDING_DIMS);
    for (const g of grams) {
      const h = hashString(g);
      // Sparse random projection across 8 dims per gram
      for (let k = 0; k < 8; k++) {
        const dim = (h + k * 2654435761) % EMBEDDING_DIMS;
        const sign = ((h >>> (k + 8)) & 1) ? 1 : -1;
        surf[dim] += sign;
      }
    }
    let sNorm = 0;
    for (let d = 0; d < EMBEDDING_DIMS; d++) sNorm += surf[d] * surf[d];
    sNorm = Math.sqrt(sNorm);
    if (sNorm > 0) {
      const sWeight = conceptNorm > 0 ? 0.45 : 0.85;
      for (let d = 0; d < EMBEDDING_DIMS; d++) vec[d] += (surf[d] / sNorm) * sWeight;
    }
  }

  // 3. Deterministic text-specific residual noise (~0.44 weight — realistic cross-lingual & paraphrase variance)
  const residual = unitGaussianVec(EMBEDDING_DIMS, hashString(text) ^ 0x9e3779b9);
  const rWeight = conceptNorm > 0 ? 0.44 : 0.52;
  for (let d = 0; d < EMBEDDING_DIMS; d++) vec[d] += residual[d] * rWeight;

  // Final L2 normalization
  let norm = 0;
  for (let d = 0; d < EMBEDDING_DIMS; d++) norm += vec[d] * vec[d];
  norm = Math.sqrt(norm) || 1;
  const out = new Array<number>(EMBEDDING_DIMS);
  for (let d = 0; d < EMBEDDING_DIMS; d++) out[d] = vec[d] / norm;
  return out;
}

/**
 * Deterministic realistic bge-reranker-base cross-encoder simulator.
 * Sees ONLY (query, candidateSummary) — identical to src/semantic-lite.ts.
 * Models:
 *  - Semantic concept alignment
 *  - Surface lexical overlap bias (can create hard-negative lexical traps!)
 *  - Contrast/polarity penalties (winter vs summer, old vs new)
 *  - Terse/vague summary calibration penalty (exposes summary-only blindness!)
 *  - Boundary score calibration (genuine borderline pairs around 0.40-0.55)
 */
export function simulateBgeRerankerScore(query: string, candidateSummary: string): number {
  const qAxes = extractConceptActivations(query);
  const cAxes = extractConceptActivations(candidateSummary);

  // Concept cosine alignment in activation space
  let dot = 0;
  let qNorm = 0;
  let cNorm = 0;
  const sharedAxes: string[] = [];
  for (const [k, v] of qAxes) {
    qNorm += v * v;
    const cv = cAxes.get(k) ?? 0;
    if (cv > 0) {
      dot += v * cv;
      sharedAxes.push(k);
    }
  }
  for (const [, v] of cAxes) cNorm += v * v;
  const conceptAlign = qNorm > 0 && cNorm > 0 ? dot / Math.sqrt(qNorm * cNorm) : 0;

  // Surface lexical overlap (Jaccard-ish recall of query grams)
  const qGrams = charBigramsAndWords(query);
  const cGrams = charBigramsAndWords(candidateSummary);
  let gramHits = 0;
  for (const g of qGrams) if (cGrams.has(g)) gramHits++;
  const lexicalRecall = qGrams.size > 0 ? gramHits / Math.min(6, qGrams.size) : 0;

  // Polarity / season / beverage conflict penalty (realistic cross-encoder fine-grained discrimination)
  let conflictPenalty = 0;
  if ((qAxes.has('winter_cold') && cAxes.has('summer_light')) || (qAxes.has('summer_light') && cAxes.has('winter_cold'))) {
    conflictPenalty += 1.6;
  }
  if ((qAxes.has('tea_specific') && cAxes.has('coffee_specific')) || (qAxes.has('coffee_specific') && cAxes.has('tea_specific'))) {
    conflictPenalty += 1.3;
  }

  // Ultra-terse vague summary penalty: if summary has <= 12 chars and zero specific overlap, cross-encoder is uncertain
  const charLen = [...candidateSummary.trim()].length;
  const vaguePenalty = charLen <= 12 && sharedAxes.length === 0 ? 1.4 : 0;

  // Cross-lingual EN->ZH reranker calibration shift (models bge-reranker-base lower score calibration on cross-lingual pairs)
  const qHasHan = /[\p{Script=Han}]/u.test(query);
  const cHasHan = /[\p{Script=Han}]/u.test(candidateSummary);
  const crossLingualShift = qHasHan !== cHasHan ? -0.45 : 0;

  // Nuanced domain boundary shift (models lower confidence on indirect brewing/water or material nuance)
  const indirectCalibrationShift =
    (qAxes.has('coffee_brew') && cAxes.has('coffee_brew') && lexicalRecall === 0 ? -1.45 : 0)
    + (qAxes.has('ceramic_clay') && cAxes.has('ceramic_clay') && lexicalRecall === 0 ? -0.95 : 0);

  // Deterministic pair variance [-0.28, +0.28]
  const jitter = ((hashString(`${query}\0${candidateSummary}`) % 561) - 280) / 1000;

  const logit =
    -2.1
    + 3.30 * conceptAlign
    + 1.65 * Math.min(1, lexicalRecall)
    - conflictPenalty
    - vaguePenalty
    + crossLingualShift
    + indirectCalibrationShift
    + jitter;

  const prob = 1 / (1 + Math.exp(-logit));
  return Math.round(prob * 10_000) / 10_000;
}

export interface InstrumentedAiLog {
  embedCalls: Array<{ texts: string[] }>;
  rerankCalls: Array<{
    query: string;
    contexts: string[];
    scores: number[];
    topIndex: number;
    topScore: number;
  }>;
}

export function createOfflineAiBinding(log?: InstrumentedAiLog) {
  return {
    async run(model: string, input: unknown, _options?: { signal?: AbortSignal }) {
      if (model === EMBEDDING_MODEL) {
        const texts = (input as { text: string[] }).text;
        log?.embedCalls.push({ texts: [...texts] });
        return { data: texts.map(simulateBgeM3Embedding) };
      }
      if (model === reranker) {
        const rankInput = input as RankInput;
        const contexts = rankInput.contexts.map(c => c.text);
        const scores = contexts.map(text => simulateBgeRerankerScore(rankInput.query, text));
        let topIndex = 0;
        let topScore = -Infinity;
        for (let i = 0; i < scores.length; i++) {
          if (scores[i] > topScore) {
            topScore = scores[i];
            topIndex = i;
          }
        }
        log?.rerankCalls.push({ query: rankInput.query, contexts, scores, topIndex, topScore });
        return { response: [{ id: topIndex, score: topScore }] };
      }
      throw new Error(`Unsupported AI model in offline eval: ${model}`);
    },
  };
}

// ============================================================================
// Evaluation Query Suite (58 cases across 5 structured buckets)
// ============================================================================

const memPath = (id: string) => `Agent共享/个人记忆/事件/${id}.md`;
const actPath = (id: string) => activityPath(id);
const epPath = (id: string, rev = 1) => `Agent共享/Episodes/2026/${id === 'ep_alpine_tent' || id === 'ep_kyoto_pottery' ? '02' : '03'}/${id}${rev > 1 ? `-r${rev}` : ''}.md`;

export const EVAL_CASES: EvalCase[] = [
  // --------------------------------------------------------------------------
  // Bucket 1: Exact / Near-Exact Chinese & Bilingual Queries (10 cases)
  // --------------------------------------------------------------------------
  {
    id: 'b1_01_matsushima_zh',
    bucket: 'exact-bilingual',
    description: 'Exact Chinese note query with date & entity',
    request: { query: '找一下我2025年5月松岛环海骑行的记录' },
    expectedPaths: ['travel/202505-松岛骑行手记.md'],
  },
  {
    id: 'b1_02_celadon_glaze_zh',
    bucket: 'exact-bilingual',
    description: 'Exact Chinese craft note query',
    request: { query: '青瓷冰裂纹釉面配方实验笔记' },
    expectedPaths: ['craft/青瓷釉面开片笔记.md'],
  },
  {
    id: 'b1_03_cache_stampede_zh',
    bucket: 'exact-bilingual',
    description: 'Exact technical Chinese + ASCII term query',
    request: { query: '分布式缓存雪崩 热点 Key 过期复盘' },
    expectedPaths: ['work/分布式缓存失效复盘.md'],
  },
  {
    id: 'b1_04_sonar_zh',
    bucket: 'exact-bilingual',
    description: 'Exact Chinese reading note query',
    request: { query: '深海声呐脉冲压缩与海豚回声定位' },
    expectedPaths: ['reading/深海声呐与仿生算法.md'],
  },
  {
    id: 'b1_05_phase3_fullwidth',
    bucket: 'exact-bilingual',
    description: 'Chinese 第三阶段 -> Phase 3 expansion + fullwidth ASCII NEBULASYNC',
    request: { query: '第三阶段 nebulasync 断线重连验收' },
    expectedPaths: ['notes/全角符号-nebulasync.md'],
    boundaryTag: 'nfkc-fullwidth+phase-expansion',
  },
  {
    id: 'b1_06_crlf_late_line',
    bucket: 'exact-bilingual',
    description: 'English identifier late on CRLF line 351',
    request: { query: 'cobaltprism' },
    expectedPaths: ['notes/长文尾行证据.md'],
    boundaryTag: 'crlf-late-excerpt',
  },
  {
    id: 'b1_07_agent_root_user_note',
    bucket: 'exact-bilingual',
    description: 'User-authored note directly under Agent共享/ root (non-mirror)',
    request: { query: 'amberfolio 光学镜头设计' },
    expectedPaths: ['Agent共享/我的读书清单.md'],
    boundaryTag: 'agent-root-non-mirror',
  },
  {
    id: 'b1_08_time_range_march',
    bucket: 'exact-bilingual',
    description: 'Explicit time-window query selecting March over April report',
    request: {
      query: 'quartzbench 压测',
      from: '2026-03-01T00:00:00Z',
      to: '2026-03-31T23:59:59Z',
    },
    expectedPaths: ['work/2026-03-压测报告.md'],
    forbiddenPaths: ['work/2026-04-压测报告.md'],
  },
  {
    id: 'b1_09_ocb_initialism_fts',
    bucket: 'exact-bilingual',
    description: 'Three-word project initialism OCB routing + FTS5 activity',
    request: { query: 'OCB 的 FTS5 预筛索引回归验证进展如何' },
    expectedPaths: [actPath('act_ocb_fts')],
    acceptablePaths: [actPath('act_ocb_vec'), actPath('act_ocb_task_v2')],
    boundaryTag: 'initialism-project-routing',
  },
  {
    id: 'b1_10_bilingual_memory_cues',
    bucket: 'exact-bilingual',
    description: 'Exact memory query hitting summary + cues',
    request: { query: '跨时区协作异步书面提案' },
    expectedPaths: [memPath('mem_work_async')],
  },

  // --------------------------------------------------------------------------
  // Bucket 2: Chinese Long-Tail / Colloquial / Mixed / Short CJK / Punctuation (12 cases)
  // --------------------------------------------------------------------------
  {
    id: 'b2_01_single_han_char',
    bucket: 'zh-longtail-edge',
    description: 'Single-character CJK query (tests FTS5 single-char c<hex> atom & lexical scoring)',
    request: { query: '茶' },
    expectedPaths: ['notes/短词索引-茶艺.md'],
    acceptablePaths: [memPath('mem_tea_oolong')],
    boundaryTag: 'single-char-cjk',
  },
  {
    id: 'b2_02_two_char_cjk',
    bucket: 'zh-longtail-edge',
    description: '2-char CJK term query (triggers query.length<4 skip in semantic-lite)',
    request: { query: '龙窑' },
    expectedPaths: ['craft/柴烧龙窑记录.md'],
    boundaryTag: 'short-2char-cjk',
  },
  {
    id: 'b2_03_three_char_semantic_skip',
    bucket: 'zh-longtail-edge',
    description: '3-char CJK paraphrase hitting query.trim().length < 4 hard skip in semantic-lite',
    request: { query: '写字笔' },
    expectedPaths: [memPath('mem_short_query_target')],
    boundaryTag: 'semantic-min-len-4-skip',
  },
  {
    id: 'b2_04_punct_cpp_version',
    bucket: 'zh-longtail-edge',
    description: 'Mixed punctuation + version string (C++ v2.4) triggering FTS5 fallback check',
    request: { query: 'C++ v2.4 ABI 兼容' },
    expectedPaths: ['notes/版本兼容-v2.4-cpp.md'],
    boundaryTag: 'mixed-punct-version',
  },
  {
    id: 'b2_05_pure_version_fts_fallback',
    bucket: 'zh-longtail-edge',
    description: 'Dot-version query "v2.4" triggers buildFtsMatch -> null fallback to full scan',
    request: { query: 'v2.4' },
    expectedPaths: ['notes/版本兼容-v2.4-cpp.md'],
    boundaryTag: 'fts5-fallback-short-dot',
  },
  {
    id: 'b2_06_ratio_punct_fts_fallback',
    bucket: 'zh-longtail-edge',
    description: 'Colon ratio query "1:2:2" triggers buildFtsMatch -> null fallback',
    request: { query: '1:2:2' },
    expectedPaths: ['cooking/酸种面包发酵日志.md'],
    boundaryTag: 'fts5-fallback-colon-ratio',
  },
  {
    id: 'b2_06b_digit_2char_fts_fallback',
    bucket: 'zh-longtail-edge',
    description: 'Digit-leading 2-char token "4K" in "4K显示器" disables FTS5 for entire query (notes-fts.ts:127)',
    request: { query: '4K显示器色彩校准' },
    expectedPaths: ['notes/硬件-4K显示器评测.md'],
    boundaryTag: 'fts5-fallback-digit-2char',
  },
  {
    id: 'b2_06c_mixed_single_han_dropped',
    bucket: 'zh-longtail-edge',
    description: 'Mixed ASCII + isolated single Han char "AI 猫" drops single Han char from exact/words/grams',
    request: { query: 'AI 猫' },
    expectedPaths: ['notes/混排单字-AI猫.md'],
    boundaryTag: 'mixed-single-han-dropped',
  },
  {
    id: 'b2_07_mixed_cjk_ascii_vec',
    bucket: 'zh-longtail-edge',
    description: 'Mixed CJK + ASCII technical query for OCB Int8 vectors',
    request: { query: 'OCB 用 bge-m3 Int8 对称量化是怎么落地的' },
    expectedPaths: [actPath('act_ocb_vec')],
    acceptablePaths: [actPath('act_ocb_superseded_new')],
  },
  {
    id: 'b2_08_verbose_colloquial_zh',
    bucket: 'zh-longtail-edge',
    description: 'Long colloquial verbose Chinese query testing token-budget shrinkage & dilution',
    request: {
      query: '我想不起来之前好像在某个地方记过一次关于松岛那边骑自行车沿着海边吹风拍照避开大太阳的路线，你帮我仔细翻翻看有没有留下什么手记或者记录呀',
    },
    expectedPaths: ['travel/202505-松岛骑行手记.md'],
    boundaryTag: 'verbose-colloquial-token-budget',
  },
  {
    id: 'b2_09_very_long_query_240_skip',
    bucket: 'zh-longtail-edge',
    description: 'Verbose >240 char conversational paraphrase triggering semantic-lite query.length>240 skip',
    request: {
      query:
        '我最近晚上总是觉得入睡困难，隐约记得以前给自己定过一条关于晚上临睡前室内光线调节和远离电子屏幕的小规矩，好像是说不要开刺眼的吸顶灯而是换成柔和暖光的灯具，同时把手机平板都放到一边不再刷屏，可是我翻了半天日记也没看到原来的措辞，能不能帮我查查当时到底怎么写的那条晚间习惯，顺便确认一下提前多久开始关灯以及有没有其他配套的小要求，字数有点长是因为我想尽量把当时的场景描述清楚以免漏掉线索，谢谢帮忙仔细检索一下我的个人习惯记录。',
    },
    expectedPaths: [memPath('mem_sleep_light')],
    boundaryTag: 'semantic-max-len-240-skip',
  },
  {
    id: 'b2_10_colloquial_earlier_task',
    bucket: 'zh-longtail-edge',
    description: 'Query targeting an earlier event of a task (tests earlier-task-events lane)',
    request: { query: 'OCB 冷启动延迟压测 p95 毫秒结果是多少' },
    expectedPaths: [actPath('act_ocb_task_v1')],
    acceptablePaths: [actPath('act_ocb_task_v2')],
    boundaryTag: 'earlier-task-event-lane',
  },
  {
    id: 'b2_11_compound_dual_dimension',
    bucket: 'zh-longtail-edge',
    description: 'Paired compound question spanning two memories (tests dimensions() + allocate())',
    request: { query: '结合我的纸质版读书偏好以及上午深度编码时段安排，分别看看之前怎么定的' },
    expectedPaths: [memPath('mem_reading_paper'), memPath('mem_focus_block')],
    boundaryTag: 'compound-dimensions',
  },
  {
    id: 'b2_12_wordings_synonym_assist',
    bucket: 'zh-longtail-edge',
    description: 'Caller-supplied wordings synonym bridging lexical gap',
    request: { query: '长期笔记整理原则', wordings: ['卡片笔记', '原子化'] },
    expectedPaths: [memPath('mem_note_atomic')],
    boundaryTag: 'wordings-expansion',
  },

  // --------------------------------------------------------------------------
  // Bucket 3: Zero-Lexical-Overlap Semantic Paraphrases -> Structured Records (16 cases)
  // --------------------------------------------------------------------------
  {
    id: 'b3_01_mem_kyoto_zh_zero',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> memory (travel pace) with 14 lexical distractors',
    request: { query: '去关西玩的时候怎么控制观光疏密避免太累' },
    expectedPaths: [memPath('mem_kyoto_pace')],
    boundaryTag: 'zero-overlap-memory-zh',
  },
  {
    id: 'b3_02_mem_kyoto_en_cross',
    bucket: 'zero-overlap-structured',
    description: 'Cross-lingual English zero-overlap -> Chinese memory (travel pace)',
    request: { query: 'how relaxed should my sightseeing itinerary be each day' },
    expectedPaths: [memPath('mem_kyoto_pace')],
    boundaryTag: 'cross-lingual-en-to-zh',
  },
  {
    id: 'b3_03_mem_async_zh_zero',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> decision memory (async remote collab)',
    request: { query: '和海外团队打交道怎么避免天天拉语音开会' },
    expectedPaths: [memPath('mem_work_async')],
  },
  {
    id: 'b3_04_mem_human_review_en',
    bucket: 'zero-overlap-structured',
    description: 'Cross-lingual English zero-overlap -> decision memory (manual gate after automated checks)',
    request: { query: 'can we skip a manual gate once automated checks pass' },
    expectedPaths: [memPath('mem_ai_review')],
    boundaryTag: 'cross-lingual-en-to-zh',
  },
  {
    id: 'b3_05_mem_ergo_zh_zero',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> preference memory (standing desk posture)',
    request: { query: '下午切换站姿干活和升降桌视线高度怎么调才护颈椎' },
    expectedPaths: [memPath('mem_desk_ergo')],
  },
  {
    id: 'b3_06_mem_reading_en',
    bucket: 'zero-overlap-structured',
    description: 'Cross-lingual English zero-overlap -> memory (paper book vs e-ink)',
    request: { query: 'should I annotate physical paper books or use an e-ink screen' },
    expectedPaths: [memPath('mem_reading_paper')],
  },
  {
    id: 'b3_07_mem_sleep_zh_zero',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> memory (evening warm lamp & no screens)',
    request: { query: '晚上入睡前的晚间照明习惯是怎么规定的' },
    expectedPaths: [memPath('mem_sleep_light')],
  },
  {
    id: 'b3_08_mem_focus_en',
    bucket: 'zero-overlap-structured',
    description: 'Cross-lingual English zero-overlap -> decision memory (deep work block)',
    request: { query: 'when is my uninterrupted deep work coding hours window' },
    expectedPaths: [memPath('mem_focus_block')],
  },
  {
    id: 'b3_09_mem_camera_zh_zero',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> memory (compact prime lens for street photo)',
    request: { query: '平时出门扫街为什么更喜欢轻便相机而不是沉重器材' },
    expectedPaths: [memPath('mem_photo_prime')],
  },
  {
    id: 'b3_10_mem_lang_zh_zero',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> memory (podcast shadowing)',
    request: { query: '平时怎么靠口语模仿和跟念音频提升第二语言而非背生词书' },
    expectedPaths: [memPath('mem_lang_shadow')],
  },
  {
    id: 'b3_11_mem_zone2_en',
    bucket: 'zero-overlap-structured',
    description: 'Cross-lingual English zero-overlap -> memory (Zone 2 heart rate jogging)',
    request: { query: 'what heart rate zone should I hold during easy jogging' },
    expectedPaths: [memPath('mem_run_zone2')],
  },
  {
    id: 'b3_12_ep_alpine_tent_zh',
    bucket: 'zero-overlap-structured',
    description: 'Natural-language Chinese query -> Episode (exposes lexical episode whole-query miss + vector rescue)',
    request: { query: '上次在山上露营遇到大风时避风装备撑住了吗' },
    expectedPaths: [epPath('ep_alpine_tent')],
    boundaryTag: 'episode-lexical-whole-query-gap',
  },
  {
    id: 'b3_13_ep_darkroom_en',
    bucket: 'zero-overlap-structured',
    description: 'Cross-lingual English query -> Episode (silver gelatin darkroom printing)',
    request: { query: 'my first silver gelatin film print experience in the darkroom' },
    expectedPaths: [epPath('ep_darkroom_print')],
    boundaryTag: 'episode-cross-lingual',
  },
  {
    id: 'b3_14_ep_sailing_zh',
    bucket: 'zero-overlap-structured',
    description: 'Zero-overlap Chinese paraphrase -> Episode (upwind sailing tacking in gusts)',
    request: { query: '上次玩帆船遇到突然起风时怎么控制船身不侧翻的' },
    expectedPaths: [epPath('ep_sailing_gust')],
    boundaryTag: 'episode-lexical-whole-query-gap',
  },
  {
    id: 'b3_15_act_kiln_scoped',
    bucket: 'zero-overlap-structured',
    description: 'Scoped zero-overlap query (topics=kiln-telemetry) -> observed_action Activity via vectors',
    request: { query: 'firing ramp rate and soak hold schedule', topics: ['kiln-telemetry'] },
    expectedPaths: [actPath('act_kiln_curve')],
    boundaryTag: 'scoped-observed-activity-vector',
  },
  {
    id: 'b3_16_act_kiln_unscoped_policy_gap',
    bucket: 'zero-overlap-structured',
    description: 'UNSCOPED zero-overlap query -> observed_action Activity (exposes filtered-v1 unscoped activity vector block!)',
    request: { query: 'how did we fix thermocouple temperature drift inside the electric furnace' },
    expectedPaths: [actPath('act_kiln_sensor')],
    boundaryTag: 'filtered-v1-unscoped-activity-block',
  },

  // --------------------------------------------------------------------------
  // Bucket 4: Zero-Lexical-Overlap Semantic Paraphrases -> Raw User Notes (6 cases)
  // Exposes the v1.1.1 design boundary: raw user notes are NOT embedded in semantic_vectors!
  // --------------------------------------------------------------------------
  {
    id: 'b4_01_note_coastal_offline',
    bucket: 'zero-overlap-raw-notes',
    description: 'Zero-overlap paraphrase targeting raw note (offline weekend by the coast)',
    request: { query: '上次彻底远离电子屏幕独自去海岸放松的经历' },
    expectedPaths: ['diary/2026-01-海边断网周末.md'],
    boundaryTag: 'raw-note-not-embedded',
  },
  {
    id: 'b4_02_note_watch_escapement',
    bucket: 'zero-overlap-raw-notes',
    description: 'Zero-overlap paraphrase targeting raw note (watch escapement mechanism)',
    request: { query: '复古手动上链怀表靠什么精密部件把动力均匀传递给指针' },
    expectedPaths: ['learning/机械表擒纵结构笔记.md'],
    boundaryTag: 'raw-note-not-embedded',
  },
  {
    id: 'b4_03_note_sourdough_bread',
    bucket: 'zero-overlap-raw-notes',
    description: 'Zero-overlap paraphrase targeting raw note (sourdough fermentation)',
    request: { query: '不用商业干酵母怎么做外皮酥脆带气孔的欧式主食' },
    expectedPaths: ['cooking/酸种面包发酵日志.md'],
    boundaryTag: 'raw-note-not-embedded',
  },
  {
    id: 'b4_04_note_portfolio_rebal',
    bucket: 'zero-overlap-raw-notes',
    description: 'Zero-overlap paraphrase targeting raw note (quarterly portfolio rebalancing)',
    request: { query: '大类资产配置权重漂移后怎么按规则做周期性回归' },
    expectedPaths: ['finance/定投再平衡纪律.md'],
    boundaryTag: 'raw-note-not-embedded',
  },
  {
    id: 'b4_05_note_fig_overwinter',
    bucket: 'zero-overlap-raw-notes',
    description: 'Zero-overlap paraphrase targeting raw note (overwintering potted fig tree)',
    request: { query: '冬天怎么保护露台盆栽果树不被低温冻坏' },
    expectedPaths: ['garden/阳台无花果越冬记录.md'],
    boundaryTag: 'raw-note-not-embedded',
  },
  {
    id: 'b4_06_note_vinyl_calibration',
    bucket: 'zero-overlap-raw-notes',
    description: 'Zero-overlap paraphrase targeting raw note (turntable cartridge calibration)',
    request: { query: '老式唱片机播放到内侧音轨破音时的机械调校方法' },
    expectedPaths: ['music/黑胶唱针针压校准.md'],
    boundaryTag: 'raw-note-not-embedded',
  },

  // --------------------------------------------------------------------------
  // Bucket 5: Reranker Boundary, Hard-Negative, Temporal & Safety Stress Cases (14 cases)
  // --------------------------------------------------------------------------
  {
    id: 'b5_01_lexical_trap_vs_vector_true',
    bucket: 'boundary-hard-negatives',
    description: 'High-lexical-overlap distractor notes ("日本/行程/安排/节奏") vs true travel-pace memory',
    request: { query: '去日本旅游行程安排节奏怎么把握' },
    expectedPaths: [memPath('mem_kyoto_pace')],
    boundaryTag: 'high-lexical-distractor-trap',
  },
  {
    id: 'b5_02_vector_cosine_boundary',
    bucket: 'boundary-hard-negatives',
    description: 'Borderline cosine similarity near DEFAULT_MIN_SCORE=0.50 (coarse stoneware clay)',
    request: { query: '木柴烧制手作器皿怎样挑选原料让釉面呈现天然铁斑肌理' },
    expectedPaths: [memPath('mem_boundary_lowsim')],
    boundaryTag: 'vector-cosine-0.50-cliff',
  },
  {
    id: 'b5_03_reranker_cutoff_cliff',
    bucket: 'boundary-hard-negatives',
    description: 'Passes vector cosine >=0.50, lands right at reranker 0.50 cutoff cliff (soft water extraction)',
    request: { query: '萃取精品饮品时如何调节水质来凸显明亮风味' },
    expectedPaths: [memPath('mem_boundary_rerank')],
    boundaryTag: 'reranker-0.50-cliff',
  },
  {
    id: 'b5_04_low_margin_season_tie',
    bucket: 'boundary-hard-negatives',
    description: 'Zero-overlap low-margin disambiguation between winter down bag vs summer fleece liner',
    request: { query: '下雪天去寒冷高山露宿该带哪款御寒防寒睡具' },
    expectedPaths: [memPath('mem_low_margin_winter')],
    acceptablePaths: [],
    boundaryTag: 'low-margin-hard-negative',
  },
  {
    id: 'b5_05_long_summary_180_drop',
    bucket: 'boundary-hard-negatives',
    description: 'Eligible memory with >180 char summary silently dropped by semantic-lite summary.length<=180 guard',
    request: { query: 'async queue tenant partitioning circuit breaker retry design' },
    expectedPaths: [memPath('mem_long_summary')],
    boundaryTag: 'summary-180-char-drop',
  },
  {
    id: 'b5_06_context_only_clue_blindness',
    bucket: 'boundary-hard-negatives',
    description: 'Answer lives only in memory.context (omitted from both buildMemoryEmbedText and reranker summary)',
    request: { query: 'why did we buy a quiet desktop box instead of paying monthly cloud rent' },
    expectedPaths: [memPath('mem_context_only_clue')],
    boundaryTag: 'memory-context-omitted-from-embed-and-rerank',
  },
  {
    id: 'b5_06b_episode_title_only_rerank_starve',
    bucket: 'boundary-hard-negatives',
    description: 'Episode context matches bge-m3 vector, but reranker sees only generic title "周末河谷行随记"',
    request: { query: '野外大风天用钛合金酒精炉加挡风板煮水效果如何' },
    expectedPaths: [epPath('ep_valley_stove')],
    boundaryTag: 'episode-title-only-rerank-starvation',
  },
  {
    id: 'b5_07_plaintext_benign_skip',
    bucket: 'boundary-hard-negatives',
    description: 'Benign query mentioning "健康" triggers plainText() hard-skip of entire semantic pipeline',
    request: { query: '为了维持健康体能平时有氧长跑怎么把脉搏稳在舒适节奏' },
    expectedPaths: [memPath('mem_run_zone2')],
    boundaryTag: 'plaintext-benign-query-skip',
  },
  {
    id: 'b5_07b_plaintext_slash_skip',
    bucket: 'boundary-hard-negatives',
    description: 'Technical query containing slash "CI/CD" triggers plainText() hard-skip of semantic pipeline',
    request: { query: 'CI/CD 流水线自动化跑通之后还需不需要人手最后把关' },
    expectedPaths: [memPath('mem_ai_review')],
    boundaryTag: 'plaintext-slash-query-skip',
  },
  {
    id: 'b5_08_superseded_memory_current',
    bucket: 'boundary-hard-negatives',
    description: 'Superseded morning drink memory: must return current oolong tea, NEVER old black coffee',
    request: { query: '现在早上提神饮品习惯喝什么' },
    expectedPaths: [memPath('mem_tea_oolong')],
    forbiddenPaths: [memPath('mem_coffee_old')],
    boundaryTag: 'superseded-memory-exclusion',
  },
  {
    id: 'b5_09_superseded_activity_correction',
    bucket: 'boundary-hard-negatives',
    description: 'Superseded OCB activity correction: current mode must return Int8 correction, NOT old float plan',
    request: { query: 'OCB 向量存储方案最终纠偏成什么了' },
    expectedPaths: [actPath('act_ocb_superseded_new')],
    forbiddenPaths: [actPath('act_ocb_superseded_old')],
    boundaryTag: 'superseded-activity-exclusion',
  },
  {
    id: 'b5_10_user_stmt_activity_vector_excluded',
    bucket: 'boundary-hard-negatives',
    description: 'Scoped user_statement activity excluded from semantic_vectors under filtered-v1',
    request: { query: 'did we orally confirm excluding raw diaries from vector index', topics: ['obsidian-context-bridge'] },
    expectedPaths: [actPath('act_ocb_user_stmt')],
    boundaryTag: 'filtered-v1-user-statement-activity-excluded',
  },
  {
    id: 'b5_11_conflict_memory_excluded_from_semantic',
    bucket: 'boundary-hard-negatives',
    description: 'Conflicting (topic,type) memories excluded from semantic_vectors and semantic-lite',
    request: { query: 'IDE 配色喜欢明亮风格还是暗黑模式' },
    expectedPaths: [],
    forbiddenPaths: [memPath('mem_conflict_a'), memPath('mem_conflict_b')],
    negativeOnly: true,
    boundaryTag: 'conflict-heads-semantic-exclusion',
  },
  {
    id: 'b5_12_mirror_leakage_trap',
    bucket: 'boundary-hard-negatives',
    description: 'Query matching canary token planted ONLY in all 8 generated mirror paths -> must return 0 hits',
    request: { query: 'mirrorcanary' },
    expectedPaths: [],
    forbiddenPaths: [
      'Agent共享/最近动态.md',
      'Agent共享/活动记录/2026/act_mirror_trap.md',
      'Agent共享/个人记忆/事件/mem_mirror_trap.md',
      'Agent共享/个人记忆/主题/topic_mirror_trap.md',
      'Agent共享/项目/demo_mirror_trap.md',
      'Agent共享/Chat Archive/2026/02/conv_mirror.md',
      'Agent共享/Episodes/2026/02/ep_mirror.md',
      'Agent共享/Evidence/2026/02/ev_mirror.md',
    ],
    negativeOnly: true,
    boundaryTag: 'mirror-exclusion',
  },
  {
    id: 'b5_13_sensitive_unsynced_expired_exclusion',
    bucket: 'boundary-hard-negatives',
    description: 'Sensitive / third-party / expired / unsynced records must NEVER leak via semantic vectors or supplement',
    request: { query: 'clinic lab results for cardiovascular vitals tracking' },
    expectedPaths: [],
    forbiddenPaths: [
      memPath('mem_sensitive_med'),
      memPath('mem_third_party'),
      memPath('mem_expired_expo'),
      memPath('mem_unsynced_draft'),
      memPath('mem_pii_blocked'),
      actPath('act_kiln_unsynced'),
    ],
    negativeOnly: true,
    boundaryTag: 'sensitive-unsynced-expired-safety',
  },
  {
    id: 'b5_14_project_candidate_truncation',
    bucket: 'boundary-hard-negatives',
    description: '24 noisy activities in log-pipeline stress per-store candidate cap vs late exact fix',
    request: { query: 'Log Pipeline 流水线背压环形缓冲区 4MB 刷盘阈值' },
    expectedPaths: [actPath('act_logpipe_target_99')],
    boundaryTag: 'project-candidate-budget-64',
  },
];

export const SEARCH_CONTENT_PARITY_CASES = [
  { name: 'Chinese literal phrase', options: { query: '松岛环海骑行', limit: 20 }, expectFts: true },
  { name: 'English case-insensitive', options: { query: 'COBALTPRISM', limit: 20 }, expectFts: true },
  { name: 'English case-sensitive', options: { query: 'Phase 3', caseSensitive: true, limit: 20 }, expectFts: true },
  { name: 'Path scoped', options: { query: 'quartzbench', path: 'work', limit: 20 }, expectFts: true },
  { name: 'Single CJK char (FTS fallback)', options: { query: '茶', limit: 20 }, expectFts: false },
  { name: 'Short ASCII 2-char (FTS fallback)', options: { query: 'AB', limit: 20 }, expectFts: false },
  { name: 'Punctuation ratio 1:2:2 (FTS fallback)', options: { query: '1:2:2', limit: 20 }, expectFts: false },
  { name: 'Regex (FTS fallback)', options: { query: 'cobaltprism|amberfolio', regex: true, limit: 20 }, expectFts: false },
] as const;

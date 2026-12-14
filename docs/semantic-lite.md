# Semantic Lite — 服务端按需补充

示例配置默认关闭。只有在所有者明确允许查询问题与合规摘要发送给 Cloudflare Workers AI 后才能开启。自动模式同时要求 SEMANTIC_LITE=enabled、SEMANTIC_POLICY=filtered-v1、AI binding 且 SEMANTIC_APPROVED_PAIRS 为空。已有的合成验证白名单不自动扩权：若保留白名单，必须显式传预算并匹配原问题和摘要的 SHA-256 摘要对。不要把白名单哈希当作脱敏。

- 原 matches、limit、顺序保持不变。自动模式下，recall_memory 默认可在 matches 外携带一条 supplement，JSON 上限 1024 UTF-8 字节；semantic_budget_bytes 可设为 0 禁用该次推理，或 1–2048 覆盖预算。strategy=lexical、as_of、项目歧义及上报漏召回的内部查询均不触发。没有备选、未满足条件或失败时保留原结果。semantic_lite 仅返回状态、调用数、候选数、输入字节和耗时，非实际计费。
- 只发送单行问题及同一首轮范围内已同步、无冲突、未撤销且为用户陈述或观察事实的摘要。非 normal、过期或未来生效的 Memory 排除；无范围时须有问题词命中摘要或主题。Activity 仅在明确项目或指定 topics 内选择 observed_action 的结果、进展、更正、阻塞记录。不会把笔记正文、详情、背景、路径字段、来源或历史会话作为推理字段发送。
- 问题和摘要均执行本地文本筛选，跳过显式联系信息、凭据、路径、常见敏感内容或第三方线索等。Activity 原始格式没有敏感度字段；规则无法可靠识别所有自然语言中的人名或隐私。不要在问题或摘要中粘贴隐私、凭据或第三方资料；敏感场景显式传 0。最多 20 项，问题和摘要分别最多 240、180 个 JS 字符单元，超长跳过。
- BGE Reranker Base 用 top_k=1，暂按 [0,1] 概率分数且至少 0.5。响应异常、低分、额度不足、超时等情况不补充、不重试。1500 ms 定时器覆盖补充分支，触发 abort，不保证远程账单或任务一定取消。若云端 API 不是该分数范围，须先重新校准，不能直接使用本地阈值。

## 费用保护

启用前在 SEARCH_DB 应用 migrations/0004_semantic_daily_usage.sql（新库已包含在 schema.sql）。迁移可重复执行，不重置用量。未迁移、数据库或返回值异常时，跳过 AI 并保留原结果。

- 同一 D1 的所有 Worker 实例、客户端、vault 共用每天 500 次预留。按 D1 的 UTC 日期分桶，北京时间 08:00 进入新一天，不受查询时间参数影响。仅存日期和次数，不存问题、身份或摘要。可只读查看：SELECT utc_day, reserved FROM semantic_daily_usage WHERE utc_day=date('now');
- 仅在筛选通过后、推理前用一条条件写入预占名额。超时、低分、失败均不退还，不自动重试。额度用完返回 daily_limit，计数不可用返回 quota_unavailable。超过 8192 字节的输入预算（JSON UTF-8 字节加上每个额外候选重复问题的 UTF-8 字节）返回 input_limit，不占用名额。输入预算不是计费 Token 数。
- 限制只作用于此检索分支。手动 REST 探针、其他数据库、同账户其他服务不计入这 500 次。它不是 Cloudflare 账户的费用硬上限，也不限制基础 Worker 和 D1 的用量。关闭开关不清除当天预留。

## 验证

- npm run check、npm run check:eval、npm test。集成测试使用本地 workerd + D1 和合成响应，禁止外部访问。
- node scripts/probe-semantic-lite.mjs 默认只列出用量计划，不会发请求。
- 只有在批准的本地环境已注入 CLOUDFLARE_ACCOUNT_ID、CLOUDFLARE_API_TOKEN（仅目标账户 Workers AI 推理权限）后，才可运行 node scripts/probe-semantic-lite.mjs --cloud-synthetic。不要把凭据放进命令、代码、聊天或日志。脚本只用内置合成题，5 个问题 × 4 种候选数量，共 20 个顺序 REST 请求，不读本地内容或配置，不部署，不修改账户。HTTP、协议、超时异常即停。输出为正确性、耗时和分数，真实 Neurons 另查 Cloudflare 用量。REST 延迟不等于 Worker binding 端到端延迟；不得据此宣称已上线或达标。

撤回授权时关闭 SEMANTIC_LITE。线上只用获准的问题和摘要验证，并分别确认返回来源、是否调用、预算和失败回退；不要将自动触发等同于答案准确。

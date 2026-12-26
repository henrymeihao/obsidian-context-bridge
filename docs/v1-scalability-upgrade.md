# OCB 1.0.0 性能与稳定性升级说明

OCB `1.0.0`（相对 `0.11.2`）聚焦 Cloudflare D1 单线程锁竞争与长期数据增长场景，对索引结构、读路径查询和后台 Cron 维护流程进行系统性改造。本版本保持所有既有 MCP 工具名、参数契约、OAuth scopes 与已存数据兼容，已有客户端升级后**无需重新授权**或重建索引。

## 为什么升级到 1.0.0

Cloudflare D1 基于单线程 SQLite 执行模型。随着 `shared_activity`、`personal_memory`、`notes` 等表持续累积，旧版本存在两类叠加瓶颈：

1. **随事件增长的二次扫描开销**：`shared_activity` 缺少面向 `payload` 内 `$.supersedes`、`$.evidence` 以及待同步队列（`vault_synced = 0`）的针对性索引。`recall_memory`、`get_activity_context` 和检索路径中的关联 `NOT EXISTS` 子查询、任务最新明确记录查找以及未物化的 `lexical(...)` 重复求值，在记录增多后退化为高频全表扫描；`notes_sql` 与 `filename_sql` 在未指定时间窗口时仍逐行计算 `strftime(...)` 与重复 `lower(path)`。
2. **每分钟 Cron 写锁踩踏与 D1 忙错误（`category: database; reason: busy`）**：原有 `* * * * *` 定时任务在同一时刻并行启动多个同步流程，并在队列空闲或内容未变化时仍频繁执行 `index_meta`、`memory_views`、`sync_state` 和 `document_operations` 写操作；同时 `syncIndex` 冷却时间固定为 2 分钟且每步双写检查点、全量重写最近项目视图。后台写锁风暴与实时 MCP 读取争抢单线程 D1，易触发 `category: database; reason: busy` / `SQLITE_BUSY`。

## 核心架构升级

| 维度 | 0.11.2 行为 | 1.0.0 升级后 |
| --- | --- | --- |
| `shared_activity` 索引 | 仅 `recent` 与 `project` 两个通用索引 | 新增 3 个纯增量部分/表达式索引（`0008`） |
| 读路径查询 | 关联扫描、`lexical(...)` 多次计算、无条件 `strftime` | `MATERIALIZED` 候选集、走索引查更正与任务头、按需时间谓词 |
| D1 忙时容错 | 部分读工具遇瞬时忙锁直接失败 | 全 D1 读路径接入 `retryOnBusy` / `readStage` 指数退避重试 |
| 索引同步写入 | 关联子查询更新 `notes`、每步双写检查点、固定 2 分钟周期 | `UPDATE ... FROM json_each`、单步单写与脏检查、`SYNC_INTERVAL_MINUTES`（默认 10 分钟） |
| 视图与定时维护 | 并行触发、空闲仍写 `index_meta` / `memory_views`、全量刷项目视图 | 顺序化故障隔离链、跳过无变化写入、按项目增量刷新 Activity 视图 |

## 实测基准（Cloudflare D1 对比）

在 ~770 条 `shared_activity`、~1,640 篇已索引笔记规模的真实 Cloudflare D1 实例上，升级前（`0.11.2`）与升级后（`1.0.0`，应用 `migrations/0008_perf_indexes.sql`）的实测对照如下：

| 指标 | `0.11.2` | `1.0.0` | 改善 |
| --- | --- | --- | --- |
| `shared_activity` 核心查询耗时 | `2,105 ms`（近 1h 峰值 `2,822 ms`） | **`4.88 ms`** | **~430× 提速** |
| `shared_activity` 单次扫描行数 | `611,504` 行（峰值 `620,961` 行） | **`3,042` 行** | **-99.5%** |
| 待同步活动队列检查（`vault_synced = 0`） | `763` 行 / 次 | **`0` 行 / `0.23 ms`** | **-100%** |
| 单次活动写入触发的视图刷新 | 全量重算 `最近动态` + Top 10 项目（11×） | **按项目增量刷新**（仅刷变更项目） | **-90% 写入放大** |
| 空闲分钟 Cron 写锁 | 每分钟 6 路并行抢锁 + 无条件写 `sync_state` / `memory_views` / `DELETE` | **顺序调度 + 空闲 0 写锁**（默认 10 分钟周期） | **消除整点写锁风暴** |

远程 D1 `EXPLAIN QUERY PLAN` 实测确认两个关键子查询均转为覆盖索引查找，不再回表扫描或反复解析整表 JSON：

- `SEARCH c USING COVERING INDEX shared_activity_supersedes (vault=? AND <expr>=? AND occurred_at<?)`
- `SEARCH n USING COVERING INDEX shared_activity_task_evidence (vault=? AND project=? AND task_id=? AND occurred_at<?)`
- `SEARCH shared_activity USING COVERING INDEX shared_activity_pending (vault=?)`

> 基准边界说明：上述数字来自单一部署在 ~770 行活动记录、~1,640 篇笔记规模下的实测快照，不代表所有数据集或区域的固定延时；核心收益在于消除随记录数增长的 $O(N^2)$ 扫表与空闲后台写放大。

### 1. 纯增量 D1 部分与表达式索引（`migrations/0008_perf_indexes.sql`）

新增三条 `CREATE INDEX IF NOT EXISTS` 索引（同步包含在全新安装用的 `schema.sql` 中），不改动任何现有表字段或行数据：

- `shared_activity_supersedes`：`ON shared_activity(vault, CAST(json_extract(payload, '$.supersedes') AS TEXT), occurred_at) WHERE json_extract(payload, '$.supersedes') IS NOT NULL`
  - 加速更正链（`supersedes`）查找与有效事件判定，避免关联 `NOT EXISTS` 扫描整张 `shared_activity`。
- `shared_activity_task_evidence`：`ON shared_activity(vault, project, task_id, occurred_at DESC, event_id DESC) WHERE json_extract(payload, '$.evidence') IN ('user_statement', 'observed_action')`
  - 加速按项目/任务提取最新明确证据记录（task-head lookup）。
- `shared_activity_pending`：`ON shared_activity(vault, recorded_at, event_id) WHERE vault_synced = 0`
  - 仅索引待同步事件；队列清空后可在 0 行开销下快速短路，避免全表扫描历史已同步记录。

### 2. 读路径查询优化与指数退避重试

- **物化词法候选**：在 `recall_memory`（`memory_sql` 使用 `memory_candidates`、`activity_sql` 使用 `activity_candidates`）及 `filename_sql`（`filename_candidates`）中使用 `AS MATERIALIZED` CTE，确保 `lexical(...)` 每行仅计算一次，不再于过滤与排序阶段重复求值；`notes_sql` 保留 `WITH candidates AS MATERIALIZED`，折叠 `lower(notes.path)` 并保持既有查询阶段预算上限。
- **索引化更正与任务头查找**：统一 `recall`、`retrieval`、`activity`、`semantic-lite` 中的 `supersedes` 与 `NOT EXISTS` 谓词，使其命中 `shared_activity_supersedes`、`shared_activity_task_evidence` 以及 `personal_memory` 的 `memory_revision_parent` 索引。
- **条件化 `strftime` 时间谓词**：当查询未指定时间起止范围（`from` / `to` 为空或全范围）时，跳过 `notes_sql` 与 `filename_sql` 中逐行执行的 `COALESCE(strftime(...), indexed_at)` 谓词计算。
- **跨读工具指数退避重试**：`src/read-diagnostics.ts` 提供 `retryOnBusy`（默认退避间隔 `50ms / 150ms / 350ms`），仅对 D1 忙或过载错误（`SQLITE_BUSY` / overloaded）重试；`readStage` 底层复用 `retryOnBusy` 并保持带阶段信息的 `ReadFailure(stage, error)`。覆盖 `recall_memory` 全部 D1 读阶段、`get_activity_context`、`context_index_status`、`search_context`（正文与已索引文件名）、`recall_episodes` 及更正检索，显著降低瞬时竞争报错，同时保留持续锁定与非忙错误的安全失败语义。

### 3. 低写入 Cron 与增量视图刷新

- **`UPDATE ... FROM json_each` 批量同步**：`syncIndex` 使用 `UPDATE notes ... FROM json_each(?)` 批量更新未改动笔记的 `seen_generation`、`etag` 和 `modified`，替代逐行关联子查询。
- **单步单检查点与合并读取**：移除 `syncIndex` 循环头部多余的预检查点写入，每个工作步骤仅持久化一次 `sync_state`（仍保留异常/毒丸条目优先落盘的安全保证），循环末尾仅在状态有变更时写入；启动时将 `root`、`sync_state`、`sync_diagnostic` 合并为单次 `index_meta` 读取，仅在 `sync_diagnostic` 存在时执行删除。
- **可配置扫描周期 `SYNC_INTERVAL_MINUTES`**：支持在私有 `wrangler.jsonc` 的 `vars` 中设置 `SYNC_INTERVAL_MINUTES` 控制扫描冷却间隔，默认 `10` 分钟，服务端自动钳制在 `2`–`60` 分钟之间，降低空闲时段的持续写负载。
- **按项目增量刷新 Activity 视图**：`refreshActivityViews` 在全局 `activity_projection_revision` 短路之外，为最近活跃的 Top 10 项目分别维护修订指纹（保存在 `index_meta` 的 `activity_project_revisions:<vault>`），仅重写内容变更、跨日或此前失败的项目视图，避免单项目更新触发全部项目视图反复写入；`syncActivities` 先借 `shared_activity_pending` 快速判断是否存在待同步队列，空队列时直接跳过游标与队列读取。
- **跳过无变化写入（No-op Skip）**：`refreshMemoryTopic` 在保留 WebDAV 人工编辑冲突保护的前提下，当 `memory_views` 的内容与 `sync_error` 均未变化时跳过冗余写回；`syncMemories` 在无待刷新主题时跳过更新 `memory_view_cursor`；`scheduled()` 在清理 `memory_last_error`、`activity_last_error`、`chat_archive_last_error`、`episode_last_error`、未同步 `chat_archive_captures` 及过期 `document_operations` 备份前先做只读判断，空闲分钟不再占用 D1 写锁。
- **顺序化、故障隔离的 `scheduled()` 调度**：定时任务不再于每分钟整点同时冲击单线程 D1，改为按序执行（先处理快队列 `document_operations`、`chat_archive`、`episode`、`syncActivities`、`syncMemories`，最后执行 `syncIndex`），同时各任务独立接入 `ctx.waitUntil` 保持故障隔离，单个子任务失败不会阻断后续维护任务。

## 安全升级步骤（从 0.11.x 升级至 1.0.0）

> [!IMPORTANT]
> 已有部署升级时**不要**清空或替换现有 Secrets、KV 命名空间、D1 绑定、自定义 `vars` 或 `triggers.crons`。本版本不改动 OAuth scopes 或令牌结构，**所有已授权客户端无需重新授权**。

### 1. 备份现有 D1 数据库

先按自己的备份流程导出生产 D1（将备份保存在仓库目录之外，切勿提交到 Git）：

```sh
npx wrangler d1 export obsidian-context-search --remote --output backup-before-v1.sql
```

如果使用了自定义数据库名称，请将 `obsidian-context-search` 替换为你的实际 D1 名称。

### 2. 执行可重复增量迁移 `0008`

```sh
npx wrangler d1 execute obsidian-context-search --remote --file migrations/0008_perf_indexes.sql --yes
```

该迁移仅包含 `CREATE INDEX IF NOT EXISTS`，不修改既有表与行数据，可安全重复执行。全新安装直接使用 `schema.sql` 即可，不必单独补跑 `0008`。

### 3. （可选）配置 `SYNC_INTERVAL_MINUTES`

省略时默认每 `10` 分钟启动一轮新的笔记索引扫描。如需自定义频率，可在私有 `wrangler.jsonc` 的 `vars` 中增加：

```jsonc
"SYNC_INTERVAL_MINUTES": "10"
```

有效范围为 `2`–`60`（分钟），超出范围会自动钳制。

### 4. 本地验证并部署 Worker

确认私有 `wrangler.jsonc` 完整保留了现有 `OAUTH_KV`、`SEARCH_DB`、`WEBDAV_ROOT`、`PUBLIC_ORIGIN`、可选目录变量及 `triggers.crons` 后执行：

```sh
npm run check
npm test
npm run deploy
```

### 5. 只读验收

1. 请求健康检查端点 `https://obsidian-context-bridge.YOUR_SUBDOMAIN.workers.dev/health`（替换为你的实际 `PUBLIC_ORIGIN`），确认返回 `"status": "ok"` 且 `"version": "1.0.0"`。
2. 直接使用现有已授权客户端调用只读工具（`context_index_status`、`get_activity_context`、`recall_memory`、`search_context`），确认无需重新授权即可正常返回，且未出现 `category: database; reason: busy` 报错。
3. 等待 1–2 个 Cron 周期，查看 `context_index_status` 确认后台同步状态与错误字段正常。

## 安全回滚指南（回滚至 0.11.2）

由于 `migrations/0008_perf_indexes.sql` 仅添加纯增量索引，不改动任何表结构、列类型或既有业务数据，从 `1.0.0` 回滚到 `0.11.2` 是安全且无损的：

1. 通过 Wrangler / Cloudflare Deployments 回滚 Worker 至上一个已验证的 `0.11.2` 部署版本，或切回 `0.11.2` 代码提交并使用原私有 `wrangler.jsonc` 执行 `npm run deploy`。
2. **保留 D1 中新增的三个索引与全部数据**：旧版 `0.11.2` 查询可正常兼容共存索引，并会忽略 `index_meta` 中的 `activity_project_revisions:<vault>` 键，**无需执行 `DROP INDEX`**，也无需回灌数据库备份。
3. OAuth KV 授权状态与客户端令牌保持有效，回滚后同样无需重新授权；私有配置中如添加了 `SYNC_INTERVAL_MINUTES`，旧版会自动忽略并退回原 2 分钟间隔。
4. 访问 `/health` 确认版本号恢复为 `0.11.2`，再做一次只读工具与 Cron 状态核验。

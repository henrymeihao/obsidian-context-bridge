# 最短部署指南

## 1.1.0 全文索引、混合语义召回与自检升级

本版在 `1.0.0` 基础上落地五大升级：统一排除生成镜像目录并修复 750 文件目录截断阻塞、生产级 FTS5 全文预过滤索引（`notes_fts`）、基于 `@cf/baai/bge-m3` 与 D1 `Int8` 量化的多语言语义向量召回、Cloudflare D1 Read Replication Sessions API（`withSession`），以及内置隐私安全只读自检工具 `get_bridge_diagnostics`。完整说明与回滚步骤见 [1.1.0 升级说明](docs/v1.1-upgrade.md)。

升级前先按自己的流程备份目标 D1，保留现有私有 `wrangler.jsonc` 中的 Secrets、KV、D1 绑定、自定义变量及 `triggers.crons`，再执行可重复增量迁移并部署（若从 `0.11.x` 跨版本升级，请先执行 `migrations/0008_perf_indexes.sql`）：

```sh
npx wrangler d1 execute obsidian-context-search --remote --file migrations/0009_v1_1_fts_and_vectors.sql --yes
npm run deploy
```

- **无需重新授权**：本版不改动 OAuth scopes 或 KV 令牌结构，新增的 `get_bridge_diagnostics` 仅需既有 `context:read` 权限，客户端刷新工具列表即可使用。
- **渐进补建与零空闲写入**：部署后后台 Cron 自动按批补建 `notes_fts`（每轮 25 篇）并在启用语义配置时增量嵌入结构化摘要（每轮 20 条）；补齐后恢复空闲 0 写入。首次完整扫描完成后会自动清理旧版残留镜像行。
- **可选开关与 D1 Read Replication**：默认启用 D1 Read Sessions API（设 `D1_READ_SESSIONS=disabled` 可关闭），按需在 Cloudflare Dashboard → D1 Settings 开启 Read Replication 即可就近读副本；已启用 `SEMANTIC_LITE=enabled` + `SEMANTIC_POLICY=filtered-v1` + `AI` 绑定时默认自动启用语义向量（设 `SEMANTIC_VECTORS=disabled` 可关闭）。
- **验证与回滚**：部署后请求 `/health` 确认返回 `version: "1.1.0"`，并调用 `get_bridge_diagnostics` 核对 `notes_fts`、`mirror_notes` 与 `warnings`；如需回滚至 `1.0.0`，直接回退 Worker 部署即可，保留 `0009` 新增派生表，无需 `DROP TABLE`。

## 1.0.0 性能与稳定性大版本升级

本版聚焦 Cloudflare D1 单线程锁竞争（`category: database; reason: busy`）与长期数据增长优化：新增 3 个纯增量部分/表达式索引、读路径查询物化与指数退避重试（`retryOnBusy`）、低写入顺序化 Cron 调度及按项目增量视图刷新，完整技术说明与回滚步骤见 [1.0.0 性能与稳定性升级说明](docs/v1-scalability-upgrade.md)。

升级前先按自己的流程备份目标 D1，保留现有私有 `wrangler.jsonc` 中的 Secrets、KV、D1 绑定、自定义变量及 `triggers.crons`，再执行可重复增量迁移并部署：

```sh
npx wrangler d1 execute obsidian-context-search --remote --file migrations/0008_perf_indexes.sql --yes
npm run deploy
```

- **可选环境变量 `SYNC_INTERVAL_MINUTES`**：控制两轮笔记索引扫描的间隔，默认 `10` 分钟（服务端自动钳制在 `2`–`60` 分钟）；不配置即生效默认值，无需修改原有 `triggers.crons`。
- **无需重新授权**：本版不改动 OAuth scopes、KV 令牌结构或既有业务表数据，已有客户端 OAuth token / grants 全部保持有效。
- **验证与回滚**：部署后请求 `/health` 确认返回 `version: "1.0.0"`，并用现有客户端做只读工具验证；如需回滚至 `0.11.2`，直接回退 Worker 部署即可，因 `0008` 仅新增索引，无需删除索引或重建数据库。

## 0.11.1 主动记忆修复

本版只改 MCP 指令和 Episode/Evidence 召回，不改 D1 schema、OAuth scopes、已保存数据或 Cron。已经运行 0.10.0 的环境无需重新迁移、重新授权或补录历史；部署时必须保留现有私有 wrangler 配置、D1/KV、Secrets 引用和变量。先运行完整 Check CI，确认现有生产版本可回滚，部署后只读验证 `/health`、旧工具及真实 Episode 原话召回。客户端模板单独升级，真实自然触发验收不得用生产合成数据冒充。

## Chat Archive / Episode 0.10.0（本次隔离实现，未自动启用）

先在目标 D1 执行 `migrations/0007_chat_archive_episode.sql`，并保留 0.9.0 的 `XHS_DOCUMENT_DIR`、`INSPIRATION_DIR`、SEARCH_DB、KV 和现有 OAuth 配置。新接口只在 `ACCESS_MODE=vault` 下出现，分别使用独立的 `context:write:chat-archive` 与 `context:write:episodes` scope；没有这些 scope 的客户端只能继续使用既有读/写工具。不要把新 scope 追加到旧 token，需由客户端重新授权。

`capture_chat_archive` 只接收客户端明确提交的消息，要求稳定 `capture_id`、角色、原文、来源、发生时间和 `capture_boundary`。同一 ID 只能用同一内容重试；增量批次使用新 ID，冲突消息拒绝。`capture_episode`/`capture_experience` 保存完整快照和证据回链；无意义对话可以是零 Episode。写入先入 D1 幂等队列，再用不可变 Markdown 文件验证 WebDAV；只有 `vault_synced=true` 才算 Vault 成功。不得从服务端扫描或假装读取未提供的聊天。

发布时先确认目标环境已有 0.9.0 的文档表，并核对 0007 的三张新表是否为空或尚未创建。若已有试点数据，先评估旧指纹和文件路径的转换，不得直接重放。空库或首次上线先执行 0007 再切换 Worker，旧 Worker 可以保留新增表。跨批次按同一会话内消息 ID 核对平台、角色、标准化时间和原文，窗口与批次信息保存在各自的批次记录中。归档目录和文件名使用可读前缀和完整 ID 的 SHA-256 摘要。

新 Episode 修订号必须大于该条记录的最高修订号，允许跳号。历史重试沿用原 capture_id 和快照。recall_episodes 的 query 为必需的字面检索词，topic 为独立的完整标签过滤条件。通过 context_index_status 查看 chat_archive_last_error 和 episode_last_error，后台失败会显示 background_retry 和时间，对应队列恢复后清除。

真实客户端验收需在已部署候选版本的环境中完成。先用旧只读授权验证写入被拒绝，再分别授权两种写入权限，检查单权限不会跨写。双权限仅提交合成样本，确认重复窗口无重复文件、查询过滤正确、Vault 已回读。记录客户端和授权范围，不记录密钥、令牌或对话原文。

上线前运行 `npm run check && npm test`，并用合成对话验证重复提交、增量、WebDAV 失败恢复、越权、零 Episode、角色归属、`recall_memory`/`recall_episodes` 的时间主题召回和 busy 错误。回滚时停止暴露新 scope、关闭新 scheduled sync 并保留表/文件；不要直接删除 Chat Archive/Episode 或回写旧 Memory/Activity。

## 0.9.0 升级（可选）

先对已有 SEARCH_DB 执行 `migrations/0006_documents.sql`。只在私有配置 `vars.XHS_DOCUMENT_DIR` 填写 Vault 下已存在的账号目录。仅 vault 模式启用。保留原有绑定和 INSPIRATION_DIR。客户端重新授权 `context:write:xhs-documents` 才能写。若需更换目录，先撤销原有授权。撤掉变量即可停用全部新接口。

`list_writable_documents` 返回服务端指定的三个固定文件及本次授权状态。`append_document` 首次用 `expected_etag="*"` 仅创建缺失文件，否则使用 `read_context` 最新版本。`update_document` 必须唯一精确匹配局部文本。禁止传路径。每个操作使用独立 operation_id，超时复用原载荷，冲突重读。WebDAV 必须支持 If-Match 和 If-None-Match。D1 document_operations 中 backup 是写前原文，按 vault、path、created_at 查找，恢复前先核对当前版本。已验证操作仅保留 30 天正文备份，保留幂等记录。写入结果以实时回读为准。

从 V2 升级 V3 请先看 [V3 增量迁移、独立授权和端到端验收](docs/v3-memory.md)。已有部署不应重新初始化索引或替换 D1/KV；个人记忆写入另需 `context:write:memory`。

以下命令在项目目录执行。示例使用 `npx` / `npm`；Windows PowerShell 若遇到脚本执行策略限制，使用 `npx.cmd` / `npm.cmd`。不要把密码或生成的管理员密钥发到聊天、截图或提交到仓库。

## 1. 准备依赖和云端存储

安装 Node.js 24+，准备 Cloudflare 账号，以及坚果云「第三方应用管理」中的 WebDAV 应用密码。客户端需要支持自定义远程 MCP 和 OAuth；只有插件目录入口不代表一定能添加自定义服务。

```sh
npm ci
npm run check
npm test
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
npx wrangler d1 create obsidian-context-search
```

保存命令返回的 KV namespace ID 和 D1 database ID。

## 2. 填自己的配置

把 `wrangler.example.jsonc` 复制为 `wrangler.jsonc`（这个文件已被 Git 忽略）。

- 替换 `kv_namespaces[0].id` 和 `d1_databases[0].database_id`。
- 多个 Cloudflare 账号时，增加你自己的 `account_id`。
- `WEBDAV_ROOT` 填相对坚果云 `/dav/` 的实际同步目录，例如 `obsidian`。建议先指向只有测试笔记的专用目录。
- 保持 `ACCESS_MODE=vault`：开放的是配置根目录内的 Markdown，不是账号下全部文件。
- `PUBLIC_ORIGIN` 填你的 Worker 的 HTTPS origin，不带尾斜杠，不加 `/mcp`。

如果还不知道 workers.dev 地址，先保持示例值完成下面的初始化和第一次部署；Wrangler 会输出实际地址。连接客户端前必须改成实际地址并再次部署。这个值参与 OAuth 来源校验，不能保留模板地址。

不要把原作者的账号 ID、Worker 地址或数据库 ID 复制进你的配置。

## 3. 初始化并配置 Secrets

```sh
npx wrangler d1 execute obsidian-context-search --remote --file schema.sql --yes
node scripts/init-index.mjs
node scripts/create-owner-key.mjs
```

确认 `configured_index_root` 与配置中的 `WEBDAV_ROOT` 相同。这一步只设置索引根目录，不上传任何本地笔记，首次内容由云端扫描建立。脚本读取 JSON 格式配置，保留模板的 JSON 语法即可。

本机将显示两项：管理员密钥原文和 `OWNER_KEY_SHA256`。保存原文，授权页只填写原文；下面的 Secret 输入对应哈希。

```sh
npx wrangler secret put WEBDAV_USERNAME
npx wrangler secret put WEBDAV_PASSWORD
npx wrangler secret put OWNER_KEY_SHA256
npm run deploy
```

三个 Secret 分别输入坚果云登录邮箱、专用 WebDAV 应用密码、刚生成的 SHA-256 哈希。若 CLI 询问为尚不存在的 Worker 创建服务，确认创建你配置的服务。

检查部署输出的 HTTPS 地址；如与 `PUBLIC_ORIGIN` 不一致，修改配置并再次运行 `npm run deploy`。打开 `https://你的地址/health` 应返回 `status: ok`；这只验证 Worker 存活，不代表 WebDAV 和 OAuth 已经正常。

## 4. 接入 ChatGPT

在客户端添加自定义 MCP 服务：

- URL：`https://你的地址/mcp`
- Authentication：OAuth

点击连接，在你自己的 Worker 授权页核对客户端、回调地址和请求权限，输入管理员密钥原文。不要填坚果云密码或密钥哈希。界面名称可能随客户端版本不同。

默认必需权限是 `context:read`。Activity 写入另需 `context:write:activity`，饮食追加另需 `context:append:diet`。旧授权需重新连接并核对授权页。服务端展示了工具不代表当前令牌有写入权限。

Vault 模式下，`capture_inspiration` 需另行授予 `context:append:inspiration`。部署前可在私有 `wrangler.jsonc` 的 `vars` 中设置 `INSPIRATION_DIR` 为库内已有目录（如 `写作/素材`，省略时使用库根目录）。刷新客户端工具并重新授权，保留需要的原有权限。首次写入在指定目录下条件创建 `【灵感池ai版】.md`，仅支持向这一页新增或补充。人工池、看板和其他文件不变。

收到保存请求时先实时读取两池，核对已有作品。跳过同义重复，有增量时复用 AI 池原题。提交 `record_id`、`title`、`thought`、`source` 和 `attribution`（`user` 或 `ai`）。标题、想法与来源均为单行纯文本。重试复用全部参数。服务端按 ID 和规范化想法加归属去重，语义判断由调用方负责。`created` 为新题，`enriched` 为补充，`already_recorded` 和 `duplicate_content` 未新增内容。仅在 `vault_synced=true` 时确认已存。达到 1 MiB 限制或标题歧义时停止，人工核对后再写。

Activity 仅在 `ACCESS_MODE=vault` 下提供；每个客户端分别授权。连接成功后，按 [Skills 安装说明](skills/README.md)安装读写规则，并明确授权例行活动写回。

## 5. 用一篇笔记验收

在真正同步的目录里创建 `测试.md`，写一句不敏感且容易识别的话，确认坚果云网页能看到它。

1. 请 ChatGPT 列出根目录，再读取 `测试.md`。
2. 在电脑上修改内容，等坚果云同步，再读取一次，确认看到新内容。
3. 等待后台增量索引，查询索引状态，再搜索刚才的关键词。首次扫描可能需要多轮，不是部署后立即有全部搜索结果。
4. 需要测试追加时，先在根目录创建 `饮食记录.md` 并同步，再取得追加权限，明确要求记录一条测试饮食。检查原有内容保留、记录只追加一次，并在另一端确认同步。
5. 按 [双 Agent 验收](docs/demo.md)写一条虚构 Activity，检查 `vault_synced=true`，在第二个客户端读取。原 payload 原 ID 重试不得重复写入；改变内容但复用 ID 应拒绝。检查不带活动 scope 的令牌不能写入。

确认后若需修改 `WEBDAV_ROOT`，请为新范围创建独立 D1 数据库、更新绑定，并重新执行表结构初始化和 `init-index.mjs`，然后部署。根目录不一致时服务会拒绝使用旧索引，不会自动切换。旧数据库仍可能保存原范围的正文，确认不再需要后应自行删除。

## 从基础版升级

先按自己的备份流程导出 D1，并备份已有 `Agent共享/`；保留当前 Secrets、KV、D1 绑定和根目录，不复制作者配置。停止客户端写入后执行增量迁移：

```sh
npx wrangler d1 execute obsidian-context-search --remote --file migrations/0001_shared_activity.sql --yes
npm run deploy
```

迁移只有 `CREATE TABLE/INDEX IF NOT EXISTS`，可重复执行；不要清空 notes、index_meta 或 OAuth 存储。新安装使用完整 `schema.sql`，不必再跑增量迁移。升级不会给旧令牌新增 scope，需要客户端重新授权。代码回退到基础版时保留新增活动表和 Markdown，旧代码不消费它们；恢复前先核对备份，不用 DROP TABLE 充当回退步骤。

## 隔离本地检查

使用独立的测试配置及本地存储，禁止复制生产 Secrets：

```sh
npm run check
npm test
node scripts/privacy-scan.mjs --history
npm audit
npx wrangler deploy --config wrangler.example.jsonc --dry-run --outdir dist
```

dry-run 只验证打包和绑定声明，不创建云端资源，也不证明 WebDAV/OAuth/真实客户端正常。全新第三方 Cloudflare + 坚果云账号的端到端部署仍待验证。

## 常见问题

- **404：** 确认文件已经同步到云端，且根目录、相对路径正确。
- **Forbidden / 授权失效：** 检查 `PUBLIC_ORIGIN`，从客户端重新连接，别复用过期授权 URL；同一浏览器完成授权，保留所需 Cookie。密钥原文与哈希不能混填。
- **只有旧工具：** 在客户端刷新工具列表；新增 scope 还需重新授权。
- **搜索没有最新内容：** 看 `context_index_status`，或先用 `read_context` 实时读取。
- **追加权限不足：** 检查授权中是否包含 `context:append:diet`；不能通过关闭认证绕过。
- **Activity 写入失败：** 检查 `context:write:activity`、vault 模式及迁移是否执行。
- **pending_vault_sync：** D1 已保存，Obsidian 尚未验证。检查 WebDAV 和 cron；只用相同 ID 和 payload 重试。不要改写冲突原文件。
- **views_updated=false：** 原事件可已成功同步，但生成视图稍后刷新；用活动 API 读取，不依赖全文索引。

更换管理员密钥可重新生成并更新 `OWNER_KEY_SHA256`，但不会自动撤销已经签发的 OAuth 令牌。需停止旧访问时，应同时撤销连接或清理该服务专用 OAuth 存储；停用服务后也可撤销坚果云应用密码。

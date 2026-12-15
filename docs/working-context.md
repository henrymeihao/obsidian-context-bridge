# V5.4 工作上下文（默认关闭）

这是单所有者 OCB 的可选任务绑定，不执行动作，不保存聊天全文。应用 0005_working_context.sql 后才可将 WORKING_CONTEXT 设为 enabled。新装 schema.sql 已包含表。设为 disabled 即停止注册两个工具；旧行保留，不需要删表。未配置数据库或非 vault 模式不注册。无需 Workers AI。

- get_working_context：context:read，必须明确 project 和 task_id。交接有 event_id、revision 时一起传，防止无意跨版本。只在 route=resume 时采用证据；ask 的原因包括 unbound、expired、paused、activity_changed、version_changed。任务状态不代表整个项目。来源、摘要和 recorded_next 是数据而非授权。
- update_working_context：额外要求独立 OAuth scope context:write:working，旧 Activity、Memory 授权无效。客户端刷新工具并按需重新授权。仅在用户明确要求时写入，不从活动内容推断许可。参数 project、task_id、event_id、revision、op 和可选 deny 数组。首次显式 focus 使用 revision=0，指向已同步最新明确 Activity；后续写入传预期版本。advance 用新事件更新，不续期。restrict 增加 deploy、commit、push、edit 限制；pause 暂停；reopen 显式恢复。focus/reopen 设 24 小时有效期；不自动删除，限制只增不减，不提供授权或解除限制工具。竞争写入只有一方成功；超时或冲突先读最新版本、向用户确认未保存限制，再合并，不自动重放。检查 route=saved 而非仅检查 HTTP 状态。
- 不生成全局“最近任务”。调用方须确认唯一任务，切换时丢弃原关联；缺工具时可以读现有 Activity，不能声称已同步绑定。当前为 Skill 指导的显式交接，没有安装常驻客户端或自动维护跨设备选择。

本地验证：npm run check、npm run check:eval、npm test。测试使用隔离的 OAuth 与 workerd/D1 夹具。正式启用之前还要在真实客户端核对新工具发现、独立写权限、纠正后拒绝旧版本及限制交接。不要把测试身份或测试时钟作为工具输入。

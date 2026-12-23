# 从前端查询定位 Codex 分支

定位目标是当前前端选中的线程。本文沿用 usage-analysis 的 sessionId 命名，含义为 Codex thread ID。计费来源和当前展示分支可能不同，参见 [会话关系与用量归因](codex-lineage.md)。

## 来源、可靠性与匹配策略

| 来源 | 能确认什么 | 如何使用 |
| --- | --- | --- |
| 本仓库 hook-queue、hook-queue-consumer | 普通 Stop 队列保留 session_id、turn_id、transcript_path、可空 cwd/model 及本机 recordedAt | 路径用于后端读文件。按元数据 id 和已完成 turn 交叉检查。入队时间不能证明前端选中了该轮次。 |
| JSONL session_meta | payload.id 标识文件所属线程。session_id 可由根线程和子代理共享 | 使用 id 作为 rolloutId。不要用 session_id、文件名、父 ID 或工作区替代。 |
| task_started、turn_context、task_complete、token_usage_record | turn_id 可跨文件重复。用量明细可另带 thread_id、session_id、root_turn_id、response_id | 用 thread_id 校验用量归属。root_turn_id、parentTurnId 描述执行关系。token_count 只有 info、rate_limits 等字段时不能单独定分支。 |
| Desktop | 本仓库 widget-overlay 和 widget-session 测试覆盖 app://-/thread/<id>、无 ID 的 index.html、选中编辑器附近的 data-above-composer-conversation-id，以及 conversation/thread/session 相关属性 | 这是适配器线索，未对运行中的 Desktop 做实时验证。只采集当前可见对话，路由和当前编辑器 ID 冲突时停止。侧栏链接、任意 URL 子串、历史消息节点均可能属于其他线程。 |
| Desktop 消息 | 现有 messageMarker 会处理 Markdown、实体和空白，messageRect 还会搜索文本前缀 | 用于页面标记。仅在双方有同一用户消息时本地比较完整文本，重复提问、引用和继承历史都可能相同。 |
| Orca 1.4.312 | 实测 worktree list 提供 id、path、branch、parentWorktreeId 等，agent list 提供 orcaSessionId、worktreeId、workspace、agent、state、updatedAt、lastAssistantMessage 等 | worktreeId 可关联工作树路径。两张列表没有已验证的 Codex thread ID 映射。Orca ID、工作树父子关系、最后回复及运行状态都不能确定 Codex 分支。检查 truncated，列表不全时不能断言唯一。 |
| dsh-tui 0.20.2 | 安装包 lib/types/backends/codex/session/session.js 从 thread.id 读取 threadId，resume 用 target.sessionId，session.ready 及 ref 返回 sessionId: threadId，fork/rewind 可返回新 ID | 仅对已确认的 Codex 后端使用当前 ref 的 sessionId。切换、清空或派生后重新获取。不能推广到其他 backend 或 TUI 自身标识。 |

本机只读抽样仅汇总字段和相等关系。首轮 358 个 JSONL 各有一条 session_meta，3 个 turn_context.turn_id 跨文件重复，3 个 source.subagent.thread_spawn，1 个 forked_from_id。后续快照 359 个文件中 186 个 id 与 session_id 不同，6167 条 token_usage_record 的 thread_id 均与文件 id 相同，其中 546 条 session_id 不同。样本持续增长，这些计数不构成格式保证。

## 多级 fork、子代理和 side

[协议结构](https://github.com/openai/codex/blob/254fb6369c0ee81c68cdcf0c996116e7156410a4/codex-rs/protocol/src/protocol.rs)区分根 session_id、线程 id、逻辑 fork 来源 forked_from_id 和子代理 parent_thread_id。多次 fork 应保留每个分支及其可见历史，沿 history_base 读取冻结前缀。lineage.parentSessionId、kind、attached 说明关系，不能自动跳到父线程。turn.originSessionId 表示原始执行位置，inherited 表示继承。子代理还可核对 source.subagent.thread_spawn.parent_thread_id，不能仅因共享 rootTurnId 就合并会话。

[官方 TUI 分发代码](https://github.com/openai/codex/blob/254fb6369c0ee81c68cdcf0c996116e7156410a4/codex-rs/tui/src/chatwidget/slash_dispatch.rs)将 /btw 和 /side 都交给 side conversation 流程，带问题和空命令均如此。命令名无法区分存储模式。[存储选择及回退](https://github.com/openai/codex/blob/254fb6369c0ee81c68cdcf0c996116e7156410a4/codex-rs/tui/src/app_server_session.rs)和[历史读取](https://github.com/openai/codex/blob/254fb6369c0ee81c68cdcf0c996116e7156410a4/codex-rs/tui/src/app_server_session/side_chat_history.rs)支持以下区别。

- Attached 有自己的 thread ID。实测一个 attached_thread=true 的 rollout 有 forked_from_id，无 parent_thread_id，有一条 thread_id 对应该分支的 token_usage_record。不能由此推断触发命令。
- Temporary 也有独立的运行时 thread ID。可从在线 fork 请求及响应关联父子，只有实际收到对应的用量事件时才能报告。没有磁盘 rollout，离线无法据父线程补算。其他客户端的 side 标签需要各自的证据。

## 纯函数契约

resolveSession(query, sessions) 接收可信后端记录数组。可传 listSessions() 摘要、session() 详情或逐轮记录。按轮查询时提供完整分支集合及 turns、activeTurn，包含继承轮。摘要和截断历史不能证明 turn 全局唯一。可选 rolloutId 是从元数据读取的线程 id，必须与记录 sessionId 一致。适配器应先隔离错误记录。

请求接受非空字符串 sessionId、rolloutId、turnId、cwd、model、at、message。at 使用带时区的 ISO 时间，比较同一轮起止闭区间，只有一个端点时仅匹配该时刻。cwd 使用规范化绝对路径相等。message 仅在进程内与 lastUserMessage 或 message 折叠空白后比较，不进入 URL、日志或响应。摘要通常无消息，调用方不要强行附加。所有提供的条件都必须满足。

返回 status、reason、sessionId 和去重排序的 candidates（仅 ID）。仅 matched 具有非空 sessionId。精确 ID 未命中不降级，冲突返回 conflict，证据不存在返回 unmatched。无效输入返回 invalid。共享 turn 即使弱条件缩至一项也保持 ambiguous，只有继承副本时返回 insufficient。单个弱条件不足，多个弱条件只产生 candidate 或 ambiguous。不得依据活跃、最新、排序或唯一工作区自动打开候选。


## 接入方式

Web 使用明确选择的会话 ID。dsh-TUI 只在 Codex 后端启用时取宿主线程 ID。Orca 用工作区范围列出会话，只有 SDK 返回的 ID 与 Codex thread ID 完全相同才显示关联。Desktop 提取当前可见对话标识并交给本机后端确认。URL 与可见编辑器冲突或可见会话不唯一时，浮窗不展示任何会话用量。

本地接口 `POST /api/session/resolve` 接受上述线索 JSON，只返回解析状态、原因和候选 ID。前端应只在有明确匹配或用户选择后调用 `GET /api/session?id=…&recover=1`。现有索引有保留上限，单靠 turn ID 的匹配在 HTTP 层仍只作为候选。会话查询支持 `lineage`、`historyStatus`、逐轮来源和嵌套子代理诊断。临时 side 的实时事件采集还需要接入拥有该线程的 app-server 连接。

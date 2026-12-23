# Codex 会话关系与用量归因

本机证据来自 Windows Codex CLI 0.177.4 的 rollout 跟 SQLite 表结构。这次核对只记录字段、事件类型和关系是否存在。

## 会话和轮次定位

| 场景 | 可用标识和边界 |
| --- | --- |
| 前端选中一个对话或分支 | 使用该分支自己的 thread ID。JSONL 的首条 `session_meta.payload.id` 是 rollout 所属线程。新版 `session_meta.payload.session_id` 可由根线程及其子代理共享。用 `(thread ID, turn ID)` 定位一次执行。 |
| Stop Hook 或离线队列 | 用 `transcript_path` 找文件，用 Hook 的 `session_id` 和 `turn_id` 校验目标。队列以已结束的匹配轮次为写入条件，写入成功后再删除事件。正式 Hook 支持 `SubagentStart` 和 `SubagentStop`，子代理 Hook 的公共 `session_id` 指父会话，并另外提供 `agent_id`。`SubagentStop` 的 `agent_transcript_path` 可为空。当前队列处理普通 Stop。 |
| 持久化 fork | `forked_from_id` 和 `forked_from_ordinal_exclusive` 是逻辑来源及其排他边界。`history_base.thread_id`、`end_ordinal_exclusive` 和 `end_byte_offset` 指实际冻结的历史前缀。多级 fork 可能直接引用更早的祖先 rollout。查询层可保留即时父线程，读取历史时沿实际前缀逐级解析。 |
| 子代理 | 独立 rollout 可用 `source.subagent.thread_spawn.parent_thread_id` 或 `session_meta.payload.parent_thread_id` 标识直接父线程。`task_started.turn_attribution.parent_turn_id` 标识直接父轮。`root_turn_id` 只有在与已知直接父线程的根轮精确匹配时才可补充归因。`subagent_history_start_ordinal` 之前的记录可能是种子上下文。 |
| 已保存的 side 对话 | 本机观察到独立 rollout 带有 `attached_thread: true`、`forked_from_id` 和 `history_base`。SQLite 的 `threads.attached_thread_parent_id` 也记录附着关系。它和子代理生成图属于不同关系。 |
| 临时 `/btw` 或 `/side` | 公开 TUI 源码中两个命令走同一 side 流程，临时模式用 `thread/fork` 创建独立的 ephemeral thread。在线可使用 fork 请求与返回的线程 ID，以及 app-server 的通用线程、轮次和用量通知。临时模式没有磁盘 rollout，应用退出或线程卸载后，现有离线解析无法重建。当前公开源码也提供 Attached 存储和 Temporary 回退路径。 |

正式接口参考 [Codex Hooks](https://developers.openai.com/codex/hooks)、[app-server 协议](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)、[`thread/fork` 参数](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/thread.rs)、[线程存储关系与历史前缀](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/types.rs)、[TUI 命令](https://github.com/openai/codex/blob/main/codex-rs/tui/src/slash_command.rs)和 [TUI side 存储策略](https://github.com/openai/codex/blob/main/codex-rs/tui/src/app_server_session.rs)。

本机只读检查还确认了 `state_5.sqlite` 的 `threads.id`、`rollout_path` 和 `thread_spawn_edges(parent_thread_id, child_thread_id, status)`，以及 `thread_history_1.sqlite` 的 `thread_turns(thread_id, turn_id, root_turn_id, rollout_ordinal, rollout_end_ordinal)`。生成图可确认线程层父子关系，具体父轮仍需轮次归因字段。数据库和 JSONL 布局属于版本相关实现，目前靠 JSONL 恢复。 [Codex 状态索引实现](https://github.com/openai/codex/blob/main/codex-rs/state/src/runtime/threads.rs)

## 后端视图

- `lineage.parentSessionId` 保留直接父线程，`lineage.historyBase` 保留历史所在的线程和排他边界，`lineage.attached` 标记已附着的 fork。继承轮按完成事件的 ordinal 截断，携带 `originSessionId` 和 `inherited`，在全局校准中按原始线程和轮次只计算一次。
- `turn.subagents` 提供多子代理及嵌套层级，包含每轮运行状态、直接父轮、用量来源和关联依据。能确认父线程但缺少父轮依据的记录进入 `unattributedSubagents`。子代理用量单列，父线程对它的覆盖程度保持未知。
- `token_usage_record.thread_id`、`turn_id`、`turn_token_usage` 和 `thread_token_usage` 用于区分所属线程、单轮用量及累计；`token_count.info.total_token_usage` 只有在存在可用基线时才用于计算增量。账户额度快照仍可查看，已知并发的区间不参与单模型校准。
- 缺少父线程或可信分叉点时，`historyStatus` 标明缺口。保留的前缀仅覆盖能确认完成的轮次。旧日志中的历史副本若缺少归属标识、原始轮次信息或可匹配的父记录，不能可靠还原。只有 `cwd`、相近时间、标题或消息正文时，查询层应返回候选或未知状态。

# Orca Desktop · Codex 用量

面板位于 Orca 右侧活动栏，按当前本地工作区及其子目录列出 Codex 历史和活跃会话。每条会话用进度条和百分比显示会话合计及当前轮或上一轮的 5h 和 1w 配额占用。默认每段表示 20%，只显示已用到的段。每行最多五段，超过 100% 后自动换行。点击刷新按钮旁的小图标可在横向五段、旧版单条和纵向分段之间循环。纵向分段每条表示 20%，满条超过三条时合并为「满条 ×数量」，余量在下一行显示。该设置与 dsh-TUI 插件共享。会话卡片显示首条提示词、最近可用的智能体回复摘要、模型、更新时间和用量。点击卡片任意位置可展开或收起会话 ID、关联状态和 Token 明细。“无 5h 窗口”来自后端的 `quotaWindows.primary = "unlimited"`。窗口状态未知与窗口存在但尚无估值分别显示。

## 安装和启动

需要 Orca Desktop 1.4.312 或更新版本，以及包含工作区用量 API 和 `--headless` 的 Codex Usage Widget 后端。

1. 在 Windows 上先直接运行一次新版 `dist/CodexUsageWidget.exe`，登记启动器位置。也可在 Orca 的启动环境中设置 `CODEX_USAGE_WIDGET_EXE` 为该 EXE 的绝对路径。
2. 在 Orca 的 **Settings → Plugins** 启用插件，选择本地文件夹 `plugins/orca`。也可从项目根目录运行 `orca plugin dev load ./plugins/orca --json`，审阅 Orca 返回的授权并按提示使用其指纹。本插件需要 `trusted-worker`、`workspace:read` 和 `agent:read`。
3. 聚焦一个本地工作区，在右侧活动栏打开 **Codex 用量**。面板打开时每 15 秒刷新，也可手动刷新。无应用界面接入且无前端请求约两分钟后，后端会退出。可见面板读取用量时会复用已有后端，离线时会尝试以 `--headless` 启动。启动失败后，轮询不会反复启动，可点击「启动用量后端」重试。

## 接口与证据

- Orca 1.4.312 随应用分发的 `shared/plugins/contributions/plugin-contribution-points.js` 将 `contributes.panels` 定义为侧栏面板，列出的扩展点中没有聊天内嵌槽位。随附的 `orca-host.d.ts` 和 `orca.d.ts` 提供工作区焦点和代理状态，未提供聊天焦点或对应会话 ID。因此可在聊天旁同时打开右侧的 **Codex 用量** 面板，查看活跃和已关联的会话。 [Orca 插件 Manifest](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-manifest.md) · [Orca 插件 Host API](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md)
- Orca 1.4.312 的 `orca plugin create --template worker-panel` 和生成的 `orca/host`、`orca/worker` 类型提供 `contributes.panels`、组件 UI、`plugin.request` 和 `orca.panels.handle`。请求由 Orca 在其受信任 Node 进程中转交本插件 worker。worker 向固定的 `http://127.0.0.1:47839` 发 GET 请求，拒绝重定向，依赖后端保持回环监听。页面不用浏览器跨域请求，也无需 CORS 配置。可见面板请求用量失败时，worker 可启动本机 EXE。 [Orca 插件编写指南](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)
- worker 通过 `workspace.readContext` 的 `workspaceId` 精确匹配 `workspace.list` 的工作区及路径。没有可确认的路径时显示状态。远程工作区不查询这台机器上的后端。
- 列表使用 `GET /api/sessions?cwd=...`，详情使用 `GET /api/session?id=...&recover=1&preview=1`。运行中由后端报告的活跃轮次识别。仅当同一工作区的 `agents.list` 返回 Codex 代理且其 `sessionId` 与某会话完全相同，才显示 Orca 关联，并可在缺少对话提示词和后端标题时使用代理标题。公开 SDK 提供工作区的代理列表，未提供聚焦的 Codex 聊天 ID。没有匹配时仍显示会话列表。 [Orca 插件 Host API](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md)

## 验证

以下 Orca 命令是离线检查，无需加载插件到当前 Orca 配置。

```powershell
orca --version
orca plugin validate ./plugins/orca --json
orca plugin inspect ./plugins/orca --json
orca plugin test ./plugins/orca --json
orca plugin check ./plugins/orca --json
```

安装后可在有历史会话的本地工作区对照两条后端接口验证列表和百分比，再切换到其他工作区、打开详情并启动一次 Codex 轮次，验证范围切换与刷新。可用只有周额度的账号验证“无 5h 窗口”，或用 `orca plugin check` 的 `ready` 夹具观察该状态。

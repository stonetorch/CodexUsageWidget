# dsh-TUI 的 Codex 用量面板

已核对 Windows 本机启动器和 `dsh-tui` profile，二者均为 `@deepseek-harness-tui/dsh-tui` 0.20.2。插件使用公开的 Cordis bundle patch、`ctx.tuiPanels.register` v1 和 `host.snapshot().sessionId`。安装版的 Codex adapter 将 app-server 的 `thread.id` 原样传给该快照。快照不提供后端类型，插件只在显式启动 Codex 的进程中注册。

## 安装与使用

从仓库根目录运行以下命令，将本地 bundle 加入自己的 dsh-TUI profile。

```powershell
dsh plugin --profile dsh-tui add file:./plugins/dsh-tui
dsh-tui --backend codex
```

在全屏且内容区至少 93 列时，输入 `/panel`，选择 **Codex 用量**。侧栏先显示 5h/1w 配额消耗百分比、会话合计以及当前轮或上一轮的用量。选中面板后按 `d`，也可点击“展开详情”。这些是用量估计，配额百分比以完整额度窗口为单位。`会话合计` 和第一行配额直接对应后端的会话汇总。进行中的轮次由后端通过 `activeTurn` 单独提供。

0.20.2 的公共状态栏接口没有当前会话快照，侧栏的 compact 描述符只校验、不渲染。因此用量摘要出现在已打开的侧栏内。侧栏关闭时停止查询。通过记忆中的后端启动时，请显式传入 `--backend codex`。

## 本地服务

先运行支持会话查询 API 的 Codex Usage Widget。支持 headless 模式的构建可运行 `CodexUsageWidget.exe --headless`。插件会在侧栏打开时每约 5 秒请求一次 `GET http://127.0.0.1:47839/api/session?id=<thread-id>&recover=1`。服务需要返回与请求相同的 `sessionId`、`usageSummary`、`quotaEstimate`、`activeTurn`、按时间正序的 `turns`、以及 `quotaWindows.primary/secondary`。仅有 `/hook` 的旧构建需要更新共享后端。未知会话应返回 `404 {"error":"session-not-found"}`。线程尚未落盘，或 Codex 的 transcript 位于服务未配置的目录时，恢复可能没有记录。

插件仅使用当前面板的线程 ID 并拒绝缺失或异常 ID。额度窗口为 `unlimited` 时显示“不限”，为 `unknown` 或缺少状态时显示“未知”。服务启动由使用者控制，面板 API 没有声明后端进程的启动接口。

本地测试可执行 `node plugins/dsh-tui/usage.test.mjs`。

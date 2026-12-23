# dsh-TUI 的 Codex 用量面板

已核对 Windows 本机启动器和 `dsh-tui` profile，二者均为 `@deepseek-harness-tui/dsh-tui` 0.20.2。插件使用公开的 Cordis bundle patch、`ctx.tuiPanels.register` v1 和 `host.snapshot().sessionId`。安装版的 Codex adapter 将 app-server 的 `thread.id` 原样传给该快照。快照不提供后端类型，插件只在显式启动 Codex 的进程中注册。

## 安装与使用

从仓库根目录运行以下命令，将本地 bundle 加入自己的 dsh-TUI profile。

```powershell
dsh plugin --profile dsh-tui add file:./plugins/dsh-tui
dsh-tui --backend codex
```

输入框上方会显示一行摘要，例如 `5h/1w  合计 ≈5%/≈1.25%  当前 ≈1%/≈0.25%`。两组数值都按 5h、1w 排列。空闲时显示上一轮。标记 `*` 表示会话历史仅有部分记录，`†` 表示合计在至少一个窗口尚未计入当前轮。

在全屏且内容区至少 93 列时，可点击摘要，或输入 `/panel` 选择 **Codex 用量**。侧栏把 5h 和 1w 分行显示。默认每段表示 20%，只显示已用到的段。每行最多五段，超过 100% 后自动换行。点击右上角的小图标或按 `m` 可在横向五段、旧版和纵向分段之间循环。纵向分段每条表示 20%，满条超过三条时合并为「满条 ×数量」，余量单独显示。该设置与 Orca 插件共享。按 `d` 或点击“展开详情”可查看 Token 合计和明细。

0.20.2 的状态栏组件没有会话快照。摘要从本地会话登记文件 `~/.dsh-tui/inject/servers.json` 读取当前进程唯一的 Codex 线程 ID。登记文件不可用时，可从侧栏查看用量，侧栏直接使用宿主提供的会话 ID。通过记忆中的后端启动时，请显式传入 `--backend codex`。

## 本地服务

在 Windows 上先直接运行一次新版 `CodexUsageWidget.exe`，登记启动器位置。也可在 dsh-TUI 的启动环境中将 `CODEX_USAGE_WIDGET_EXE` 设为 EXE 的绝对路径。后端离线时，在「Codex 用量」侧栏点击「启动用量后端」或按 `s`，插件会以 `--headless` 启动服务并刷新侧栏。已有后端可直接复用。

摘要和已打开的侧栏使用约 5 秒的刷新间隔，请求 `GET http://127.0.0.1:47839/api/session?id=<thread-id>&recover=1`。服务需要返回与请求相同的 `sessionId`、`usageSummary`、`quotaEstimate`、`activeTurn`、按时间正序的 `turns`、以及 `quotaWindows.primary/secondary`，可提供 `conversationQuotaEstimate` 以显示含当前轮的会话估计。未知会话应返回 `404 {"error":"session-not-found"}`。线程尚未落盘，或 Codex 的 transcript 位于服务未配置的目录时，恢复可能没有记录。

插件仅查询当前线程并拒绝缺失或异常 ID。额度窗口为 `unlimited` 时显示“不限”。窗口状态未知或缺失时，仍会呈现后端已提供的有效估算。缺少有效估算时显示“未知”。

本地测试可执行 `node plugins/dsh-tui/usage.test.mjs`。

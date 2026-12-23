import { discoverSessionId, displayRows, requestUsage, sessionIdOf, setQuotaBarMode, statusSummary } from "./usage.mjs";
import { startBackend } from "./backend-start.mjs";

export const name = "codex-usage-panel";
export const inject = ["tuiPanels", "tuiStatus"];

const REFRESH_MS = 5000;
const BAR_MODES = ["horizontal", "classic", "segmented"];
const BAR_ICONS = { horizontal: "▥", classic: "▬", segmented: "▤" };

function UsageStatus({ React, ui, openDetails }) {
  const { createElement: h, useEffect, useState } = React;
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let sessionId = null;
    let timer;
    async function refresh() {
      const current = await discoverSessionId();
      if (signal.aborted) return;
      if (current !== sessionId) {
        sessionId = current;
        setResult(null);
      }
      if (sessionId) {
        const usage = await requestUsage(sessionId, signal);
        const confirmed = await discoverSessionId();
        if (signal.aborted) return;
        setResult(confirmed === sessionId ? usage : null);
      }
      timer = setTimeout(refresh, REFRESH_MS);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  if (!result) return null;
  return h(ui.Box, { onClick: openDetails },
    h(ui.Text, { color: result.session ? "cyan" : undefined, dimColor: !result.session, wrap: "truncate" },
      result.session ? statusSummary(result.session) : result.message));
}

function SessionUsage({ React, ui, host, sessionId, width }) {
  const { createElement: h, useEffect, useRef, useState } = React;
  const clock = ui.useAnimationTime(REFRESH_MS);
  const [result, setResult] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [modeError, setModeError] = useState(false);
  const startup = useRef(null);
  const toggleDetails = () => setExpanded((value) => !value);

  useEffect(() => () => startup.current?.abort(), []);

  async function wakeBackend() {
    if (startup.current) return;
    const controller = new AbortController();
    startup.current = controller;
    setStarting(true);
    setStartError(null);
    const status = await startBackend().catch(() => "failed");
    if (controller.signal.aborted) return;
    startup.current = null;
    setStarting(false);
    if (status === "ready") setRefresh((value) => value + 1);
    else setStartError(status === "missing"
      ? "找不到启动器。请先运行一次 CodexUsageWidget.exe，或设置 CODEX_USAGE_WIDGET_EXE。"
      : "用量后端启动失败。请检查 launcher.log 后重试。");
  }

  useEffect(() => {
    if (switching) return;
    const controller = new AbortController();
    void requestUsage(sessionId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setResult(value);
    });
    return () => controller.abort();
  }, [sessionId, clock, refresh, switching]);

  const session = result?.session;
  const mode = session?.quotaBarMode;
  const modeIndex = BAR_MODES.indexOf(mode);
  const hasDetails = Boolean(session);
  const canStart = result?.offline === true;
  async function switchMode() {
    if (switching || modeIndex < 0) return;
    const next = BAR_MODES[(modeIndex + 1) % BAR_MODES.length];
    setSwitching(true);
    setModeError(false);
    const saved = await setQuotaBarMode(next);
    if (saved) setResult((previous) => previous?.session
      ? { session: { ...previous.session, quotaBarMode: next } } : previous);
    else setModeError(true);
    setSwitching(false);
  }
  useEffect(() => {
    if (!hasDetails && !canStart) return;
    return host.onKey((event) => {
      if (event.key.ctrl || event.key.meta || event.key.super) return;
      if (event.input === "d" && hasDetails) {
        event.preventDefault();
        setExpanded((value) => !value);
      } else if (event.input === "m" && mode) {
        event.preventDefault();
        void switchMode();
      } else if (event.input === "s" && canStart) {
        event.preventDefault();
        void wakeBackend();
      }
    });
  }, [host, hasDetails, canStart, mode, switching]);

  const rows = session ? displayRows(session, expanded, width)
    : [(canStart && startError) || result?.message || "正在读取会话用量…"];
  return h(ui.Box, { flexDirection: "column", width },
    mode && h(ui.Box, { justifyContent: "flex-end", flexShrink: 0 },
      h(ui.Box, { onClick: switchMode },
        h(ui.Text, { color: "cyan", dimColor: switching }, BAR_ICONS[mode]))),
    modeError && h(ui.Text, { color: "ansi:yellow" }, "切换进度条显示失败"),
    ...rows.map((line, index) => h(ui.Box, { key: index, flexShrink: 0 },
      h(ui.Text, { wrap: "wrap" }, line))),
    hasDetails && h(ui.Box, { onClick: toggleDetails },
      h(ui.Text, { color: "cyan" }, expanded ? "收起详情 [d]" : "展开详情 [d]")),
    canStart && h(ui.Box, { onClick: wakeBackend },
      h(ui.Text, { color: "cyan" }, starting ? "正在启动…" : "启动用量后端 [s]")),
  );
}

function UsagePanel(props) {
  const { React, ui, host, visible } = props;
  if (!visible) return null;
  const sessionId = sessionIdOf(host.snapshot());
  if (!sessionId) return React.createElement(ui.Text, null, "等待 Codex 会话");
  return React.createElement(SessionUsage, { ...props, key: sessionId, sessionId });
}

export function apply(ctx) {
  // The public panel snapshot carries a session ID but no backend discriminator.
  if (process.env.DSH_TUI_BACKEND?.trim().toLowerCase() !== "codex") return;
  ctx.tuiPanels.register({ apiVersion: 1, id: "usage", title: "Codex 用量", component: UsagePanel });
  ctx.tuiStatus?.registerView?.({
    key: "codex-usage",
    maxRows: 1,
    component: (props) => props.React.createElement(UsageStatus, {
      ...props,
      openDetails: () => ctx.tuiPanels.open("usage"),
    }),
  });
}

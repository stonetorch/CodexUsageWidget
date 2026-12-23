import { discoverSessionId, displayRows, requestUsage, sessionIdOf, statusSummary } from "./usage.mjs";

export const name = "codex-usage-panel";
export const inject = ["tuiPanels", "tuiStatus"];

const REFRESH_MS = 5000;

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
  const { createElement: h, useEffect, useState } = React;
  const clock = ui.useAnimationTime(REFRESH_MS);
  const [result, setResult] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const toggleDetails = () => setExpanded((value) => !value);

  useEffect(() => {
    const controller = new AbortController();
    void requestUsage(sessionId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setResult(value);
    });
    return () => controller.abort();
  }, [sessionId, clock]);

  const session = result?.session;
  const hasDetails = Boolean(session);
  useEffect(() => {
    if (!hasDetails) return;
    return host.onKey((event) => {
      if (event.input !== "d" || event.key.ctrl || event.key.meta || event.key.super) return;
      event.preventDefault();
      setExpanded((value) => !value);
    });
  }, [host, hasDetails]);

  const rows = session ? displayRows(session, expanded, width) : [result?.message ?? "正在读取会话用量…"];
  return h(ui.Box, { flexDirection: "column", width },
    ...rows.map((line, index) => h(ui.Box, { key: index, flexShrink: 0 },
      h(ui.Text, { wrap: "wrap" }, line))),
    hasDetails && h(ui.Box, { onClick: toggleDetails },
      h(ui.Text, { color: "cyan" }, expanded ? "收起详情 [d]" : "展开详情 [d]")),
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

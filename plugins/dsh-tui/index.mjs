import { displayRows, requestUsage, sessionIdOf } from "./usage.mjs";

export const name = "codex-usage-panel";
export const inject = ["tuiPanels"];

function SessionUsage({ React, ui, host, sessionId }) {
  const { createElement: h, useEffect, useState } = React;
  const clock = ui.useAnimationTime(5000);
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

  const rows = session ? displayRows(session, expanded) : [result?.message ?? "正在读取会话用量…"];
  return h(ui.Box, { flexDirection: "column" },
    ...rows.map((line, index) => h(ui.Text, { key: index }, line)),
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
}

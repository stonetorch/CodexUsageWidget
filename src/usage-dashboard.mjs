export const dashboardHtml = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codex 用量</title>
<style>
:root { color-scheme: light dark; font: 15px/1.5 "Segoe UI", "Microsoft YaHei", sans-serif; background: Canvas; color: CanvasText; --border: color-mix(in srgb, CanvasText 20%, Canvas); --surface: color-mix(in srgb, CanvasText 4%, Canvas); }
* { box-sizing: border-box; }
body { margin: 0 auto; padding: 32px 20px; max-width: 1140px; }
header, .heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px 24px; }
h1 { margin: 0; font-size: 28px; }
h2 { margin: 0 0 12px; font-size: 17px; }
p { margin: 0; }
small, .secondary { color: color-mix(in srgb, CanvasText 70%, Canvas); }
.layout { display: grid; grid-template-columns: minmax(210px, 275px) minmax(0, 1fr); gap: 24px; margin-top: 24px; }
aside, section { border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
form { display: flex; gap: 6px; }
input, button { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px; }
input { width: 100%; min-width: 0; }
button { cursor: pointer; }
#sessions { display: grid; gap: 5px; margin-top: 12px; }
.session { text-align: left; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session[aria-current] { outline: 2px solid Highlight; outline-offset: -2px; }
article { min-width: 0; display: grid; align-content: start; gap: 14px; }
#metadata { overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(125px, 1fr)); gap: 12px; margin: 12px 0 0; }
dt, th { font-weight: 500; font-size: 13px; }
dd { margin: 3px 0 0; font-variant-numeric: tabular-nums; font-size: 17px; }
.table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; white-space: nowrap; font-variant-numeric: tabular-nums; }
th, td { padding: 8px; text-align: left; border-bottom: 1px solid var(--border); }
details summary { cursor: pointer; }
@media (max-width: 660px) { .layout { grid-template-columns: 1fr; } #sessions { max-height: 210px; overflow: auto; } }
</style>
<header><h1>Codex 用量</h1><div class="secondary" id="limits">正在读取账户额度…</div></header>
<main class="layout">
<aside><h2>最近会话</h2><form><input id="session-id" aria-label="会话 ID" placeholder="输入会话 ID" required><button>查询</button></form><div id="sessions"></div></aside>
<article>
<p id="status" role="status"></p>
<section id="metadata" hidden><h2>会话用量</h2><p class="secondary" id="identity"></p><dl id="totals"></dl></section>
<section id="history" hidden><h2>逐轮用量</h2><div class="table"><table><thead><tr><th>轮次</th><th>模型</th><th>Token</th><th>5 小时额度</th><th>每周额度</th></tr></thead><tbody id="turns"></tbody></table></div></section>
</article>
</main>
<script src="/dashboard.js" defer></script>
</html>`;

function dashboard() {
  const element = (id) => document.getElementById(id);
  const integer = new Intl.NumberFormat("zh-CN");
  const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 });
  const dateText = (date) => date ? new Date(date).toLocaleString() : "—";
  const numberText = (value) => value == null ? "—" : integer.format(value);
  const quotaText = (estimate) => {
    if (estimate?.percent == null) return "—";
    return (estimate.source === "observed-lower-bound" ? "至少 " : "约 ") + decimal.format(estimate.percent) + "%";
  };
  const metrics = (summary, quota) => [
    ["总 Token", (summary?.approximate ? "约 " : "") + numberText(summary?.totalTokens)],
    ["未缓存输入", numberText(summary?.uncachedInputTokens)],
    ["缓存输入", numberText(summary?.cachedInputTokens)],
    ["缓存写入", numberText(summary?.cacheWriteInputTokens)],
    ["输出", numberText(summary?.outputTokens)],
    ["推理输出", numberText(summary?.reasoningOutputTokens)],
    ["缓存命中率", summary?.cacheHitRate == null ? "—" : decimal.format(summary.cacheHitRate * 100) + "%"],
    ["参考消耗", summary?.referenceCost == null ? "—" : decimal.format(summary.referenceCost)],
    ["5 小时额度", quotaText(quota?.primary)],
    ["每周额度", quotaText(quota?.secondary)],
  ];
  function fillMetrics(list, summary, quota) {
    list.replaceChildren(...metrics(summary, quota).map(([label, value]) => {
      const entry = document.createElement("div");
      const title = document.createElement("dt");
      const content = document.createElement("dd");
      title.textContent = label;
      content.textContent = value;
      entry.append(title, content);
      return entry;
    }));
  }

  let selected = new URLSearchParams(location.search).get("session") || "";
  let shouldRecover = Boolean(selected);
  let refreshing = false;
  let lastSessionJson = "";
  let lastListJson = "";
  let lastLimitsAt = -Infinity;

  function select(id) {
    selected = id;
    shouldRecover = true;
    const url = new URL(location.href);
    url.searchParams.set("session", id);
    history.replaceState(null, "", url);
    markSelected();
    void refresh();
  }

  function markSelected() {
    for (const button of element("sessions").querySelectorAll("button")) {
      if (button.dataset.id === selected) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  async function request(url) {
    const response = await fetch(url);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("本地服务返回 " + response.status);
    return response.json();
  }

  function renderSession(session) {
    element("metadata").hidden = !session;
    element("history").hidden = !session;
    element("status").textContent = session ? "" : selected ? "未找到这个会话。" : "等待本地会话记录。";
    if (!session) return;
    const partial = session.quotaEstimate?.primary?.partialHistory || session.quotaEstimate?.secondary?.partialHistory;
    element("identity").textContent = [session.model, session.cwd, session.sessionId, partial ? "额度估算仅覆盖已记录轮次" : null]
      .filter(Boolean).join(" · ");
    fillMetrics(element("totals"), session.usageSummary, session.quotaEstimate);
    const rows = [...session.turns].reverse().map((turn) => ({ turn, active: false }));
    if (session.activeTurn) rows.unshift({ turn: session.activeTurn, active: true });
    const expanded = new Set([...element("turns").querySelectorAll("details[open]")].map((item) => item.dataset.id));
    element("turns").replaceChildren(...rows.map(({ turn, active }) => {
      const row = document.createElement("tr");
      const details = document.createElement("details");
      details.dataset.id = turn.turnId;
      details.open = expanded.has(turn.turnId);
      const title = document.createElement("summary");
      title.textContent = active ? "运行中" : dateText(turn.completedAt);
      const list = document.createElement("dl");
      fillMetrics(list, turn.usageSummary, turn.quotaEstimate);
      details.append(title, list);
      row.insertCell().append(details);
      for (const value of [turn.model || "—", numberText(turn.usageSummary?.totalTokens),
        quotaText(turn.quotaEstimate?.primary), quotaText(turn.quotaEstimate?.secondary)]) row.insertCell().textContent = value;
      return row;
    }));
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    let requestedId;
    try {
      const { sessions } = await request("/api/sessions");
      if (!selected && sessions[0]) selected = sessions[0].sessionId;
      const listJson = JSON.stringify(sessions);
      if (listJson !== lastListJson) {
        lastListJson = listJson;
        element("sessions").replaceChildren(...sessions.map((session) => {
          const button = document.createElement("button");
          const folder = session.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
          button.className = "session";
          button.dataset.id = session.sessionId;
          button.title = session.sessionId + " · " + dateText(session.updatedAt);
          button.textContent = (folder || session.model || session.sessionId) + (session.running ? " · 运行中" : "");
          button.onclick = () => select(session.sessionId);
          return button;
        }));
      }
      markSelected();
      requestedId = selected;
      const recover = shouldRecover;
      shouldRecover = false;
      const session = requestedId ? await request("/api/session?id=" + encodeURIComponent(requestedId) + (recover ? "&recover=1" : "")) : null;
      if (requestedId !== selected) return;
      const sessionJson = requestedId + JSON.stringify(session);
      if (sessionJson !== lastSessionJson) {
        lastSessionJson = sessionJson;
        renderSession(session);
      } else if (session) element("status").textContent = "";
    } catch (error) {
      lastSessionJson = "";
      element("status").textContent = "暂时无法读取本地用量。";
    } finally {
      refreshing = false;
      if (requestedId != null && requestedId !== selected) void refresh();
    }
  }

  async function refreshLimits() {
    if (Date.now() - lastLimitsAt < 60_000) return;
    lastLimitsAt = Date.now();
    try {
      const { limits } = await request("/api/limits");
      const remaining = (window) => window?.usedPercent == null ? "—" : decimal.format(100 - window.usedPercent) + "%";
      element("limits").textContent = "剩余额度 · 5 小时 " + remaining(limits?.primary) + " · 每周 " + remaining(limits?.secondary);
    } catch {
      element("limits").textContent = "暂时无法读取账户额度";
    }
  }

  document.querySelector("form").addEventListener("submit", (event) => {
    event.preventDefault();
    const id = element("session-id").value.trim();
    if (id) select(id);
  });
  if (selected) element("session-id").value = selected;
  void refresh();
  void refreshLimits();
  setInterval(() => { void refresh(); void refreshLimits(); }, 5000);
}
export const dashboardScript = "(" + dashboard.toString() + ")();";

import { conversationQuota } from "./conversation-usage.mjs";
import { formatQuota, formatRemaining } from "./widget-overlay.mjs";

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
#conversation { overflow-wrap: anywhere; }
.preview-turn + .preview-turn { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
.preview-turn h3 { margin: 0 0 4px; font-size: 14px; }
.preview-turn p + p { margin-top: 4px; }
dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(125px, 1fr)); gap: 12px; margin: 12px 0 0; }
dt, th { font-weight: 500; font-size: 13px; }
dd { margin: 3px 0 0; font-variant-numeric: tabular-nums; font-size: 17px; }
.table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; white-space: nowrap; font-variant-numeric: tabular-nums; }
th, td { padding: 8px; text-align: left; border-bottom: 1px solid var(--border); }
details summary { cursor: pointer; }
#usage-details { margin-top: 16px; }
#history .table { margin-top: 12px; }
#quota-summary th:first-child { width: 40%; }
@media (max-width: 660px) { .layout { grid-template-columns: 1fr; } #sessions { max-height: 210px; overflow: auto; } }
</style>
<header><h1>Codex 用量</h1><div class="secondary" id="limits">正在读取账户额度…</div></header>
<main class="layout">
<aside><h2>最近会话</h2><form><input id="session-id" aria-label="会话 ID" placeholder="输入会话 ID" required><button>查询</button></form><div id="sessions"></div></aside>
<article>
<p id="status" role="status">正在加载会话…</p>
<section id="conversation" hidden><h2 id="conversation-title"></h2><div id="conversation-preview"></div></section>
<section id="metadata" hidden>
<h2>会话额度耗用</h2>
<div class="table"><table id="quota-summary"><thead><tr><th scope="col">范围</th><th scope="col">5h</th><th scope="col">1w</th></tr></thead><tbody>
<tr><th scope="row" id="session-label">整个会话</th><td id="session-five"></td><td id="session-week"></td></tr>
<tr><th scope="row" id="latest-label">上一轮</th><td id="latest-five"></td><td id="latest-week"></td></tr>
</tbody></table></div>
<p class="secondary" id="quota-scope">会话累计按完整额度窗口折算。</p>
<details id="usage-details"><summary>会话 Token 与参考费用</summary><p class="secondary" id="identity"></p><dl id="totals"></dl></details>
</section>
<section id="history" hidden><details id="history-details"><summary>逐轮明细</summary><div class="table"><table><thead><tr><th>轮次</th><th>5h</th><th>1w</th></tr></thead><tbody id="turns"></tbody></table></div></details></section>
</article>
</main>
<script src="/dashboard.js" defer></script>
</html>`;

function dashboard(quotaText, remainingText, totalQuota) {
  const element = (id) => document.getElementById(id);
  const integer = new Intl.NumberFormat("zh-CN");
  const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 });
  const dateText = (date) => date ? new Date(date).toLocaleString() : "—";
  const numberText = (value) => value == null ? "—" : integer.format(value);
  const primaryQuota = (quota, windows) => quotaText(quota?.primary, windows?.primary, "5h");
  const secondaryQuota = (quota, windows) => quotaText(quota?.secondary, windows?.secondary, "1w");
  const metrics = (summary, model) => [
    ["总 Token", summary?.totalTokens != null && summary.approximate ? "约 " + numberText(summary.totalTokens) : numberText(summary?.totalTokens)],
    ["未缓存输入", numberText(summary?.uncachedInputTokens)],
    ["缓存输入", numberText(summary?.cachedInputTokens)],
    ["缓存写入", numberText(summary?.cacheWriteInputTokens)],
    ["输出", numberText(summary?.outputTokens)],
    ["推理输出", numberText(summary?.reasoningOutputTokens)],
    ["缓存命中率", summary?.cacheHitRate == null ? "—" : decimal.format(summary.cacheHitRate * 100) + "%"],
    ["参考费用", summary?.referenceCost == null ? "—" : "$" + summary.referenceCost.toFixed(summary.referenceCost < 0.01 ? 4 : 3)],
    ["模型", summary?.model || model || "—"],
  ];
  function fillMetrics(list, summary, model) {
    list.replaceChildren(...metrics(summary, model).map(([label, value]) => {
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

  function showLoading() {
    element("conversation").hidden = true;
    element("metadata").hidden = true;
    element("history").hidden = true;
    element("status").textContent = "正在加载会话…";
  }

  function select(id) {
    if (selected !== id) {
      lastSessionJson = "";
      showLoading();
    }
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

  function renderPreview(session) {
    element("conversation-title").textContent = session.title || "未命名会话";
    const preview = element("conversation-preview");
    const { first, last } = session.preview || {};
    if (!first) {
      preview.textContent = "暂无可显示的对话摘要。";
      return;
    }
    preview.replaceChildren(...(last ? [[first, "第一轮"], [last, "最后一轮"]] : [[first, "第一轮 · 仅一轮"]])
      .map(([turn, label]) => {
        const group = document.createElement("div");
        group.className = "preview-turn";
        const heading = document.createElement("h3");
        heading.textContent = label + (turn.running ? "（运行中）" : "");
        const question = document.createElement("p");
        question.textContent = "用户：" + (turn.question || "暂无问题文本");
        const answer = document.createElement("p");
        answer.textContent = "助手：" + (turn.answer || (turn.running ? "等待回答…" : "暂无回答文本"));
        group.append(heading, question, answer);
        return group;
      }));
  }

  function renderSession(session) {
    element("conversation").hidden = !session;
    element("metadata").hidden = !session;
    element("history").hidden = !session;
    element("status").textContent = session ? "" : selected ? "未找到这个会话。" : "等待本地会话记录。";
    if (!session) return;
    renderPreview(session);
    const windows = session.quotaWindows;
    const activeTurn = session.activeTurn;
    const quota = session.conversationQuotaEstimate ?? totalQuota(session.quotaEstimate, activeTurn, windows);
    const turns = session.turns || [];
    const latestQuota = (activeTurn || turns.at(-1))?.quotaEstimate;
    const partial = [quota?.primary, quota?.secondary]
      .some((estimate) => estimate?.partialHistory || estimate?.scope === "recorded-turns");
    const excludesActive = [quota.primary, quota.secondary].some((estimate) => estimate?.excludesActive);
    element("session-label").textContent = partial || excludesActive ? "会话累计" : "整个会话";
    element("session-five").textContent = primaryQuota(quota, windows);
    element("session-week").textContent = secondaryQuota(quota, windows);
    element("latest-label").textContent = activeTurn ? "本轮（运行中）" : "上一轮";
    element("latest-five").textContent = primaryQuota(latestQuota, windows);
    element("latest-week").textContent = secondaryQuota(latestQuota, windows);
    element("quota-scope").textContent = [
      partial ? "会话累计仅含已记录用量，按完整额度窗口折算。" : "会话累计按完整额度窗口折算。",
      excludesActive ? "部分窗口的会话累计尚未计入本轮。" : "",
    ].filter(Boolean).join(" ");
    const relation = session.lineage?.attached ? "附属对话" : session.lineage?.kind === "fork" ? "分支"
      : session.lineage?.kind === "subagent" ? "子代理" : null;
    element("identity").textContent = [session.cwd, session.sessionId, relation].filter(Boolean).join(" · ");
    fillMetrics(element("totals"), session.usageSummary, session.model);
    const rows = [...turns].reverse().map((turn) => ({ turn, active: false }));
    if (activeTurn) rows.unshift({ turn: activeTurn, active: true });
    const expanded = new Set([...element("turns").querySelectorAll("details[open]")].map((item) => item.dataset.id));
    element("turns").replaceChildren(...rows.map(({ turn, active }) => {
      const row = document.createElement("tr");
      const details = document.createElement("details");
      details.dataset.id = turn.turnId;
      details.open = expanded.has(turn.turnId);
      const title = document.createElement("summary");
      title.textContent = active ? "运行中" : dateText(turn.completedAt) + (turn.inherited ? "（继承）" : "");
      const list = document.createElement("dl");
      fillMetrics(list, turn.usageSummary, turn.model);
      details.append(title, list);
      if (turn.subagents?.length) {
        const children = document.createElement("p");
        children.textContent = "子代理记录 " + turn.subagents.length + " 条，独立统计。";
        details.append(children);
      }
      row.insertCell().append(details);
      for (const value of [primaryQuota(turn.quotaEstimate, windows), secondaryQuota(turn.quotaEstimate, windows)]) row.insertCell().textContent = value;
      return row;
    }));
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    let requestedId;
    try {
      const { sessions } = await request("/api/sessions?preview=1");
      if (!selected && sessions[0]) selected = sessions[0].sessionId;
      const listJson = JSON.stringify(sessions);
      if (listJson !== lastListJson) {
        lastListJson = listJson;
        element("sessions").replaceChildren(...sessions.map((session) => {
          const button = document.createElement("button");
          const folder = session.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
          button.className = "session";
          button.dataset.id = session.sessionId;
          button.title = [session.title, session.sessionId, dateText(session.updatedAt)].filter(Boolean).join(" · ");
          button.textContent = (session.title || folder || session.model || session.sessionId) + (session.running ? " · 运行中" : "");
          button.onclick = () => select(session.sessionId);
          return button;
        }));
      }
      markSelected();
      requestedId = selected;
      const recover = shouldRecover;
      shouldRecover = false;
      const session = requestedId ? await request("/api/session?id=" + encodeURIComponent(requestedId) + "&preview=1" + (recover ? "&recover=1" : "")) : null;
      if (requestedId !== selected) return;
      const sessionJson = requestedId + JSON.stringify(session);
      if (sessionJson !== lastSessionJson) {
        lastSessionJson = sessionJson;
        renderSession(session);
      } else if (session) element("status").textContent = "";
    } catch (error) {
      if (requestedId != null && requestedId !== selected) return;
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
      const { limits, quotaWindows } = await request("/api/limits");
      const five = remainingText(limits?.primary, quotaWindows?.primary, "5h");
      const week = remainingText(limits?.secondary, quotaWindows?.secondary, "1w");
      element("limits").textContent = "账户剩余 · 5h " + five + " · 1w " + week;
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
export const dashboardScript = "(" + dashboard.toString() + ")(" + formatQuota.toString() + "," + formatRemaining.toString() + "," + conversationQuota.toString() + ");";

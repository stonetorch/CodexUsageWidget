import { conversationQuota } from "./conversation-usage.mjs";
import { formatQuota, formatRemaining } from "./widget-overlay.mjs";
import { MODEL_WEIGHTS } from "./quota-estimator.mjs";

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
input, button, select { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px; }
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
.dashboard-controls { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; margin-top: 18px; }
.dashboard-controls button[aria-pressed="true"] { outline: 2px solid Highlight; outline-offset: -2px; }
#usage-page[hidden] { display: none; }
#quota-guide { margin-top: 18px; }
#quota-guide h3 { margin: 18px 0 6px; font-size: 15px; }
#quota-guide p + p { margin-top: 8px; }
#quota-guide summary { margin-top: 12px; }
#comparison-table { min-width: 610px; white-space: normal; }
#comparison-table td:nth-child(-n+4) { white-space: nowrap; }
@media (max-width: 660px) { .layout { grid-template-columns: 1fr; } #sessions { max-height: 210px; overflow: auto; } }
</style>
<header><h1>Codex 用量</h1><div class="secondary" id="limits">正在读取账户额度…</div></header>
<div class="dashboard-controls">
<nav aria-label="用量页面">
<button id="usage-tab" aria-controls="usage-page" aria-pressed="true">会话用量</button>
<button id="guide-tab" aria-controls="quota-guide" aria-pressed="false">额度推算</button>
</nav>
</div>
<main>
<div id="usage-page" class="layout">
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
</div>
<section id="quota-guide" aria-labelledby="quota-guide-title" hidden>
<h2 id="quota-guide-title">额度推算</h2>
<div class="dashboard-controls">
<label>全局展示算法 <select id="quota-algorithm" disabled>
<option value="">正在读取…</option><option value="standard">标准算法</option><option value="experimental">实验算法</option>
</select></label>
<button id="save-algorithm" type="button" disabled>保存</button>
<p id="algorithm-status" role="status"></p>
</div>
<p>5h 和 1w 分别指 Codex 账户的 5 小时和 7 天额度窗口。页首剩余额度来自账户读数，切换算法只影响会话和逐轮估算。会话累计表示已计入的历史用量相当于完整窗口的比例，可能跨越多次重置。</p>
<h3>从 Token 到参考费用</h3>
<p>项目以 OpenAI API 短上下文标准价格作为相对权重，分别将未缓存输入、缓存命中、缓存写入和输出的 Token 数乘以对应权重，求和后除以 100 万。下表展示当前代码采用的权重。参考费用以美元表示，Codex 订阅的额度比例需要另用账户观测校准。</p>
<details><summary>模型参考权重（美元 / 百万 Token）</summary><div class="table"><table>
<thead><tr><th scope="col">模型</th><th scope="col">未缓存输入</th><th scope="col">缓存命中</th><th scope="col">缓存写入</th><th scope="col">输出</th></tr></thead>
<tbody>${Object.entries(MODEL_WEIGHTS).map(([model, price]) =>
    `<tr><th scope="row">${model}</th><td>${price.input}</td><td>${price.cached}</td><td>${price.cacheWrite}</td><td>${price.output}</td></tr>`).join("")}</tbody>
</table></div></details>
<div id="standard-rule">
<h3>标准算法</h3>
<p>分别为 5h 和 1w 收集同一轮内相邻的账户读数，以模型和重置周期归组。筛除已知跨会话并发、额度重置、回退和超过 30 分钟等异常区间。零增量区间的成本也计入。以 21 天半衰期加权，用额度增量之和除以参考成本之和，得到同模型的换算系数。原始增量至少需要 2 个百分点，并须满足加权证据和成本门槛。</p>
</div>
<div id="experimental-rule">
<h3>实验算法</h3>
<p>按账户时间线合并观察，同一时间的读数须一致。分别按 5h 和 1w 的重置周期收集证据，将同区间内多个会话的 Token 成本用于拟合同一笔账户额度增量。拟合按 21 天半衰期衰减旧证据，降低异常残差的影响，并收缩模型系数与输入、缓存命中、输出三类修正项。缓存写入保留自己的价格，修正时归入输入。</p>
<p>窗口至少需要 2 个百分点的原始增量、1 个百分点的时间加权增量和正参考成本。满足门槛时，缺少自身样本的已知模型可使用该窗口的汇总系数。活动中的轮次可能截断校准时间线。预测轮次消耗时，将修正后的成本乘以模型系数，得到额度百分点；会话详情的参考费用仍按原始权重计算。</p>
</div>
<h3>本地校准证据</h3>
<p id="calibration-evidence" role="status">等待本地校准数据…</p>
<div class="table"><table id="comparison-table" hidden>
<thead><tr><th scope="col">算法</th><th scope="col">窗口</th><th scope="col">会话累计</th><th scope="col" id="comparison-latest">最近一轮</th><th scope="col">全局证据</th><th scope="col">该轮模型校准</th></tr></thead>
<tbody id="comparison-rows"></tbody></table></div>
<p>账户读数可能取整、延迟或包含其他设备的用量。并行模型用量与 Token 类别的影响可能难以区分。页面用“约”标记推算值。缺少可用校准、模型权重或可归属的 Token 时，可能无法给出估算。</p>
</section>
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
  let lastComparisonJson = "";
  let lastLimitsAt = -Infinity;
  let guideOpen = false;
  let savedAlgorithm = null;
  let settingsPending = false;
  let settingsRevision = 0;

  function showGuide(show) {
    guideOpen = show;
    element("usage-page").hidden = show;
    element("quota-guide").hidden = !show;
    element("usage-tab").setAttribute("aria-pressed", String(!show));
    element("guide-tab").setAttribute("aria-pressed", String(show));
    if (show && !settingsPending && savedAlgorithm === null) void updateAlgorithm();
    void refresh();
  }

  function renderEvidence(session, calibration) {
    const comparison = session?.quotaComparison;
    const available = calibration?.standard?.primary && calibration.standard.secondary
      && calibration.experimental?.primary && calibration.experimental.secondary
      && ["standard", "experimental"].includes(calibration.quotaAlgorithm);
    element("comparison-table").hidden = !available;
    if (!available) {
      element("calibration-evidence").textContent = "暂时无法读取本地校准数据。";
      return;
    }
    const { model, running } = comparison?.standard ?? {};
    element("comparison-latest").textContent = running ? "本轮（运行中）" : "最近一轮";
    const activeLabel = calibration.quotaAlgorithm === "experimental" ? "实验算法" : "标准算法";
    element("calibration-evidence").textContent = "当前全局展示使用" + activeLabel + "。"
      + (comparison ? " 对照会话 " + (session.title || session.sessionId) + " · 最近一轮模型 " + (model || "未知")
        : " 选择本地会话后可对照估算。");
    const rows = [];
    for (const [algorithm, label] of [["standard", "标准"], ["experimental", "实验"]]) {
      const result = comparison?.[algorithm];
      for (const [window, duration] of [["primary", "5h"], ["secondary", "1w"]]) {
        const global = calibration[algorithm][window];
        const local = calibration[algorithm].models?.[String(model || "").trim().toLowerCase()]?.[window];
        const latest = result?.latest?.[window];
        const usePooled = latest?.source === "pooled";
        const learned = local ?? (usePooled ? global : null);
        const factors = learned?.channelWeights;
        const coefficientText = learned?.percentPerCostUnit == null ? "系数不可用"
          : (usePooled ? "汇总 " : "") + decimal.format(learned.percentPerCostUnit) + " 百分点 / 参考成本单位"
            + (factors ? " · 修正（输入 / 缓存 / 输出）"
              + [factors.input, factors.cached, factors.output].map((n) => decimal.format(n)).join(" / ") : "");
        const row = document.createElement("tr");
        for (const value of [label, duration,
          quotaText(result?.cumulative?.[window], session?.quotaWindows?.[window], duration),
          quotaText(latest, session?.quotaWindows?.[window], duration),
          algorithm === "standard" ? numberText(global.samples) + " 个模型 / 重置分组"
            : numberText(global.samples) + " 个拟合样本 · " + numberText(global.mixedSamples) + " 个混合模型样本",
          coefficientText + " · " + numberText(local?.samples ?? 0) + " 个该模型样本",
        ]) row.insertCell().textContent = value;
        rows.push(row);
      }
    }
    element("comparison-rows").replaceChildren(...rows);
  }

  function updateAlgorithmControls() {
    const select = element("quota-algorithm");
    const button = element("save-algorithm");
    select.disabled = settingsPending || savedAlgorithm === null;
    button.disabled = settingsPending || (savedAlgorithm !== null && select.value === savedAlgorithm);
    button.textContent = savedAlgorithm === null && !settingsPending ? "重试读取" : "保存";
  }

  async function updateAlgorithm(value) {
    if (settingsPending) return;
    settingsPending = true;
    updateAlgorithmControls();
    element("algorithm-status").textContent = value ? "正在保存…" : "正在读取当前设置…";
    try {
      const settings = await request("/api/settings", value ? {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ quotaAlgorithm: value }),
      } : undefined);
      if (!["standard", "experimental"].includes(settings?.quotaAlgorithm)
        || (value && settings.quotaAlgorithm !== value)) throw new Error("无效的设置响应");
      savedAlgorithm = settings.quotaAlgorithm;
      element("quota-algorithm").value = savedAlgorithm;
      element("algorithm-status").textContent = value ? "全局展示算法已保存。" : "";
      if (value) {
        settingsRevision++;
        void refresh();
      }
    } catch {
      element("algorithm-status").textContent = value ? "保存失败，请重试。" : "无法读取当前设置，请重试。";
    } finally {
      settingsPending = false;
      updateAlgorithmControls();
    }
  }

  function showLoading() {
    lastComparisonJson = "";
    element("calibration-evidence").textContent = "正在读取本地校准数据…";
    element("comparison-table").hidden = true;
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

  async function request(url, options) {
    const response = await fetch(url, options);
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
    const requestedComparison = guideOpen;
    const requestedRevision = settingsRevision;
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
      const [session, calibration] = await Promise.all([
        requestedId ? request("/api/session?id=" + encodeURIComponent(requestedId) + "&preview=1"
          + (recover ? "&recover=1" : "") + (requestedComparison ? "&compareQuota=1" : "")) : null,
        requestedComparison ? request("/api/quota/calibration").catch(() => null) : null,
      ]);
      if (requestedId !== selected || requestedComparison !== guideOpen || requestedRevision !== settingsRevision) return;
      if (requestedComparison) {
        const comparisonJson = JSON.stringify([requestedId, session?.title, session?.quotaWindows, session?.quotaComparison, calibration]);
        if (comparisonJson !== lastComparisonJson) {
          renderEvidence(session, calibration);
          lastComparisonJson = comparisonJson;
        }
      }
      const sessionJson = requestedId + JSON.stringify(session);
      if (sessionJson !== lastSessionJson) {
        lastSessionJson = sessionJson;
        renderSession(session);
      } else if (session) element("status").textContent = "";
    } catch (error) {
      if ((requestedId != null && requestedId !== selected) || requestedComparison !== guideOpen || requestedRevision !== settingsRevision) return;
      lastSessionJson = "";
      lastComparisonJson = "";
      element("status").textContent = "暂时无法读取本地用量。";
      element("calibration-evidence").textContent = "暂时无法读取本地校准数据。";
      element("comparison-table").hidden = true;
    } finally {
      refreshing = false;
      if ((requestedId != null && requestedId !== selected) || requestedComparison !== guideOpen || requestedRevision !== settingsRevision) void refresh();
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

  element("usage-tab").onclick = () => showGuide(false);
  element("guide-tab").onclick = () => showGuide(true);
  element("quota-algorithm").onchange = updateAlgorithmControls;
  element("save-algorithm").onclick = () => void updateAlgorithm(
    savedAlgorithm === null ? undefined : element("quota-algorithm").value,
  );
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

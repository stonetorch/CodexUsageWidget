import { toolbarPlacement, intersects } from "./placement.mjs";

// Keep the user-facing version paired with the injected implementation version.
// Bump both when a new overlay implementation is released.
export const WIDGET_IMPLEMENTATION_VERSION = 25;
export const WIDGET_DISPLAY_VERSION = `v${WIDGET_IMPLEMENTATION_VERSION}`;

export function messageMarker(value) {
  return String(value || "")
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));/gi, (entity, hex, decimal) => {
      const codePoint = parseInt(hex || decimal, hex ? 16 : 10);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*>#~|]/g, "")
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
}

export function detectPageSessionId(doc, href) {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  for (const name of ["data-above-composer-conversation-id", "data-response-annotation-conversation", "data-conversation-id", "data-thread-id", "data-session-id"]) {
    const ids = [...new Set([...doc.querySelectorAll(`[${name}]`)].map((element) => element.getAttribute(name)).filter((value) => uuid.test(value || "")))];
    if (ids.length === 1) return ids[0];
  }
  const named = String(href || "").match(/(?:session|conversation|thread)(?:[_-]?id)?[=/:]([0-9a-f-]{36})(?![0-9a-f-])/i);
  if (named && uuid.test(named[1])) return named[1];
  // 兜底逻辑：仅在原有 DOM 唯一 ID 和 URL 提取均失效时，排除后台隐藏对话。
  // 页面可能保留多个对话的 DOM；只接受可见元素中唯一的有效会话 ID，避免误选。
  for (const name of ["data-above-composer-conversation-id", "data-response-annotation-conversation", "data-conversation-id", "data-thread-id", "data-session-id"]) {
    const ids = [...new Set([...doc.querySelectorAll(`[${name}]`)].filter((element) => {
      const rect = element.getBoundingClientRect?.();
      const style = doc.defaultView?.getComputedStyle(element);
      return rect?.width > 0 && rect.height > 0
        && style?.visibility !== "hidden" && style?.visibility !== "collapse";
    }).map((element) => element.getAttribute(name)).filter((value) => uuid.test(value || "")))];
    if (ids.length === 1) return ids[0];
  }
  return null;
}

export function isOrdinaryChat(doc) {
  return [...doc.querySelectorAll("[role=textbox],textarea")].some((element) => {
    const rect = element.getBoundingClientRect();
    const visibility = doc.defaultView.getComputedStyle(element).visibility;
    const label = (element.getAttribute("aria-label") || "").trim();
    return rect.width > 0 && rect.height > 0 && visibility !== "hidden" && visibility !== "collapse"
      && /^(询问 ChatGPT|Ask ChatGPT)$/i.test(label);
  });
}

export function isNewWorkChat(doc) {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const visibility = doc.defaultView.getComputedStyle(element).visibility;
    return rect.width > 0 && rect.height > 0 && visibility !== "hidden" && visibility !== "collapse";
  };
  const workComposer = [...doc.querySelectorAll("[role=textbox],textarea")].some((element) =>
    visible(element) && /^(使用 ChatGPT Work|Use ChatGPT Work)$/i.test((element.getAttribute("aria-label") || "").trim()));
  if (!workComposer) return false;
  return [...doc.querySelectorAll("[role=group]")].some((group) =>
    visible(group) && /^(撰写器模式|Composer mode)$/i.test((group.getAttribute("aria-label") || "").trim())
    && [...group.querySelectorAll("button[aria-pressed=true]")].some((button) =>
      visible(button) && /^(工作|Work)$/i.test((button.textContent || "").trim())));
}

export function detectAppMode(doc) {
  for (const element of doc.querySelectorAll("button[aria-label]")) {
    const rect = element.getBoundingClientRect();
    const visibility = doc.defaultView.getComputedStyle(element).visibility;
    if (!rect.width || !rect.height || visibility === "hidden" || visibility === "collapse") continue;
    const label = (element.getAttribute("aria-label") || "").trim();
    if (!/当前模式|current mode/i.test(label)) continue;
    if (/(?:：|:)\s*ChatGPT\s*$/i.test(label)) return "chatgpt";
    if (/(?:：|:)\s*Codex\s*$/i.test(label)) return "codex";
  }
  return null;
}

// 48 小时内重置概率达到 70% 时，胶囊浮窗上出现 ⚡ 提示。
// 阈值写成默认参数：这个函数会被 toString() 序列化进注入表达式，不能引用模块常量。
export function resetAlert(probability, threshold = 0.7) {
  const value = Number(probability);
  return Number.isFinite(value) && value >= threshold;
}

export function formatQuota(estimate, windowStatus, windowLabel = "5h") {
  if (windowStatus === "unlimited") return `无 ${windowLabel} 限制`;
  const value = estimate?.percent;
  if (value == null || !Number.isFinite(value)) {
    if (!estimate || ["missing-token-usage", "incomplete-history"].includes(estimate.reason)) {
      return windowStatus === "unknown" ? "未知" : "--";
    }
    return "无法估算";
  }
  const prefix = estimate.source === "observed-lower-bound" ? "至少"
    : estimate.source === "estimated-lower-bound" ? "估算下限" : "约";
  return `${prefix} ${value >= 10 ? value.toFixed(1) : value >= 1 ? value.toFixed(2) : value.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%`;
}

export function formatRemaining(window, windowStatus, windowLabel) {
  if (windowStatus === "unlimited") return `无 ${windowLabel} 限制`;
  if (windowStatus === "unknown") return "未知";
  if (!Number.isFinite(window?.usedPercent)) return "--";
  return `${Math.max(0, 100 - window.usedPercent).toFixed(0)}%`;
}

// The session estimate covers completed history. Add the active turn only where both estimates exist.
export function conversationQuota(quota, activeTurn, quotaWindows) {
  return Object.fromEntries(["primary", "secondary"].map((window) => {
    const history = quota?.[window];
    if (!activeTurn || quotaWindows?.[window] === "unlimited" || !Number.isFinite(history?.percent)) return [window, history];
    const active = activeTurn.quotaEstimate?.[window];
    if (!Number.isFinite(active?.percent)) return [window, { ...history, excludesActive: true }];
    const source = active.source === "observed-lower-bound" ? "estimated-lower-bound" : history.source;
    return [window, { ...history, percent: history.percent + active.percent, source }];
  }));
}

function bootstrap(state, place, overlaps, makeMarker, quotaText, remainingText, totalQuota, pageId, alertAt, ordinaryChat, newWorkChat, appMode, implementationVersion, displayVersion) {
  if (window.__codexUsageOverlayV2) { window.__codexUsageOverlayV2.update(state); return; }
  let current = state || {};
  let lastCdpUpdateAt = Date.now();
  let preferred = null;
  let watched = null;
  let open = false;
  let detailScope = "last";
  let evidenceOpen = false;
  let settingsPage = false;
  let resetPage = false;
  let scheduled;
  let lastAppMode = null;
  const turnHosts = new Map();
  const host = document.createElement("span");
  host.id = "codex-usage-widget";
  host.style.cssText = "position:fixed;z-index:1000;pointer-events:none";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    :host([hidden]){display:none!important}*{box-sizing:border-box}
    button{cursor:pointer}.widget{display:flex;align-items:center;gap:5px;width:100%;min-height:44px;max-width:100%;padding:3px 6px;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:999px;background:color-mix(in srgb,Canvas 86%,CanvasText 14%);color:CanvasText;font:500 11px/1.2 system-ui,'Segoe UI',sans-serif;white-space:nowrap;overflow:hidden;pointer-events:auto;box-shadow:0 2px 8px #0002}
    .widget span{overflow:hidden;text-overflow:ellipsis}.widget .tail{margin-left:auto;display:flex;align-items:center;gap:1px;flex:none}.widget .reset-flag{flex:none;font-size:12px;line-height:1}.widget:focus-visible{outline:2px solid #10a37f}
    .pill-summary{display:grid;grid-template-columns:auto minmax(0,1.15fr) minmax(0,1fr);align-items:center;column-gap:4px;flex:1;min-width:0;text-align:center;font-variant-numeric:tabular-nums}
    .pill-summary span:nth-child(3n+1){text-align:left}.pill-summary .window-label{opacity:.7}
    :host([data-compact=true]) .pill-summary{font-size:10px}
    .pill-summary>span{white-space:normal;overflow-wrap:anywhere}
    .usage-details{margin:10px 0}.usage-details summary{cursor:pointer}
    .panel{position:absolute;bottom:calc(100% + 8px);left:var(--panel-left,0px);width:380px;max-width:calc(100vw - 16px);max-height:78vh;overflow:auto;padding:14px;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:12px;background:Canvas;color:CanvasText;box-shadow:0 12px 32px #0005;font:12px/1.5 system-ui,'Segoe UI',sans-serif;pointer-events:auto}
    :host([data-panel-below=true]) .panel{top:calc(100% + 8px);bottom:auto}
    .panel[hidden],[hidden]{display:none!important}.panel h2{font-size:14px;margin:0 0 8px}.panel p{margin:6px 0}.mark{margin-left:2px;opacity:.6;cursor:help;font-size:11px}.mark:hover{opacity:1}.panel fieldset{border:0;border-top:1px solid color-mix(in srgb,CanvasText 16%,transparent);padding:8px 0 0;margin:10px 0 0}.panel label{display:flex;align-items:center;gap:6px;margin:6px 0}.panel input[type=number]{width:65px;background:Canvas;color:CanvasText;border:1px solid color-mix(in srgb,CanvasText 35%,transparent);border-radius:4px;padding:2px}.hint{opacity:.7}
    .tabs{display:flex;gap:4px;margin:7px 0}.tabs button,.small{border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:7px;background:transparent;color:CanvasText;padding:4px 8px;font:inherit}.tabs button[aria-selected=true]{background:color-mix(in srgb,CanvasText 14%,Canvas);font-weight:650}
    .metrics{display:grid;grid-template-columns:1fr 1fr;gap:5px 12px;padding:8px;border-radius:8px;background:color-mix(in srgb,CanvasText 6%,Canvas)}.metric{display:flex;justify-content:space-between;gap:8px}.metric span{opacity:.7}.metric strong{font-variant-numeric:tabular-nums;text-align:right}
    .page-head,.section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}.page-head h2{margin:0;flex:1;text-align:center}.page-head .small{padding:3px 6px}.page-head::after{content:"";width:45px}.settings-link{display:flex;align-items:center;justify-content:space-between;width:100%;padding:9px 10px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:8px;background:color-mix(in srgb,CanvasText 4%,Canvas);color:CanvasText;font:inherit;text-align:left}.settings-link strong,.settings-link small{display:block}.settings-link small{margin-top:2px;opacity:.7}.settings-link .chevron{font-size:20px;line-height:1;opacity:.65}.settings-link+.settings-link{margin-top:6px}.evidence{max-height:190px;overflow:auto;margin-top:6px}.evidence table{width:100%;border-collapse:collapse;font-size:10px;font-variant-numeric:tabular-nums}.evidence th,.evidence td{padding:3px 4px;border-bottom:1px solid color-mix(in srgb,CanvasText 10%,transparent);text-align:right}.evidence th:first-child,.evidence td:first-child{text-align:left;max-width:95px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.danger{margin-top:8px;border-color:#d55!important;color:#d55!important}
  </style><button class="widget" aria-expanded="false"><span class="pill-summary"><span>耗用</span><span class="window-label">5h</span><span class="window-label">1w</span><span id="pill-session-label">会话</span><span id="pill-session-five">--</span><span id="pill-session-week">--</span><span id="pill-turn-label">上轮</span><span id="pill-turn-five">--</span><span id="pill-turn-week">--</span></span><span class="tail"><span class="reset-flag" id="reset-flag" hidden>⚡</span><span class="gear">⚙</span></span></button>
  <section class="panel" hidden><div id="usage-view"><h2>用量</h2><p id="session"><span>会话累计</span><span class="mark" id="session-window-mark" aria-label="完整窗口等值说明" title="完整窗口等值：这里显示的是会话累计相当于多少个完整额度窗口，而不是当前 5 小时或每周窗口已用的额度。">ⓘ</span><span id="session-values"></span><span class="mark" id="session-partial-mark" aria-label="已记录轮次范围说明" title="仅含已记录轮次：部分历史 token 未归属到具体轮次，未计入上述累计且不按固定比例补算，因此实际历史累计可能更高。" hidden>ⓘ</span></p><p class="hint" id="session-partial-note" hidden></p><p id="previous"></p><p class="hint" id="remaining"></p>
  <details class="usage-details"><summary>Token 与参考费用</summary><fieldset><div class="tabs" role="tablist"><button id="scope-last" type="button" role="tab">上一轮</button><button id="scope-session" type="button" role="tab">当前会话</button></div><div class="metrics"><div class="metric"><span>总 token</span><strong id="metric-total">--</strong></div><div class="metric"><span>输出 token</span><strong id="metric-output">--</strong></div><div class="metric"><span>未缓存输入</span><strong id="metric-uncached">--</strong></div><div class="metric"><span>缓存输入</span><strong id="metric-cached">--</strong></div><div class="metric"><span>缓存写入</span><strong id="metric-write">--</strong></div><div class="metric"><span>缓存命中率</span><strong id="metric-hit">--</strong></div><div class="metric"><span>参考费用</span><strong id="metric-cost">--</strong></div><div class="metric"><span>模型</span><strong id="metric-model">--</strong></div></div><p class="hint" id="metric-note"></p></fieldset></details>
  <fieldset><button class="settings-link" id="settings-open" type="button"><span><strong>估算与设置</strong><small>估算证据、显示选项</small></span><span class="chevron" aria-hidden="true">›</span></button><button class="settings-link" id="reset-open" type="button"><span><strong>重置概率预测</strong><small>Tibo 重置 Codex 额度的概率</small></span><span class="chevron" aria-hidden="true">›</span></button></fieldset></div>
  <div id="reset-view" hidden><div class="page-head"><button class="small" id="reset-back" type="button">← 返回</button><h2>重置概率预测</h2></div>
  <p class="hint">Tibo 随机重置 Codex 额度的概率预测，数据来自 codex.gussuriworks.com 的公开接口。</p>
  <div class="metrics"><div class="metric"><span>12 小时内</span><strong id="reset-p12h">--</strong></div><div class="metric"><span>24 小时内</span><strong id="reset-p24h">--</strong></div><div class="metric"><span>48 小时内</span><strong id="reset-p48h">--</strong></div><div class="metric"><span>72 小时内</span><strong id="reset-p72h">--</strong></div></div>
  <p class="hint" id="reset-checked"></p></div>
  <div id="settings-view" hidden><div class="page-head"><button class="small" id="settings-back" type="button">← 返回</button><h2>估算与设置</h2></div>
  <fieldset><div class="section-head"><strong>估算证据</strong><button class="small" id="evidence-toggle" type="button">查看详情</button></div><p id="confidence"></p><div class="evidence" id="evidence-details" hidden><table><thead><tr><th>模型</th><th>5h 组/权重</th><th>5h 系数</th><th>周 组/权重</th><th>周系数</th></tr></thead><tbody id="evidence-body"></tbody></table></div><button class="small danger" id="evidence-clear" type="button">清空用于估算的证据</button></fieldset>
  <fieldset><label><input id="sidebar" type="checkbox">侧栏显示剩余额度</label><label><input id="turns" type="checkbox">回复按钮旁显示本轮消耗</label></fieldset>
  <fieldset><strong>调试信息</strong><p class="hint" id="runtime-status"></p><p id="last-cdp-update"></p><p id="state-persisted-at"></p></fieldset>
  <p class="hint">会话累计值表示整个历史相当于完整额度窗口的比例，不代表当前窗口已用额度。</p><p class="hint" id="widget-version"></p></div></section>`;
  const side = document.createElement("span");
  side.id = "codex-usage-sidebar-widget";
  side.style.cssText = "position:fixed;z-index:900;pointer-events:none;display:block";
  side.attachShadow({ mode: "open" }).innerHTML = `<style>:host([hidden]){display:none!important}.badge{box-sizing:border-box;display:block;width:100%;overflow:hidden;text-overflow:ellipsis;padding:5px 8px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:8px;background:Canvas;color:CanvasText;font:500 11px system-ui;white-space:nowrap}</style><span class="badge"></span>`;
  const $ = (id) => root.getElementById(id);
  const compact = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const rect = (element) => { const r = element.getBoundingClientRect(); return { left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height }; };
  const visible = (element) => element?.isConnected && rect(element).width > 0 && rect(element).height > 0 && getComputedStyle(element).visibility !== "hidden";
  const buttons = (element) => [...element.querySelectorAll("button,[role=button]")].filter(visible);
  const primaryQuota = (estimate) => quotaText(estimate?.primary, current.quotaWindows?.primary, "5h");
  const secondaryQuota = (estimate) => quotaText(estimate?.secondary, current.quotaWindows?.secondary, "1w");
  const pair = (estimate) => `${primaryQuota(estimate)} / ${secondaryQuota(estimate)}`;
  const integer = (value) => value!=null&&Number.isFinite(Number(value)) ? Math.round(Number(value)).toLocaleString() : "--";
  const money = (value) => {const x=Number(value);return value!=null&&Number.isFinite(x)?`$${x<.01?x.toFixed(4):x.toFixed(3)}`:"--";};
  const rate = (value) => value!=null&&Number.isFinite(Number(value)) ? `${(Number(value)*100).toFixed(1)}%` : "--";
  const coefficient = (value) => value != null && Number.isFinite(Number(value)) ? Number(value).toFixed(2) : "--";
  const messageMarker = makeMarker;

  function locateComposer() {
    const explicit = ".composer-surface-chrome,[data-testid='composer'],[data-testid^='composer-'],[class*='ComposerLayoutRoot']";
    const found = [];
    for (const edit of document.querySelectorAll("textarea,[contenteditable=true],[role=textbox]")) {
      if (!visible(edit)) continue;
      let shell = edit.closest(explicit);
      let strategy = "explicit";
      if (!visible(shell)) {
        strategy = "editable-ancestor"; shell = null;
        let ancestor = edit.parentElement;
        for (let depth=0; ancestor && depth<7; depth++,ancestor=ancestor.parentElement) {
          const r=rect(ancestor);
          if (visible(ancestor) && r.width>=180 && r.height>=50 && r.height<=320 && buttons(ancestor).length>=2) { shell=ancestor; break; }
        }
      }
      if (!visible(shell)) continue;
      const r=rect(shell);
      let score=(strategy==="explicit"?100:45)+(shell.contains(document.activeElement)?75:0)+(shell===preferred?35:0)+(r.bottom>innerHeight*.55?25:0)+(r.width>300?10:0)+Math.min(8,buttons(shell).length);
      found.push({element:shell,rect:r,strategy,score});
    }
    found.sort((a,b)=>b.score-a.score||b.rect.bottom-a.rect.bottom);
    preferred=found[0]?.element||null;
    return found[0]||null;
  }

  function activeSession() {
    const sessions=Object.entries(current.sessions||{}).map(([id,s])=>({...s,activeTurn:current.activeTurns?.[id]}));
    for (const [id,activeTurn] of Object.entries(current.activeTurns||{})) {
      if (!sessions.some((s)=>s.sessionId===id)) sessions.push({sessionId:id,turns:[],activeTurn,updatedAt:activeTurn.updatedAt});
    }
    sessions.sort((a,b)=>String(b.activeTurn?.updatedAt||b.updatedAt||"").localeCompare(String(a.activeTurn?.updatedAt||a.updatedAt||"")));
    const detectedSessionId=pageId(document,location.href);
    const selected=(session,method)=>{window.__CODEX_USAGE_WIDGET_SESSION__={sessionId:session?.sessionId||null,detectedSessionId,method,activeTurnId:session?.activeTurn?.turnId||null,activeTurnKeys:Object.keys(current.activeTurns||{})};return session;};
    if (detectedSessionId) {
      const session=sessions.find((item)=>item.sessionId===detectedSessionId);
      return selected(session||null,session?"page-id":"page-id-untracked");
    }
    const byUrl=sessions.find((s)=>s.sessionId && location.href.includes(s.sessionId));
    if (byUrl) return selected(byUrl,"url");
    const body=compact(document.body?.innerText);
    const byActiveMessage=sessions.find((s)=>{const mark=messageMarker(s.activeTurn?.lastUserMessage);return mark.length>=16 && body.includes(mark);});
    if (byActiveMessage) return selected(byActiveMessage,"active-user-message");
    const byCompletedMessage=sessions.find((s)=>{const latest=[...(s.turns||[])].reverse().find((t)=>t.lastAssistantMessage);const mark=messageMarker(latest?.lastAssistantMessage);return mark.length>=16 && body.includes(mark);});
    if (byCompletedMessage) return selected(byCompletedMessage,"completed-assistant-message");
    return selected(sessions.length===1?sessions[0]:null,sessions.length===1?"single-session":"unmatched");
  }

  function data() {
    const limits=current.limits||{};
    const session=activeSession();
    const last=session?.turns?.at(-1);
    const active=session?.activeTurn;
    const sessionDebug=window.__CODEX_USAGE_WIDGET_SESSION__||{};
    $("runtime-status").textContent=`页面 session_id：${sessionDebug.detectedSessionId||"未提取"} · state 会话：${sessionDebug.sessionId||"未匹配"} · ${active?`运行中 ${active.turnId}`:"未检测到运行轮次"} · 匹配方式 ${sessionDebug.method||"未知"}`;
    const sessionQuota=totalQuota(session?.quotaEstimate,active,current.quotaWindows);
    const selectedTurn=active||last;
    const turnQuota=selectedTurn?.quotaEstimate;
    const partialHistory=[sessionQuota.primary,sessionQuota.secondary]
      .some((estimate)=>estimate?.partialHistory || estimate?.scope==="recorded-turns");
    const excludesActive=[sessionQuota.primary,sessionQuota.secondary].some((estimate)=>estimate?.excludesActive);
    const sessionLabel=partialHistory?"已录":excludesActive?"累计":"会话";
    const turnLabel=active?"本轮":"上轮";
    $("pill-session-label").textContent=sessionLabel;
    $("pill-session-five").textContent=primaryQuota(sessionQuota);
    $("pill-session-week").textContent=secondaryQuota(sessionQuota);
    $("pill-turn-label").textContent=turnLabel;
    $("pill-turn-five").textContent=primaryQuota(turnQuota);
    $("pill-turn-week").textContent=secondaryQuota(turnQuota);
    root.querySelector(".widget").title=`${partialHistory?"会话已记录用量":"会话累计"}${excludesActive?"（部分窗口未计入本轮）":""} 5h / 1w：${pair(sessionQuota)} · ${turnLabel}：${pair(turnQuota)}`;
    const fiveRemaining=remainingText(limits.primary,current.quotaWindows?.primary,"5h");
    const weekRemaining=remainingText(limits.secondary,current.quotaWindows?.secondary,"1w");
    $("remaining").textContent=`账户剩余：5h ${fiveRemaining} · 1w ${weekRemaining}`;
    $("session-values").textContent=`：5h ${primaryQuota(sessionQuota)} · 1w ${secondaryQuota(sessionQuota)}`;
    $("session-partial-mark").hidden=!partialHistory;
    $("session-partial-note").textContent=[
      partialHistory?"会话累计仅含已记录用量。":"",
      excludesActive?"部分窗口的会话累计尚未计入本轮。":""
    ].filter(Boolean).join(" ");
    $("session-partial-note").hidden=!partialHistory&&!excludesActive;
    $("previous").textContent=`${active?"本轮已耗用":"上一轮耗用"}：5h ${primaryQuota(turnQuota)} · 1w ${secondaryQuota(turnQuota)}`;
    const selected=detailScope==="session"?session:selectedTurn;
    const summary=selected?.usageSummary;
    $("scope-last").textContent=active?"本轮":"上一轮";
    $("scope-last").setAttribute("aria-selected",String(detailScope==="last"));
    $("scope-session").setAttribute("aria-selected",String(detailScope==="session"));
    $("metric-total").textContent=integer(summary?.totalTokens);
    $("metric-output").textContent=integer(summary?.outputTokens);
    $("metric-uncached").textContent=integer(summary?.uncachedInputTokens);
    $("metric-cached").textContent=integer(summary?.cachedInputTokens);
    $("metric-write").textContent=integer(summary?.cacheWriteInputTokens);
    $("metric-hit").textContent=rate(summary?.cacheHitRate);
    $("metric-cost").textContent=money(summary?.referenceCost);
    $("metric-model").textContent=summary?.model||"--";
    $("metric-note").textContent=`参考费用按 API token 价格加权${summary?.approximate&&detailScope==="session"?"，历史轮次不完整，参考费用无法估算":""}；它用于相对估算，不是 ChatGPT 账单。`;
    const model=String(last?.model||session?.model||"unknown").toLowerCase();
    const modelCalibration=current.calibration?.models?.[model];
    const evidenceText=(window,key)=>{const own=modelCalibration?.[key];return `${window}：全局 ${current.calibration?.[key]?.samples||0} 个模型/重置周期组（当前模型 ${own?.samples||0} 组，有效权重 ${Number(own?.effectiveSamples||0).toFixed(2)}）`;};
    $("confidence").textContent=`${evidenceText("5 小时","primary")}；${evidenceText("每周","secondary")}。${current.settings?.calibrationResetAt?`仅使用 ${new Date(current.settings.calibrationResetAt).toLocaleString()} 之后的数据。`:""}`;
    $("evidence-details").hidden=!evidenceOpen;
    $("evidence-toggle").textContent=evidenceOpen?"收起详情":"查看详情";
    const rows=Object.entries(current.calibration?.models||{}).sort((a,b)=>(b[1].primary?.effectiveSamples||0)-(a[1].primary?.effectiveSamples||0));
    $("evidence-body").replaceChildren(...rows.map(([name,value])=>{const row=document.createElement("tr");for(const text of [name,`${value.primary?.samples||0} / ${Number(value.primary?.effectiveSamples||0).toFixed(2)}`,coefficient(value.primary?.percentPerCostUnit),`${value.secondary?.samples||0} / ${Number(value.secondary?.effectiveSamples||0).toFixed(2)}`,coefficient(value.secondary?.percentPerCostUnit)]){const cell=document.createElement("td");cell.textContent=text;row.appendChild(cell);}return row;}));
    $("sidebar").checked=current.settings?.sidebar===true;
    $("turns").checked=current.settings?.turnBadges===true;
    const displayTime=(value)=>value && Number.isFinite(new Date(value).getTime())?new Date(value).toLocaleString():"--";
    $("last-cdp-update").textContent=`上次收到 CDP 更新：${displayTime(lastCdpUpdateAt)}`;
    $("state-persisted-at").textContent=`state.json 最近成功写入（后端报告）：${displayTime(current.persistence?.lastPersistedAt)}`;
    $("widget-version").textContent=`浮窗版本 ${displayVersion}`;
    const reset=current.resetProbability;
    $("reset-p12h").textContent=rate(reset?.p12h);
    $("reset-p24h").textContent=rate(reset?.p24h);
    $("reset-p48h").textContent=rate(reset?.p48h);
    $("reset-p72h").textContent=rate(reset?.p72h);
    $("reset-checked").textContent=reset?`数据检查时间：${displayTime(reset.checkedAt)}。`:"尚未取到预测数据，需要本机能访问 codex.gussuriworks.com。";
    const flagged=alertAt(reset?.p48h);
    $("reset-flag").hidden=!flagged;
    $("reset-flag").title=flagged?`48 小时内重置 Codex 额度概率 ${rate(reset.p48h)}`:"";
    $("usage-view").hidden=settingsPage||resetPage;
    $("settings-view").hidden=!settingsPage;
    $("reset-view").hidden=!resetPage;
    root.querySelector(".panel").hidden=!open;
    root.querySelector(".widget").setAttribute("aria-expanded",String(open));
    side.shadowRoot.querySelector(".badge").textContent=`5h余 ${fiveRemaining} · 1w余 ${weekRemaining}`;
  }

  function placeMain() {
    if (host.parentElement!==document.body) document.body.appendChild(host);
    const composer=locateComposer();
    if (!composer) {host.hidden=true;window.__CODEX_USAGE_WIDGET_DEBUG__={status:"degraded",reason:"composer-not-found"};return;}
    if (watched!==composer.element) {sizeObserver.disconnect();watched=composer.element;sizeObserver.observe(watched);sizeObserver.observe(host);}
    const result=place({composerRect:composer.rect,controlRects:buttons(composer.element).map(rect),normalWidth:260,compactWidth:150,viewportWidth:innerWidth});
    if (!result.ok) {host.hidden=true;window.__CODEX_USAGE_WIDGET_DEBUG__={status:"degraded",reason:result.reason,composerStrategy:composer.strategy};return;}
    host.hidden=false;host.dataset.compact=String(result.compact);
    host.style.width=`${Math.floor(result.width)}px`;host.style.left=`${Math.round(result.left)}px`;
    const h=rect(host).height||44;
    host.style.top=`${Math.round(Math.max(8,Math.min(innerHeight-h-8,result.topCenter-h/2)))}px`;
    host.dataset.panelBelow=String(rect(host).top<Math.min(300,innerHeight*.75)+16);
    if (result.row.some((r)=>overlaps(rect(host),r))) {host.hidden=true;window.__CODEX_USAGE_WIDGET_DEBUG__={status:"degraded",reason:"control-collision"};return;}
    const panelWidth=Math.min(380,innerWidth-16);
    host.style.setProperty("--panel-left",`${Math.max(8-result.left,Math.min(0,innerWidth-8-result.left-panelWidth))}px`);
    window.__CODEX_USAGE_WIDGET_DEBUG__={status:"ready",composerStrategy:composer.strategy,availableWidth:result.maxWidth,compact:result.compact,lastPlacementAt:Date.now()};
  }

  function placeSidebar() {
    if (side.parentElement!==document.body) document.body.appendChild(side);
    side.hidden=true;
    if (!current.settings?.sidebar) return;
    const target=[...document.querySelectorAll("aside,nav,[role=navigation]")].filter(visible).map((element)=>({element,box:rect(element)}))
      .filter(({box})=>box.left<innerWidth*.2&&box.width>=120&&box.width<=innerWidth*.38&&box.height>=180).sort((a,b)=>b.box.height-a.box.height)[0];
    if (!target) return;
    const width=Math.min(230,target.box.width-16),left=target.box.left+8;
    const occupied=[...target.element.querySelectorAll("button,[role=button],a[href],input,[role=link],li,p")].filter(visible).map(rect);
    const textWalker=document.createTreeWalker(target.element,NodeFilter.SHOW_TEXT);
    let textNode,scanned=0;
    while ((textNode=textWalker.nextNode()) && scanned++<300) {
      if (compact(textNode.nodeValue) && visible(textNode.parentElement)) occupied.push(rect(textNode.parentElement));
    }
    for (let top=Math.min(target.box.bottom-38,innerHeight-36);top>=Math.max(target.box.top+10,8);top-=36) {
      const candidate={left,right:left+width,top,bottom:top+28};
      if (!occupied.some((button)=>overlaps(candidate,button))) {
        side.style.left=`${Math.round(left)}px`;side.style.top=`${Math.round(top)}px`;side.style.width=`${Math.floor(width)}px`;side.hidden=false;return;
      }
    }
  }

  function messageRect(message) {
    const mark=messageMarker(message);
    if (mark.length<16) return null;
    const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    let node;
    while ((node=walker.nextNode())) {
      if (!compact(node.nodeValue).includes(mark.slice(0,36))) continue;
      let element=node.parentElement;
      for (let depth=0;element&&depth<6;depth++,element=element.parentElement) {
        const box=rect(element);
        if (compact(element.innerText).includes(mark)&&box.width>180&&box.height>15&&box.height<innerHeight*.8) return box;
      }
    }
    return null;
  }
  function turnHost(turn) {
    let item=turnHosts.get(turn.turnId);
    if (item) return item;
    item=document.createElement("span");item.dataset.cuoTurn=turn.turnId;item.style.cssText="position:fixed;z-index:900;pointer-events:none";
    item.attachShadow({mode:"open"}).innerHTML=`<style>:host([hidden]){display:none!important}.badge{display:block;padding:3px 7px;border:1px solid color-mix(in srgb,CanvasText 16%,transparent);border-radius:999px;background:Canvas;color:CanvasText;font:500 10px system-ui;white-space:nowrap}</style><span class="badge"></span>`;
    document.body.appendChild(item);turnHosts.set(turn.turnId,item);return item;
  }
  function placeTurns() {
    for (const item of turnHosts.values()) item.hidden=true;
    if (!current.settings?.turnBadges) return;
    for (const turn of (activeSession()?.turns||[]).slice(-30)) {
      const message=messageRect(turn.lastAssistantMessage);
      if (!message||message.bottom<0||message.top>innerHeight) continue;
      const row=[...document.querySelectorAll("button,[role=button]")].filter(visible).map(rect)
        .filter((r)=>r.top>=message.bottom-8&&r.top<=message.bottom+76&&r.left>=message.left-20&&r.right<=message.right+30).sort((a,b)=>a.left-b.left);
      if (!row.length) continue;
      const item=turnHost(turn);
      item.shadowRoot.querySelector(".badge").textContent=`本轮 ${pair(turn.quotaEstimate)}`;item.hidden=false;
      const box=rect(item),end=row.at(-1),left=end.right+8,top=end.top+(end.height-box.height)/2;
      const candidate={left,right:left+box.width,top,bottom:top+box.height};
      if (candidate.right>Math.min(innerWidth-8,message.right+30)||row.some((button)=>overlaps(candidate,button))) {item.hidden=true;continue;}
      item.style.left=`${Math.round(left)}px`;item.style.top=`${Math.round(top)}px`;
    }
  }

  function ensure() {
    scheduled=null;if (!document.body) return;
    const detectedMode=appMode(document);
    if (detectedMode) lastAppMode=detectedMode;
    const hiddenReason=detectedMode==="codex"?null:detectedMode==="chatgpt"?"chatgpt-mode":ordinaryChat(document)?"ordinary-chat":newWorkChat(document)?"new-work-chat":lastAppMode==="chatgpt"?"chatgpt-mode":null;
    if (hiddenReason) {
      host.hidden=true;side.hidden=true;for (const item of turnHosts.values()) item.hidden=true;
      window.__CODEX_USAGE_WIDGET_DEBUG__={status:"hidden",reason:hiddenReason};
      return;
    }
    data();placeMain();placeSidebar();placeTurns();
  }
  function schedule() {clearTimeout(scheduled);scheduled=setTimeout(ensure,120);}
  const sizeObserver=new ResizeObserver(schedule);
  const observer=new MutationObserver(schedule);
  observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["class","aria-label","aria-pressed","placeholder","data-placeholder","data-conversation-id","data-thread-id"]});
  const fallback=setInterval(()=>{if(!document.hidden)ensure();},20_000);
  const onScroll=()=>{if(!document.hidden)schedule();};
  const onPointer=(event)=>{if(open&&!event.composedPath().includes(host)){open=false;settingsPage=false;resetPage=false;schedule();}};
  addEventListener("resize",schedule,{passive:true});document.addEventListener("scroll",onScroll,{capture:true,passive:true});document.addEventListener("visibilitychange",schedule);document.addEventListener("pointerdown",onPointer);
  root.querySelector(".widget").addEventListener("click",()=>{open=!open;if(!open){settingsPage=false;resetPage=false;}schedule();});
  $("scope-last").addEventListener("click",()=>{detailScope="last";schedule();});
  $("scope-session").addEventListener("click",()=>{detailScope="session";schedule();});
  $("settings-open").addEventListener("click",()=>{settingsPage=true;resetPage=false;schedule();});
  $("settings-back").addEventListener("click",()=>{settingsPage=false;schedule();});
  $("reset-open").addEventListener("click",()=>{resetPage=true;settingsPage=false;schedule();});
  $("reset-back").addEventListener("click",()=>{resetPage=false;schedule();});
  $("evidence-toggle").addEventListener("click",()=>{evidenceOpen=!evidenceOpen;schedule();});
  $("evidence-clear").addEventListener("click",()=>{
    if (!confirm("清空当前校准证据？会话和 token 记录仍会保留，之后的有效观测区间将重新校准。")) return;
    try {window.__codexUsageSaveSettings?.(JSON.stringify({action:"clearCalibrationEvidence"}));} catch { /* CDP reconnects */ }
  });
  root.addEventListener("change",(event)=>{
    if (!event.target.matches("input")) return;
    const settings={sidebar:$("sidebar").checked,turnBadges:$("turns").checked};
    current.settings={...current.settings,...settings};
    try {window.__codexUsageSaveSettings?.(JSON.stringify({action:"updateSettings",settings}));} catch { /* CDP reconnects */ }
    schedule();
  });
  window.__codexUsageOverlayV2={version:implementationVersion,update(next){current=next||{};lastCdpUpdateAt=Date.now();schedule();},destroy(){clearTimeout(scheduled);clearInterval(fallback);observer.disconnect();sizeObserver.disconnect();removeEventListener("resize",schedule);document.removeEventListener("scroll",onScroll,true);document.removeEventListener("visibilitychange",schedule);document.removeEventListener("pointerdown",onPointer);host.remove();side.remove();for(const item of turnHosts.values())item.remove();delete window.__codexUsageOverlayV2;delete window.__CODEX_USAGE_WIDGET_SESSION__;}};
  ensure();
}

const helpers=`(${toolbarPlacement.toString()}),(${intersects.toString()}),(${messageMarker.toString()}),(${formatQuota.toString()}),(${formatRemaining.toString()}),(${conversationQuota.toString()}),(${detectPageSessionId.toString()}),(${resetAlert.toString()}),(${isOrdinaryChat.toString()}),(${isNewWorkChat.toString()}),(${detectAppMode.toString()})`;
const serialize=(state)=>JSON.stringify(state).replaceAll("<","\\u003c");
export function injectionSource(state) {return `(${bootstrap.toString()})(${serialize(state)},${helpers},${WIDGET_IMPLEMENTATION_VERSION},${JSON.stringify(WIDGET_DISPLAY_VERSION)})`;}
export function updateSource(state) {const data=serialize(state);return `window.__codexUsageOverlay?.destroy();if(window.__codexUsageOverlayV2?.version!==${WIDGET_IMPLEMENTATION_VERSION})window.__codexUsageOverlayV2?.destroy();window.__codexUsageOverlayV2?window.__codexUsageOverlayV2.update(${data}):(${bootstrap.toString()})(${data},${helpers},${WIDGET_IMPLEMENTATION_VERSION},${JSON.stringify(WIDGET_DISPLAY_VERSION)})`;}

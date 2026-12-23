const ENDPOINT = "http://127.0.0.1:47839/api/session";
const CODEX_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TOKENS = new Intl.NumberFormat("zh-CN");

export function sessionIdOf(snapshot) {
  const id = snapshot?.sessionId;
  return typeof id === "string" && CODEX_ID.test(id) ? id : null;
}

export async function requestUsage(sessionId, signal, fetchSession = fetch) {
  if (!sessionIdOf({ sessionId })) return { message: "等待 Codex 会话" };
  const url = new URL(ENDPOINT);
  url.search = new URLSearchParams({ id: sessionId, recover: "1" });
  try {
    const response = await fetchSession(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      redirect: "error",
      cache: "no-store",
    });
    if (response.status === 404) {
      const error = await response.json().catch(() => null);
      if (error?.error === "session-not-found") return { message: "当前会话暂无用量记录" };
    }
    if (!response.ok) return { message: "用量服务暂不可用" };
    const session = await response.json();
    if (session?.sessionId !== sessionId || !Array.isArray(session.turns)) {
      return { message: "用量服务返回了无效会话数据" };
    }
    return { session };
  } catch {
    return { message: "用量服务暂不可用" };
  }
}

function tokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? TOKENS.format(value) : "—";
}

function quotaText(estimate, status) {
  if (status === "unlimited") return "不限";
  const percent = estimate?.percent;
  if (!Number.isFinite(percent) || percent < 0) return "未知";
  const lowerBound = estimate.source === "observed-lower-bound" || estimate.source === "estimated-lower-bound";
  const amount = lowerBound ? `≥${percent}` : `≈${Number(percent.toPrecision(3))}`;
  return `${amount}%${estimate.partialHistory ? "（部分）" : ""}`;
}

function quotaRow(estimate, windows) {
  return `5h ${quotaText(estimate?.primary, windows?.primary)} · 1w ${quotaText(estimate?.secondary, windows?.secondary)}`;
}

function total(summary) {
  return `${summary?.approximate ? "≈" : ""}${tokens(summary?.totalTokens)} Token`;
}

export function displayRows(session, expanded) {
  const turn = session.activeTurn ?? session.turns.at(-1);
  const turnLabel = session.activeTurn ? "当前轮" : "上一轮";
  const conversation = session.conversationQuotaEstimate;
  const excluded = Object.values(conversation ?? {}).some((item) => item?.excludesActive);
  const quotaLabel = !conversation && session.activeTurn ? "会话累计（不含本轮）"
    : excluded ? "会话累计（部分额度未计本轮）" : "会话累计";
  const rows = [
    `${quotaLabel} ${quotaRow(conversation ?? session.quotaEstimate, session.quotaWindows)}`,
    `${turnLabel} ${quotaRow(turn?.quotaEstimate, session.quotaWindows)}`,
  ];
  if (expanded) {
    const usage = session.usageSummary;
    rows.push(
      `${session.activeTurn ? "已完成轮合计" : "会话合计"} ${total(usage)}`,
      `输入 ${tokens(usage?.inputTokens)} · 缓存命中 ${tokens(usage?.cachedInputTokens)}`,
      `输出 ${tokens(usage?.outputTokens)} · 推理 ${tokens(usage?.reasoningOutputTokens)}`,
    );
    if (turn) {
      rows.push(
        `${turnLabel} ${total(turn.usageSummary)}`,
        `输入 ${tokens(turn.usageSummary?.inputTokens)} · 输出 ${tokens(turn.usageSummary?.outputTokens)}`,
      );
    }
  }
  return rows;
}

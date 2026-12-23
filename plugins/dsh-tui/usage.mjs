import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const ENDPOINT = "http://127.0.0.1:47839/api/session";
const SERVERS_FILE = join(homedir(), ".dsh-tui", "inject", "servers.json");
const CODEX_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TOKENS = new Intl.NumberFormat("zh-CN");

export function sessionIdOf(snapshot) {
  const id = snapshot?.sessionId;
  return typeof id === "string" && CODEX_ID.test(id) ? id : null;
}

export async function discoverSessionId(read = readFile, pid = process.pid) {
  try {
    const records = JSON.parse(await read(SERVERS_FILE, "utf8"));
    if (!Array.isArray(records)) return null;
    const ids = new Set(records.filter((record) => record?.pid === pid).map(sessionIdOf));
    ids.delete(null);
    return ids.size === 1 ? ids.values().next().value : null;
  } catch {
    return null;
  }
}

export async function requestUsage(sessionId, signal, fetchSession = fetch) {
  if (!sessionIdOf({ sessionId })) return { message: "等待 Codex 会话" };
  const url = new URL(ENDPOINT);
  url.search = new URLSearchParams({ id: sessionId, recover: "1" });
  const response = await fetchSession(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    redirect: "error",
    cache: "no-store",
  }).catch(() => null);
  if (!response) return { offline: true, message: "用量服务暂不可用" };
  try {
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
    return { message: "用量服务返回了无效会话数据" };
  }
}

function tokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? TOKENS.format(value) : "—";
}

function quotaText(estimate, status, compact = false) {
  if (status === "unlimited") return "不限";
  const percent = estimate?.percent;
  if (!Number.isFinite(percent) || percent < 0) return "未知";
  const lowerBound = estimate.source === "observed-lower-bound" || estimate.source === "estimated-lower-bound";
  const amount = lowerBound ? `≥${percent}` : `≈${Number(percent.toPrecision(3))}`;
  return `${amount}%${estimate.partialHistory ? (compact ? "*" : "（部分）") : ""}`;
}

export async function setQuotaBarMode(quotaBarMode, fetchSettings = fetch) {
  const response = await fetchSettings(new URL("/api/quota/bar-mode", ENDPOINT), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quotaBarMode }),
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
  return response?.ok && (await response.json().catch(() => null))?.quotaBarMode === quotaBarMode;
}

function quotaBars(percent, columns) {
  const full = Math.floor(percent / 20);
  const remainder = percent % 20;
  const multiplier = ` ×${full}`;
  const compressedWidth = Math.max(1, Math.min(Math.floor(columns * 0.8), columns - multiplier.length));
  const bars = full > 3
    ? ["█".repeat(compressedWidth) + multiplier]
    : Array(full).fill("█".repeat(columns));
  if (remainder > 0 || full === 0) {
    const eighths = Math.min(columns * 8 - 1, Math.ceil(remainder / 20 * columns * 8));
    const filled = Math.floor(eighths / 8);
    const edge = " ▏▎▍▌▋▊▉"[eighths % 8].trim();
    bars.push("█".repeat(filled) + edge + "░".repeat(columns - filled - edge.length));
  }
  return bars;
}

function quotaRows(label, estimate, windows, columns, classic) {
  return [label, ...["primary", "secondary"].flatMap((window, index) => {
    const value = estimate?.[window];
    const status = windows?.[window];
    const row = `${index === 0 ? "5h" : "1w"} ${quotaText(value, status)}`;
    const percent = value?.percent;
    if (status === "unlimited" || !Number.isFinite(percent) || percent < 0) return [row];
    if (classic) {
      const level = Math.min(8, Math.ceil(percent * 8 / 100));
      return [`${row} ${"·▁▂▃▄▅▆▇█"[level]}`];
    }
    return [row, ...quotaBars(percent, columns)];
  })];
}

function total(summary) {
  return `${summary?.approximate ? "≈" : ""}${tokens(summary?.totalTokens)} Token`;
}

function quotaSummary(session) {
  const turn = session.activeTurn ?? session.turns.at(-1);
  const conversation = session.conversationQuotaEstimate;
  const excluded = Boolean(session.activeTurn && !conversation);
  return {
    turn,
    turnLabel: session.activeTurn ? "当前" : "上轮",
    conversation: conversation ?? session.quotaEstimate,
    excluded,
    partiallyExcluded: ["primary", "secondary"].some((window) => conversation?.[window]?.excludesActive),
  };
}

export function statusSummary(session) {
  const { turn, turnLabel, conversation, excluded, partiallyExcluded } = quotaSummary(session);
  const pair = (estimate) => ["primary", "secondary"].map((window) =>
    quotaText(estimate?.[window], session.quotaWindows?.[window], true)).join("/");
  const marker = excluded || partiallyExcluded ? "†" : "";
  return `5h/1w  合计${marker} ${pair(conversation)}  ${turnLabel} ${pair(turn?.quotaEstimate)}`;
}

export function displayRows(session, expanded, columns) {
  const { turn, conversation, excluded, partiallyExcluded } = quotaSummary(session);
  const turnLabel = session.activeTurn ? "当前轮" : "上一轮";
  const quotaLabel = excluded ? "已完成轮合计" : "会话合计";
  const classic = session.quotaBarMode === "classic";
  const rows = [
    ...quotaRows(`${quotaLabel}${partiallyExcluded ? "†" : ""}`, conversation, session.quotaWindows, columns, classic),
    ...quotaRows(turnLabel, turn?.quotaEstimate, session.quotaWindows, columns, classic),
  ];
  if (partiallyExcluded) rows.push("† 部分窗口尚未计入当前轮");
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

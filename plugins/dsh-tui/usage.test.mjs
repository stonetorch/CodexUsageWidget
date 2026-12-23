import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "./index.mjs";
import { discoverSessionId, displayRows, requestUsage, sessionIdOf, statusSummary } from "./usage.mjs";

const sessionId = "019aaaaa-1234-1234-1234-123456789abc";
const estimate = { primary: { percent: 5 }, secondary: { percent: 1.25 } };
const turn = { usageSummary: { totalTokens: 75 }, quotaEstimate: estimate };
const session = {
  sessionId,
  usageSummary: { totalTokens: 1234, cachedInputTokens: 700, approximate: true },
  quotaEstimate: estimate,
  quotaWindows: { primary: "unlimited", secondary: "available" },
  activeTurn: turn,
  turns: [{ usageSummary: { totalTokens: 53 } }, { usageSummary: { totalTokens: 66 } }],
};

test("registers only on explicit Codex launches", () => {
  const old = process.env.DSH_TUI_BACKEND;
  const registered = [];
  const views = [];
  const ctx = {
    tuiPanels: { register: (descriptor) => registered.push(descriptor) },
    tuiStatus: { registerView: (descriptor) => views.push(descriptor) },
  };
  try {
    delete process.env.DSH_TUI_BACKEND;
    apply(ctx);
    process.env.DSH_TUI_BACKEND = "dsh";
    apply(ctx);
    assert.equal(registered.length, 0);
    assert.equal(views.length, 0);
    process.env.DSH_TUI_BACKEND = "codex";
    apply(ctx);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].apiVersion, 1);
    assert.equal(typeof registered[0].component, "function");
    assert.equal(views.length, 1);
    assert.equal(views[0].maxRows, 1);
    assert.equal(typeof views[0].component, "function");
  } finally {
    if (old === undefined) delete process.env.DSH_TUI_BACKEND;
    else process.env.DSH_TUI_BACKEND = old;
  }
});

test("discovers a single valid thread for this process only", async () => {
  const otherId = "019bbbbb-1234-1234-1234-123456789abc";
  const records = [
    null,
    { pid: 9, sessionId: otherId },
    { pid: 7, sessionId: "invalid" },
    { pid: 7, sessionId },
  ];
  assert.equal(await discoverSessionId(async () => JSON.stringify(records), 7), sessionId);
  assert.equal(await discoverSessionId(async () => JSON.stringify(records), 6), null);
  records.push({ pid: 7, sessionId: otherId });
  assert.equal(await discoverSessionId(async () => JSON.stringify(records), 7), null);
  assert.equal(await discoverSessionId(async () => "[", 7), null);
});

test("queries only the current thread and rejects unrelated DTOs", async () => {
  const signal = new AbortController().signal;
  assert.equal(sessionIdOf({ sessionId }), sessionId);
  assert.equal(sessionIdOf({ sessionId: "", cwd: "codex" }), null);
  assert.equal((await requestUsage("", signal, assert.fail)).message, "等待 Codex 会话");
  const result = await requestUsage(sessionId, signal, async (url, options) => {
    assert.equal(url.href, `http://127.0.0.1:47839/api/session?id=${sessionId}&recover=1`);
    assert.equal(options.redirect, "error");
    return Response.json(session);
  });
  assert.deepEqual(result, { session });
  const wrong = await requestUsage(sessionId, signal, async () => Response.json({ ...session, sessionId: "other" }));
  assert.match(wrong.message, /无效会话/);
  const missing = await requestUsage(sessionId, signal, async () => Response.json({ error: "session-not-found" }, { status: 404 }));
  assert.match(missing.message, /暂无用量/);
  const disconnected = await requestUsage(sessionId, signal, async () => { throw new TypeError("fetch failed"); });
  assert.match(disconnected.message, /暂不可用/);
});

test("shows completed-history totals and the active turn when the full estimate is missing", () => {
  const active = {
    ...session,
    activeTurn: { ...turn, quotaEstimate: { secondary: { percent: 0.5, source: "observed-lower-bound" } } },
  };
  assert.deepEqual(displayRows(active, false, 80), [
    "已完成轮合计 5h 不限 · 1w ≈1.25% ▁",
    "当前轮 5h 不限 · 1w ≥0.5% ▁",
  ]);
  assert.equal(statusSummary(active), "5h/1w  合计† 不限/≈1.25%  当前 不限/≥0.5%");
});

test("prioritizes the conversation estimate and marks partial or excluded values", () => {
  const active = {
    ...session,
    quotaWindows: { primary: "available", secondary: "available" },
    conversationQuotaEstimate: {
      primary: { percent: 125, partialHistory: true },
      secondary: { percent: 0, excludesActive: true },
    },
  };
  assert.equal(statusSummary(active), "5h/1w  合计† ≈125%*/≈0%  当前 ≈5%/≈1.25%");
  assert.deepEqual(displayRows(active, false, 80), [
    "会话合计† 5h ≈125%（部分） █ · 1w ≈0% ·",
    "当前轮 5h ≈5% ▁ · 1w ≈1.25% ▁",
    "† 部分窗口尚未计入当前轮",
  ]);
});

test("wraps between complete quota windows at the 28-cell split-panel minimum", () => {
  const active = {
    ...session,
    quotaWindows: {},
    conversationQuotaEstimate: {
      primary: { percent: 125, partialHistory: true },
      secondary: { percent: 12.34, source: "observed-lower-bound" },
    },
  };
  assert.deepEqual(displayRows(active, false, 28), [
    "会话合计 5h ≈125%（部分） █",
    "  1w ≥12.34% ▁",
    "当前轮 5h ≈5% ▁",
    "  1w ≈1.25% ▁",
  ]);
  assert.deepEqual(displayRows(active, false, 20), [
    "会话合计",
    "5h ≈125%（部分） █",
    "1w ≥12.34% ▁",
    "当前轮 5h ≈5% ▁",
    "  1w ≈1.25% ▁",
  ]);
});

test("uses known estimates for unknown or omitted windows and shows token details only when expanded", () => {
  const closed = { ...session, activeTurn: null, quotaWindows: { primary: "unknown" } };
  const last = displayRows(closed, true, 80);
  assert.equal(last[0], "会话合计 5h ≈5% ▁ · 1w ≈1.25% ▁");
  assert.equal(last[1], "上一轮 5h 未知 · 1w 未知");
  assert.deepEqual(displayRows(closed, false, 80), last.slice(0, 2));
  assert.ok(last.includes("会话合计 ≈1,234 Token"));
  assert.ok(last.includes("输入 — · 缓存命中 700"));
  assert.ok(last.includes("上一轮 66 Token"));
  assert.equal(statusSummary(closed), "5h/1w  合计 ≈5%/≈1.25%  上轮 未知/未知");
});

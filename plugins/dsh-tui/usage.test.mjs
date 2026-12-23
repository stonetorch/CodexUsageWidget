import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "./index.mjs";
import { displayRows, requestUsage, sessionIdOf } from "./usage.mjs";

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
  const ctx = { tuiPanels: { register: (descriptor) => registered.push(descriptor) } };
  try {
    delete process.env.DSH_TUI_BACKEND;
    apply(ctx);
    process.env.DSH_TUI_BACKEND = "dsh";
    apply(ctx);
    assert.equal(registered.length, 0);
    process.env.DSH_TUI_BACKEND = "codex";
    apply(ctx);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].apiVersion, 1);
    assert.equal(typeof registered[0].component, "function");
  } finally {
    if (old === undefined) delete process.env.DSH_TUI_BACKEND;
    else process.env.DSH_TUI_BACKEND = old;
  }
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

test("formats active or most recent turn, unlimited and unknown windows", () => {
  const rows = displayRows(session, false);
  assert.deepEqual(rows, ["5h 不限 · 1w ≈1.25%", "会话合计 ≈1,234 Token", "当前轮 75 Token", "5h 不限 · 1w ≈1.25%"]);
  const last = displayRows({ ...session, activeTurn: null, quotaWindows: { primary: "unknown", secondary: "available" } }, true);
  assert.equal(last[0], "5h 未知 · 1w ≈1.25%");
  assert.equal(last[2], "上一轮 66 Token");
  assert.ok(last.includes("输入 — · 缓存命中 700"));
  assert.ok(last.includes("上一轮明细"));
  assert.equal(displayRows({ ...session, quotaWindows: undefined }, false)[0], "5h 未知 · 1w 未知");
});

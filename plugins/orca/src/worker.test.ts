import { assert, mockHost, mountWorker, test } from "orca/testing";
import * as main from "./worker";

const capabilities = ["workspace:read", "agent:read"];
const cwd = "C:\\Dev\\Orca & Codex";
const context = { workspaceId: "ws", displayName: "项目", branch: "main", terminals: [] };
const workspace = { id: "ws", name: "项目", path: cwd, hostId: "local", kind: "worktree", branch: "main" };

test("scopes lookup, matches only exact Orca IDs, and returns active and last-turn usage", async () => {
  const urls: URL[] = [];
  let quotaBarMode = "segmented";
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url);
    assert.equal(url.origin, "http://127.0.0.1:47839");
    assert.equal(init?.redirect, "error");
    if (url.pathname === "/api/quota/bar-mode") {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), { quotaBarMode: "horizontal" });
      quotaBarMode = "horizontal";
      return Response.json({ quotaBarMode });
    }
    if (url.pathname === "/api/sessions") {
      assert.equal(url.searchParams.get("cwd"), cwd);
      return Response.json({ quotaBarMode, sessions: [
        { sessionId: "history", cwd },
        { sessionId: "active", cwd: "c:/dev/orca & codex/sub", running: true },
        { sessionId: "similar", cwd: cwd + "-other" },
        { sessionId: "escaped", cwd: cwd + "\\..\\other" },
      ] });
    }
    assert.equal(url.pathname, "/api/session");
    assert.equal(url.searchParams.get("recover"), "1");
    assert.equal(url.searchParams.get("preview"), "1");
    const sessionId = url.searchParams.get("id");
    return Response.json({
      sessionId, cwd, usageSummary: { totalTokens: 100 },
      activeTurn: sessionId === "active" ? { usageSummary: { totalTokens: 3 } } : null,
      turns: [{ usageSummary: { totalTokens: 1 } }, { usageSummary: { totalTokens: 2 } }],
      quotaWindows: { primary: "unlimited", secondary: "available" },
      title: "索引标题",
      preview: sessionId === "active" ? {
        firstQuestion: "首条提示词",
        latestAnswer: "中间轮次的回复",
        first: { question: "首轮内更新后的提示词", answer: "首轮回复" },
        last: { question: "继续处理", answer: " " },
      } : {
        first: { answer: "首轮回复" },
        last: { answer: "最新回复" },
      },
    });
  };
  const host = mockHost({ capabilities, results: {
    "workspace.readContext": context,
    "workspace.list": { workspaces: [workspace], truncated: false },
    "agents.list": { agents: [
      { agent: "codex", terminalId: null, state: "working", stateStartedAt: 0, sessionId: "active", title: "关联标题" },
      { agent: "codex", terminalId: null, state: "working", stateStartedAt: 0, sessionId: "orca_session_id:history", title: "不能关联" },
    ] },
  } });
  const worker = await mountWorker(main, { host });
  try {
    const result = await worker.request("usage.read", { page: 0, quotaBarMode: "horizontal" });
    assert.equal(result.state, "ready");
    if (result.state !== "ready") throw new Error("Expected ready");
    assert.equal(result.quotaBarMode, "horizontal");
    assert.deepEqual(result.rows.map((row) => [row.id, row.running, row.linked, row.turn?.usageSummary?.totalTokens]), [
      ["active", true, true, 3], ["history", false, false, 2],
    ]);
    assert.equal(result.rows[0].windows.primary, "unlimited");
    assert.deepEqual(result.rows.map(({ title, reply }) => [title, reply]), [
      ["首条提示词", "中间轮次的回复"], ["索引标题", "最新回复"],
    ]);
    assert.equal(urls.length, 4);
    assert.deepEqual(worker.refusals, []);
  } finally {
    globalThis.fetch = original;
    await worker.deactivate();
  }
});

test("skips backend contact for an unverified or remote workspace", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("Unexpected request"); };
  try {
    for (const [hostId, id, state] of [
      ["local", "other", "unmapped-workspace"], ["ssh:server", "ws", "remote-workspace"],
    ]) {
      const host = mockHost({ capabilities, results: {
        "workspace.readContext": context,
        "workspace.list": { workspaces: [{ ...workspace, id, hostId }], truncated: false },
      } });
      const worker = await mountWorker(main, { host });
      try {
        assert.deepEqual(await worker.request("usage.read", { page: 0 }), { state });
      } finally {
        await worker.deactivate();
      }
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("retries a visible panel read when the backend becomes healthy", async () => {
  const original = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (paths.length === 1) throw new TypeError("Connection refused");
    if (path === "/health") return Response.json({ running: true, dashboard: true });
    return Response.json({ sessions: [] });
  };
  const host = mockHost({ capabilities, results: {
    "workspace.readContext": context,
    "workspace.list": { workspaces: [workspace], truncated: false },
    "agents.list": { agents: [] },
  } });
  const worker = await mountWorker(main, { host });
  try {
    const result = await worker.request("usage.read", { page: 0, autoStart: true });
    assert.equal(result.state, "ready");
    assert.deepEqual(paths, ["/api/sessions", "/health", "/api/sessions"]);
  } finally {
    globalThis.fetch = original;
    await worker.deactivate();
  }
});

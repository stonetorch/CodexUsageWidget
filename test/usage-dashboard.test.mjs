import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { enqueueHookEvent } from "../src/hook-queue.mjs";
import { drainHookEvents } from "../src/hook-queue-consumer.mjs";
import { startHookServer } from "../src/hook-server.mjs";
import { StateStore } from "../src/state-store.mjs";
import { dashboardHtml, dashboardScript } from "../src/usage-dashboard.mjs";
import { createUsageAnalysis, normalizeAccountLimits } from "../src/usage-analysis.mjs";

const sessionId = "4ddff8bd-2e34-4096-89ab-5a85c911e305";
const olderId = "4ddff8bd-2e34-4096-89ab-5a85c911e306";
const reviewId = "4ddff8bd-2e34-4096-89ab-5a85c911e307";
const legacyReviewId = "4ddff8bd-2e34-4096-89ab-5a85c911e308";
const turnId = "first-turn";
const orcaPreamble = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\r\n"
  + "Your task ID is: task_example\r\n" + "Orca coordination instructions ".repeat(20)
  + "\r\n\r\n=== TASK ===\r\n";

function writeTranscript(filename, id) {
  const entries = [
    { type: "session_meta", payload: { id, cwd: "C:/workspace" } },
    { type: "turn_context", payload: { turn_id: turnId, model: "gpt-6-sol" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [
      { type: "input_text", text: "# AGENTS.md instructions for C:/workspace\n\n<INSTRUCTIONS>仓库说明</INSTRUCTIONS>" },
      { type: "input_text", text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>工作区说明</INSTRUCTIONS>" },
      { type: "input_text", text: "<environment_context>自动注入的上下文</environment_context>" },
    ] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: " " + orcaPreamble + "<img src=x>\n" + "😀".repeat(200) }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "处理中" }] } },
    { type: "token_usage_record", payload: { turn_id: turnId, turn_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
    { type: "event_msg", payload: { type: "task_complete", last_agent_message: "答".repeat(221) } },
  ];
  fs.writeFileSync(filename, entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

test("records a Stop with the backend closed, then serves its usage and an older transcript", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-dashboard-test-"));
  const transcript = path.join(directory, "rollout-" + sessionId + ".jsonl");
  const older = path.join(directory, "rollout-" + olderId + ".jsonl");
  const queue = path.join(directory, "CodexUsageOverlay", "hook-events");
  const store = new StateStore(path.join(directory, "state.json"));
  let server;
  try {
    const event = {
      hook_event_name: "Stop", session_id: sessionId, turn_id: turnId, transcript_path: transcript,
      cwd: "C:/workspace", last_assistant_message: "private conversation content",
    };
    const hook = spawnSync(process.execPath, [fileURLToPath(new URL("../src/hook-client.mjs", import.meta.url))], {
      env: { ...process.env, LOCALAPPDATA: directory }, input: JSON.stringify(event), encoding: "utf8",
    });
    assert.equal(hook.status, 0, hook.error?.message || hook.stderr);
    assert.equal(hook.stdout.trim(), "{}");
    assert.equal(fs.readdirSync(queue).length, 1);
    const queued = JSON.parse(fs.readFileSync(path.join(queue, fs.readdirSync(queue)[0]), "utf8"));
    assert.ok(queued.recordedAt);
    assert.equal(queued.last_assistant_message, undefined);
    assert.equal(drainHookEvents(store, queue), 0);
    writeTranscript(transcript, sessionId);
    const completed = fs.readFileSync(transcript, "utf8");
    fs.writeFileSync(transcript, completed.split("\n").slice(0, -1).join("\n"));
    assert.equal(drainHookEvents(store, queue), 0);
    assert.equal(fs.readdirSync(queue).length, 1);
    fs.writeFileSync(transcript, completed);

    assert.equal(enqueueHookEvent(event, queue), true);
    assert.equal(drainHookEvents(store, queue), 1);
    assert.deepEqual(fs.readdirSync(queue), []);
    writeTranscript(older, olderId);
    fs.utimesSync(older, new Date(0), new Date(0));
    fs.writeFileSync(path.join(directory, "session_index.jsonl"), [
      JSON.stringify({ id: sessionId, thread_name: "旧标题" }),
      JSON.stringify({ id: sessionId, thread_name: "排查本地用量" }),
      '{"id":',
    ].join("\n"));

    const analysis = createUsageAnalysis(store, { transcriptRoot: directory });
    const database = new DatabaseSync(path.join(directory, "state_5.sqlite"));
    try {
      database.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, thread_source TEXT)");
      const insert = database.prepare("INSERT INTO threads VALUES (?, ?, ?)");
      insert.run(sessionId, "vscode", "user");
      insert.run(reviewId, "vscode", "guardian_review");
      insert.run(legacyReviewId, JSON.stringify({ subagent: { other: "guardian" } }), "subagent");
    } finally {
      database.close();
    }
    store.setActiveTurn(reviewId, { turnId, cwd: "C:/workspace", model: "gpt-6-sol" });
    store.setActiveTurn(legacyReviewId, { turnId, cwd: "C:/workspace", model: "codex-auto-review" });
    let activated = false;
    server = startHookServer({
      port: 0, store, dashboard: {
        analysis, onView() {},
        activateDesktop(attach) { activated = attach; return true; },
        limits() { return null; },
      },
    });
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.match(await (await fetch(base)).text(), /<title>Codex/);
    const script = await (await fetch(base + "/dashboard.js")).text();
    assert.doesNotThrow(() => new Function(script));
    const { sessions, quotaBarMode } = await (await fetch(base + "/api/sessions")).json();
    assert.equal(quotaBarMode, "horizontal");
    const setMode = (body) => fetch(base + "/api/quota/bar-mode", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await setMode({ quotaBarMode: "invalid" })).status, 400);
    for (const mode of ["segmented", "horizontal"]) {
      const response = await setMode({ quotaBarMode: mode });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { quotaBarMode: mode });
    }
    assert.deepEqual(await (await setMode({ quotaBarMode: "classic" })).json(), { quotaBarMode: "classic" });
    assert.equal((await (await fetch(base + "/api/sessions")).json()).quotaBarMode, "classic");
    assert.deepEqual(sessions.map((session) => session.sessionId), [sessionId]);
    assert.equal(Object.hasOwn(sessions[0], "title"), false);
    const titled = await (await fetch(base + "/api/sessions?preview=1")).json();
    assert.deepEqual(titled.sessions.map((session) => session.sessionId), [sessionId]);
    assert.equal(titled.sessions[0].title, "排查本地用量");
    const inWorkspace = await (await fetch(base + "/api/sessions?cwd=" + encodeURIComponent("c:\\WORKSPACE"))).json();
    assert.deepEqual(inWorkspace.sessions.map((session) => session.sessionId), [sessionId]);
    assert.equal(inWorkspace.project.quotaEstimate.primary.percent, null);
    assert.equal(inWorkspace.project.windows.secondary, "unknown");
    const outsideWorkspace = await (await fetch(base + "/api/sessions?cwd=" + encodeURIComponent("C:/work"))).json();
    assert.deepEqual(outsideWorkspace.sessions, []);
    assert.equal(outsideWorkspace.project.quotaEstimate.primary.percent, 0);
    const review = await (await fetch(base + "/api/session?id=" + reviewId)).json();
    assert.equal(review.sessionId, reviewId);
    const session = await (await fetch(base + "/api/session?id=" + sessionId)).json();
    assert.equal(session.quotaBarMode, "classic");
    assert.deepEqual(session.quotaWindows, { primary: "unknown", secondary: "unknown" });
    assert.equal(session.usageSummary.totalTokens, 110);
    assert.equal(session.turns[0].turnId, turnId);
    assert.equal(Object.hasOwn(session, "preview"), false);
    assert.equal(Object.hasOwn(session, "quotaComparison"), false);
    const compared = await (await fetch(base + "/api/session?compareQuota=1&id=" + sessionId)).json();
    assert.deepEqual(compared.quotaEstimate, session.quotaEstimate);
    assert.equal(compared.quotaComparison.standard.latest.primary.reason, "insufficient-evidence");
    assert.equal(compared.quotaComparison.standard.evidence.primary.samples, 0);
    assert.equal(compared.quotaComparison.experimental.evidence.primary.mixedSamples, 0);
    assert.equal(compared.quotaComparison.experimental.evidence.secondary.percentPerCostUnit, null);
    const previewUrl = base + "/api/session?preview=1&id=" + sessionId;
    const identity = await (await fetch(previewUrl)).json();
    assert.equal(identity.title, "排查本地用量");
    assert.deepEqual(identity.preview, {
      firstQuestion: "<img src=x> " + "😀".repeat(147) + "…",
      latestAnswer: "答".repeat(219) + "…",
      first: { turnId, question: "<img src=x> " + "😀".repeat(147) + "…", answer: "答".repeat(219) + "…", running: false },
      last: null,
    });
    const active = [
      { type: "turn_context", payload: { turn_id: "middle" } },
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: "第二轮回复" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "active" } },
      { type: "event_msg", payload: { type: "user_message", message: orcaPreamble + "继续检查" } },
      { type: "turn_context", payload: { turn_id: "active" } },
      { type: "event_msg", payload: { type: "user_message", message: orcaPreamble } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "处理中" }] } },
    ];
    fs.appendFileSync(transcript, "\n" + active.map((entry) => JSON.stringify(entry)).join("\n") + '\n{"partial":');
    const updated = await (await fetch(previewUrl)).json();
    assert.deepEqual(updated.preview.first, identity.preview.first);
    assert.equal(updated.preview.firstQuestion, identity.preview.firstQuestion);
    assert.equal(updated.preview.latestAnswer, "第二轮回复");
    assert.deepEqual(updated.preview.last, { turnId: "active", question: "继续检查", answer: null, running: true });
    const quotedPrompt = "You are working inside Orca, a multi-agent IDE. 请解释这条提示。";
    fs.appendFileSync(transcript, "\n" + JSON.stringify({
      type: "event_msg", payload: { type: "user_message", message: quotedPrompt },
    }));
    const quoted = await (await fetch(previewUrl)).json();
    assert.equal(quoted.preview.last.question, quotedPrompt);
    store.setLimits(normalizeAccountLimits({
      limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 10080 }, secondary: null,
    }));
    const weeklyOnly = await (await fetch(base + "/api/session?id=" + sessionId)).json();
    assert.deepEqual(weeklyOnly.quotaWindows, { primary: "unlimited", secondary: "available" });
    assert.equal(analysis.snapshot().limits.secondary.usedPercent, 12);
    store.setLimits(normalizeAccountLimits({
      limitId: "codex", primary: { windowDurationMins: 300 }, secondary: { usedPercent: 12, windowDurationMins: 10080 },
    }));
    assert.equal(analysis.snapshot().quotaWindows.primary, "unknown");
    assert.equal(Object.hasOwn(session.turns[0], "lastAssistantMessage"), false);
    assert.equal((await fetch(base + "/api/session?id=" + olderId)).status, 404);
    const recovered = await (await fetch(base + "/api/session?recover=1&id=" + olderId)).json();
    assert.equal(recovered.usageSummary.totalTokens, 110);
    const resolve = (query) => fetch(base + "/api/session/resolve", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query),
    }).then((response) => response.json());
    assert.equal((await resolve({ sessionId })).sessionId, sessionId);
    const ambiguous = await resolve({ turnId });
    assert.equal(ambiguous.status, "ambiguous");
    assert.deepEqual(ambiguous.candidates, [sessionId, olderId, reviewId, legacyReviewId]);
    assert.equal((await resolve({ cwd: "C:/workspace" })).sessionId, null);
    assert.equal((await resolve({ sessionId: olderId, model: "unrelated" })).status, "conflict");
    assert.equal((await fetch(base + "/api/sessions", { headers: { origin: "https://example.net" } })).status, 403);
    assert.equal((await fetch(base + "/desktop", {
      method: "POST", headers: { "x-cuo-launcher": "1", "x-cuo-attach": "1" },
    })).status, 204);
    assert.equal(activated, true);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("dashboard renders live and historical quota before token details", async () => {
  const html = dashboardHtml.slice(dashboardHtml.indexOf('<section id="metadata"'));
  assert.match(html, /id="session-five".*?id="latest-week".*?<details id="usage-details">.*?id="totals"/s);
  assert.match(html, /<details id="history-details">.*?id="turns"/s);

  const nodes = new Map();
  const node = () => ({
    dataset: {}, children: [], textContent: "",
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    insertCell() { const cell = node(); this.append(cell); return cell; },
    querySelectorAll(selector) { return this.children.filter((child) => selector === "button" && child.dataset.id); },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
  });
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  const activeTurn = { turnId: "active", quotaEstimate: { secondary: { percent: 1, source: "observed-lower-bound" } } };
  const session = {
    sessionId, quotaWindows: { primary: "unlimited", secondary: "available" },
    quotaEstimate: { secondary: { percent: 9, partialHistory: true } },
    title: "<script>会话标题</script>",
    preview: { first: { turnId, question: "<img src=x>", answer: null, running: true }, last: null },
    usageSummary: { totalTokens: 0, approximate: true },
    activeTurn, turns: [{ turnId, quotaEstimate: { secondary: { percent: 2 } } }],
  };
  const responses = {
    "/api/sessions?preview=1": { sessions: [{ sessionId, title: session.title }, { sessionId: olderId }] },
    ["/api/session?id=" + sessionId + "&preview=1"]: session,
    ["/api/session?id=" + olderId + "&preview=1&recover=1"]: { sessionId: olderId },
    "/api/limits": { limits: { secondary: { usedPercent: 23 } }, quotaWindows: session.quotaWindows },
  };
  const standard = { model: "gpt-6-sol", running: true, latest: activeTurn.quotaEstimate,
    cumulative: session.quotaEstimate, evidence: { primary: { samples: 0 }, secondary: { samples: 2 } } };
  const pooled = { samples: 3, mixedSamples: 2, percentPerCostUnit: 4,
    channelWeights: { input: 1, cached: 0.9, output: 1.1 } };
  const experimental = { ...standard, latest: { secondary: { percent: 1.5, source: "pooled" } },
    evidence: { primary: { samples: 0, mixedSamples: 0 }, secondary: pooled } };
  const calibration = { quotaAlgorithm: "standard", standard: standard.evidence, experimental: experimental.evidence };
  responses["/api/quota/calibration"] = calibration;
  responses["/api/session?id=" + sessionId + "&preview=1&compareQuota=1"] = {
    ...session, quotaComparison: { standard, experimental },
  };
  let refresh;
  let rejectSave = true;
  const writes = [];
  runInNewContext(dashboardScript, {
    document: { getElementById: get, createElement: node, querySelector: node },
    URL, URLSearchParams, location: { search: "", href: "http://127.0.0.1/" },
    history: { replaceState() {} },
    fetch: async (url, options) => {
      if (url !== "/api/settings") return { ok: true, json: async () => responses[url] };
      if (options?.method === "POST") {
        writes.push([options.headers["content-type"], JSON.parse(options.body)]);
        if (rejectSave) return { ok: false, status: 500 };
        calibration.quotaAlgorithm = JSON.parse(options.body).quotaAlgorithm;
        session.activeTurn = { ...activeTurn, quotaEstimate: experimental.latest };
        responses["/api/session?id=" + sessionId + "&preview=1&compareQuota=1"].activeTurn = session.activeTurn;
      }
      return { ok: true, json: async () => ({ quotaAlgorithm: calibration.quotaAlgorithm }) };
    },
    setInterval: (callback) => { refresh = callback; },
  });
  await new Promise(setImmediate);
  assert.equal(get("session-five").textContent, "无 5h 限制");
  assert.equal(get("session-week").textContent, "估算下限 10.0%");
  assert.equal(get("latest-label").textContent, "本轮（运行中）");
  assert.equal(get("latest-week").textContent, "至少 1.00%");
  assert.match(get("quota-scope").textContent, /仅含已记录用量/);
  assert.match(get("limits").textContent, /无 5h 限制.*77%/);
  assert.equal(get("totals").children[0].children[1].textContent, "约 0");
  assert.equal(get("sessions").children[0].textContent, session.title);
  assert.equal(get("conversation-title").textContent, session.title);
  assert.equal(get("conversation-preview").children.length, 1);
  assert.equal(get("conversation-preview").children[0].children[1].textContent, "用户：<img src=x>");
  assert.match(get("conversation-preview").children[0].children[2].textContent, /等待回答/);

  get("guide-tab").onclick();
  await new Promise(setImmediate);
  assert.equal(get("usage-page").hidden, true);
  assert.equal(get("quota-guide").hidden, false);
  const comparison = get("comparison-rows").children.map((row) => row.children.map((cell) => cell.textContent));
  assert.deepEqual(comparison.map((row) => row.slice(0, 2)), [["标准", "5h"], ["标准", "1w"], ["实验", "5h"], ["实验", "1w"]]);
  assert.equal(comparison[1][3], "至少 1.00%");
  assert.equal(comparison[3][3], "约 1.50%");
  assert.match(comparison[3][4], /2 个混合模型样本/);
  assert.match(comparison[3][5], /汇总 4 百分点/);
  const algorithm = get("quota-algorithm");
  const save = get("save-algorithm");
  assert.equal(algorithm.value, "standard");
  assert.equal(save.disabled, true);
  algorithm.value = "experimental";
  algorithm.onchange();
  assert.equal(save.disabled, false);
  save.onclick();
  assert.equal(algorithm.disabled, true);
  await new Promise(setImmediate);
  assert.match(get("algorithm-status").textContent, /保存失败/);
  assert.equal(save.disabled, false);
  assert.match(get("calibration-evidence").textContent, /当前全局展示使用标准算法/);
  rejectSave = false;
  save.onclick();
  await new Promise(setImmediate);
  assert.deepEqual(writes, [
    ["application/json", { quotaAlgorithm: "experimental" }],
    ["application/json", { quotaAlgorithm: "experimental" }],
  ]);
  assert.match(get("algorithm-status").textContent, /已保存/);
  assert.match(get("calibration-evidence").textContent, /当前全局展示使用实验算法/);
  get("usage-tab").onclick();
  await new Promise(setImmediate);
  assert.equal(get("quota-guide").hidden, true);
  assert.equal(get("latest-week").textContent, "约 1.50%");

  session.activeTurn = null;
  delete session.quotaWindows;
  refresh();
  await new Promise(setImmediate);
  assert.equal(get("session-five").textContent, "--");
  assert.equal(get("latest-label").textContent, "上一轮");
  assert.equal(get("latest-week").textContent, "约 2.00%");

  get("sessions").children[1].onclick();
  assert.equal(get("conversation").hidden, true);
  assert.match(get("status").textContent, /正在加载/);
  await new Promise(setImmediate);
  assert.equal(get("conversation").hidden, false);
  assert.equal(get("conversation-title").textContent, "未命名会话");
  assert.match(get("conversation-preview").textContent, /暂无可显示/);
});

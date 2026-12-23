import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { enqueueHookEvent } from "../src/hook-queue.mjs";
import { drainHookEvents } from "../src/hook-queue-consumer.mjs";
import { startHookServer } from "../src/hook-server.mjs";
import { StateStore } from "../src/state-store.mjs";
import { createUsageAnalysis, normalizeAccountLimits } from "../src/usage-analysis.mjs";

const sessionId = "4ddff8bd-2e34-4096-89ab-5a85c911e305";
const olderId = "4ddff8bd-2e34-4096-89ab-5a85c911e306";
const turnId = "first-turn";

function writeTranscript(filename, id) {
  const entries = [
    { type: "session_meta", payload: { id, cwd: "C:/workspace" } },
    { type: "turn_context", payload: { turn_id: turnId, model: "gpt-6-sol" } },
    { type: "token_usage_record", payload: { turn_id: turnId, turn_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
    { type: "event_msg", payload: { type: "task_complete" } },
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

    const analysis = createUsageAnalysis(store, { transcriptRoot: directory });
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
    const { sessions } = await (await fetch(base + "/api/sessions")).json();
    assert.deepEqual(sessions.map((session) => session.sessionId), [sessionId]);
    const inWorkspace = await (await fetch(base + "/api/sessions?cwd=" + encodeURIComponent("c:\\WORKSPACE"))).json();
    assert.deepEqual(inWorkspace.sessions.map((session) => session.sessionId), [sessionId]);
    const outsideWorkspace = await (await fetch(base + "/api/sessions?cwd=" + encodeURIComponent("C:/work"))).json();
    assert.deepEqual(outsideWorkspace.sessions, []);
    const session = await (await fetch(base + "/api/session?id=" + sessionId)).json();
    assert.deepEqual(session.quotaWindows, { primary: "unknown", secondary: "unknown" });
    assert.equal(session.usageSummary.totalTokens, 110);
    assert.equal(session.turns[0].turnId, turnId);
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

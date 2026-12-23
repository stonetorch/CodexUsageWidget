import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { drainHookEvents } from "../src/hook-queue-consumer.mjs";
import { usageView } from "../src/quota-estimator.mjs";
import { StateStore } from "../src/state-store.mjs";
import { recoverRecentTranscripts } from "../src/transcript-recovery.mjs";

test("backfills only completed turns from recently changed transcripts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-recovery-test-"));
  try {
    const sessions = path.join(directory, "sessions", "2026", "09", "09");
    fs.mkdirSync(sessions, { recursive: true });
    const file = path.join(sessions, "rollout.jsonl");
    const entries = [
      { type: "session_meta", payload: { id: "session-1", cwd: directory } },
      { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-6-sol" } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } } },
      { type: "event_msg", payload: { type: "task_complete" } },
      { type: "turn_context", payload: { turn_id: "turn-2", model: "gpt-6-sol" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "当前对话正在运行" }] } },
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 150, output_tokens: 20, total_tokens: 170 } } } },
    ];
    fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    const store = new StateStore(path.join(directory, "state.json"));
    const seenFiles = new Map();
    assert.equal(recoverRecentTranscripts({ root: path.join(directory, "sessions"), store, seenFiles }), 1);
    assert.deepEqual(store.snapshot().sessions["session-1"].turns.map((turn) => turn.turnId), ["turn-1"]);
    assert.equal(store.snapshot().activeTurns["session-1"].turnId, "turn-2");
    assert.equal(store.snapshot().activeTurns["session-1"].usage.total_tokens, 60);
    assert.equal(store.snapshot().activeTurns["session-1"].lastUserMessage, "当前对话正在运行");
    assert.equal(recoverRecentTranscripts({ root: path.join(directory, "sessions"), store, seenFiles }), 0);
    assert.equal(store.snapshot().activeTurns["session-1"].turnId, "turn-2");
    fs.appendFileSync(file, `${JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } })}\n`);
    assert.equal(recoverRecentTranscripts({ root: path.join(directory, "sessions"), store, seenFiles }), 1);
    assert.deepEqual(store.snapshot().sessions["session-1"].turns.map((turn) => turn.turnId), ["turn-1", "turn-2"]);
    assert.equal(store.snapshot().activeTurns["session-1"], undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("recovery upgrades legacy records, backfills every completed turn, and is idempotent", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-upgrade-test-"));
  try {
    const root = path.join(directory, 'sessions'); fs.mkdirSync(root);
    const store = new StateStore(path.join(directory, 'state.json'));
    store.recordTurn({ session_id: 's', turn_id: 'a' }, {
      model: 'gpt-6-sol', turnUsage: { input_tokens: 24000000, total_tokens: 24000000 },
      conversationUsage: { total_tokens: 24000000 }, completedAt: '2026-09-28T12:00:00Z',
      rateLimitDelta: { primary: 6 },
    });
    const entries = [{ type: 'session_meta', payload: { id: 's' } }];
    for (const [i, id] of ['a', 'b', 'unfinished'].entries()) {
      entries.push({ timestamp: `2026-09-28T10:0${i}:00Z`, type: 'turn_context', payload: { turn_id: id, model: 'gpt-6-sol' } });
      entries.push({ timestamp: `2026-09-28T10:0${i}:01Z`, type: 'token_usage_record', payload: {
        turn_id: id, turn_token_usage: { input_tokens: 100, total_tokens: 100 },
        thread_token_usage: { input_tokens: 100 * (i + 1), total_tokens: 100 * (i + 1) } } });
      if (id !== 'unfinished') entries.push({ timestamp: `2026-09-28T10:0${i}:02Z`, type: 'event_msg', payload: { type: 'task_complete' } });
    }
    fs.writeFileSync(path.join(root, 'rollout.jsonl'), entries.map(JSON.stringify).join('\n'));
    assert.equal(recoverRecentTranscripts({ root, store }), 2);
    const s = store.snapshot().sessions.s;
    assert.deepEqual(s.turns.map(t => t.turnId), ['a', 'b']);
    assert.equal(s.turns[0].usage.total_tokens, 100);
    assert.equal(s.turns[0].accountingVersion, 2);
    assert.equal(s.turns[0].completedAt, '2026-09-28T10:00:02.000Z');
    assert.equal(s.conversationUsage.total_tokens, 200);
    assert.equal(recoverRecentTranscripts({ root, store }), 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("known session rollout is checked even when outside the newest 200 generic files", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-known-session-test-"));
  try {
    const root = path.join(directory, "sessions"); fs.mkdirSync(root);
    const store = new StateStore(path.join(directory, "state.json"));
    store.recordTurn({ session_id: "known", turn_id: "previous" }, {
      model: "gpt-6-sol", turnUsage: { total_tokens: 10 },
      conversationUsage: { total_tokens: 10 }, completedAt: "2026-09-28T10:00:00Z",
    });
    const target = path.join(root, "rollout-known.jsonl");
    fs.writeFileSync(target, [
      { type: "session_meta", payload: { id: "known" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "running" } },
      { type: "turn_context", payload: { turn_id: "running", model: "gpt-6-sol" } },
      { type: "token_usage_record", payload: { turn_id: "running", turn_token_usage: { total_tokens: 42 } } },
    ].map(JSON.stringify).join("\n"));
    const earlier = new Date(Date.now() - 60_000);
    fs.utimesSync(target, earlier, earlier);
    for (let index = 0; index < 205; index += 1) {
      fs.writeFileSync(path.join(root, `other-${index}.jsonl`), "{}\n");
    }
    recoverRecentTranscripts({ root, store });
    assert.equal(store.snapshot().activeTurns.known.turnId, "running");
    assert.equal(store.snapshot().activeTurns.known.usage.total_tokens, 42);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("open page session is recovered even when its transcript is older than 48 hours", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-old-page-test-"));
  try {
    const root = path.join(directory, "sessions");
    fs.mkdirSync(root);
    const id = "01a0e8a5-14a0-7813-87fc-f0457e51d052";
    const file = path.join(root, `rollout-${id}.jsonl`);
    fs.writeFileSync(file, [
      { type: "session_meta", payload: { id } },
      { type: "turn_context", payload: { turn_id: "old-turn", model: "gpt-6-sol" } },
      { type: "token_usage_record", payload: { turn_id: "old-turn", turn_token_usage: { total_tokens: 42 } } },
      { type: "event_msg", payload: { type: "task_complete" } },
      { type: "turn_context", payload: { turn_id: "newer-active", model: "gpt-6-sol" } },
      { type: "token_usage_record", payload: { turn_id: "newer-active", turn_token_usage: { total_tokens: 3 } } },
    ].map(JSON.stringify).join("\n"));
    const child = path.join(root, `rollout-${id}_01a0e89f-96cc-7fa2-879e-b374e84c3dc2.jsonl`);
    fs.writeFileSync(child, [
      { type: "session_meta", payload: { id } },
      { type: "turn_context", payload: { turn_id: "child-turn", model: "gpt-6-sol" } },
      { type: "token_usage_record", payload: { turn_id: "child-turn", turn_token_usage: { total_tokens: 12 } } },
      { type: "event_msg", payload: { type: "task_complete" } },
      { type: "turn_context", payload: { turn_id: "older-active", model: "gpt-6-sol" } },
      { type: "token_usage_record", payload: { turn_id: "older-active", turn_token_usage: { total_tokens: 2 } } },
    ].map(JSON.stringify).join("\n"));
    const old = new Date(Date.now() - 72 * 60 * 60 * 1000);
    const older = new Date(Date.now() - 73 * 60 * 60 * 1000);
    fs.utimesSync(file, old, old);
    fs.utimesSync(child, older, older);
    const store = new StateStore(path.join(directory, "state.json"));
    assert.equal(recoverRecentTranscripts({ root, store }), 0);
    assert.equal(recoverRecentTranscripts({ root, store, prioritySessionIds: new Set([id]) }), 2);
    assert.deepEqual(store.snapshot().sessions[id].turns.map((turn) => turn.turnId).sort(), ["child-turn", "old-turn"]);
    assert.equal(store.snapshot().activeTurns[id].turnId, "newer-active");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("failed state write leaves a completed turn eligible for recovery retry", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-recovery-retry-test-"));
  try {
    const root = path.join(directory, "sessions");
    fs.mkdirSync(root);
    const id = "retry-session";
    fs.writeFileSync(path.join(root, `rollout-${id}.jsonl`), [
      { type: "session_meta", payload: { id } },
      { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-6-sol" } },
      { type: "token_usage_record", payload: { turn_id: "turn-1", turn_token_usage: { total_tokens: 42 } } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ].map(JSON.stringify).join("\n"));
    const store = new StateStore(directory);
    const seenFiles = new Map();
    const warnings = [];
    const logger = { warn: (message) => warnings.push(message) };
    assert.equal(recoverRecentTranscripts({ root, store, seenFiles, logger }), 0);
    assert.equal(store.snapshot().sessions[id], undefined);
    assert.equal(store.persistenceStatus().error, "EISDIR");
    assert.equal(warnings.length, 1);
    store.filePath = path.join(directory, "state.json");
    assert.equal(recoverRecentTranscripts({ root, store, seenFiles, logger }), 1);
    assert.equal(new StateStore(store.filePath).snapshot().sessions[id].turns.length, 1);
    assert.equal(store.persistenceStatus().error, null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const fixtureTime = Date.parse("2026-09-28T12:00:00Z");
const time = (seconds) => new Date(fixtureTime + seconds * 1000).toISOString();
const tokens = (total) => ({ input_tokens: total, total_tokens: total });
const fixtureLimits = (percent) => ({
  limit_id: "codex", primary: { used_percent: percent, window_minutes: 300, resets_at: fixtureTime / 1000 + 3600 },
});
const entry = (type, payload, at) => ({ timestamp: time(at), type, payload });
const event = (type, payload, at) => entry("event_msg", { type, ...payload }, at);

function rollout(root, sessionId, metadata, turns, { old = false, after = [] } = {}) {
  const entries = [entry("session_meta", { id: sessionId, ...metadata }, metadata.forked_from_id ? 30 : 0)];
  for (const { id, at, used, threadTotal = used, counts = [], parent = null, rootTurn = id, running, late } of turns) {
    entries.push(event("task_started", {
      turn_id: id, root_turn_id: rootTurn, turn_attribution: { parent_turn_id: parent, root_turn_id: rootTurn },
    }, at));
    entries.push(entry("turn_context", { turn_id: id, root_turn_id: rootTurn, model: "gpt-6-sol" }, at));
    for (const [index, [total, percent]] of counts.entries()) {
      entries.push(event("token_count", {
        info: { total_token_usage: tokens(total) }, rate_limits: fixtureLimits(percent),
      }, at + index + 1));
    }
    const ledger = entry("token_usage_record", {
      turn_id: id, root_turn_id: rootTurn, thread_id: sessionId,
      turn_token_usage: tokens(used), thread_token_usage: tokens(threadTotal),
    }, at + (late ? 4 : 3));
    if (used != null && !late) entries.push(ledger);
    if (!running) entries.push(event("task_complete", { turn_id: id, root_turn_id: rootTurn }, at + 3));
    if (used != null && late) entries.push(ledger);
  }
  entries.push(...after);
  const file = path.join(root, `rollout-${sessionId}.jsonl`);
  fs.writeFileSync(file, entries.map((item, ordinal) => JSON.stringify({ ...item, ordinal })).join("\n") + "\n");
  const modified = new Date(fixtureTime - (old ? 72 * 60 * 60 * 1000 : 0));
  fs.utimesSync(file, modified, modified);
  return file;
}

test("an old fork inherits only completed parent turns before the exclusive ordinal", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-fork-test-"));
  try {
    const root = path.join(directory, "sessions");
    const archiveRoot = path.join(directory, "archived_sessions");
    fs.mkdirSync(root);
    fs.mkdirSync(archiveRoot);
    rollout(archiveRoot, "parent", {}, [
      { id: "included", at: 1, used: 100, counts: [[1000, 10], [1100, 12]] },
      { id: "cut", at: 10, used: 200 },
      { id: "after", at: 20, used: 300 },
      ...Array.from({ length: 200 }, (_, index) => ({ id: `more-${index}`, at: 100 + index * 5, used: 1 })),
    ], { old: true });
    const metadata = { forked_from_id: "parent", forked_from_ordinal_exclusive: 10,
      history_base: { thread_id: "parent", end_ordinal_exclusive: 10 } };
    rollout(root, "fork", { ...metadata, attached_thread: true }, [
      { id: "included", at: 1, used: 100 },
      { id: "native", at: 35, used: 40, threadTotal: 10040, counts: [[10000, 12]] },
    ], { old: true });
    rollout(root, "other-fork", metadata, [
      { id: "unknown-increment", at: 40, counts: [[123456, 14]] },
    ], { old: true });
    rollout(root, "fork-of-fork", {
      forked_from_id: "fork", forked_from_ordinal_exclusive: 0,
      history_base: { thread_id: "parent", end_ordinal_exclusive: 6, end_byte_offset: 123 },
    }, [], { old: true });
    const file = path.join(directory, "state.json");
    const store = new StateStore(file);
    const seenFiles = new Map();
    const options = { root, store, seenFiles, now: fixtureTime,
      prioritySessionIds: new Set(["fork-of-fork", "other-fork"]), targetedOnly: true };
    assert.equal(recoverRecentTranscripts(options), 202);
    assert.equal(recoverRecentTranscripts(options), 0);
    assert.equal(recoverRecentTranscripts({ ...options, store: new StateStore(file), seenFiles: new Map() }), 0);
    const restored = usageView(new StateStore(file).snapshot(), { now: fixtureTime + 60_000 });
    assert.deepEqual(restored.sessions.fork.turns.map(({ turnId, originSessionId, inherited }) =>
      [turnId, originSessionId, inherited]), [["included", "parent", true], ["native", "fork", false]]);
    assert.deepEqual(restored.sessions["other-fork"].turns.map(({ turnId, usage }) => [turnId, usage?.total_tokens]),
      [["included", 100], ["unknown-increment", undefined]]);
    assert.equal(restored.sessions["other-fork"].usageSummary.totalTokens, 100);
    assert.deepEqual(restored.sessions["fork-of-fork"].turns, []);
    assert.equal(restored.sessions["fork-of-fork"].lineage.parentSessionId, "fork");
    assert.equal(restored.sessions["fork-of-fork"].lineage.historyBase.sessionId, "parent");
    assert.equal(restored.sessions.fork.lineage.attached, true);
    assert.equal(restored.sessions.parent.historyTruncated, true);
    assert.equal(restored.sessions.fork.usageSummary.totalTokens, 140);
    assert.equal(restored.sessions.fork.historyStatus, "resolved");
    assert.equal(restored.calibration.models["gpt-6-sol"].primary.intervals, 1);
    assert.equal(restored.calibration.models["gpt-6-sol"].primary.source, "calibrated");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers direct, nested and ambiguous subagent turns without adding their counters to the parent", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-agent-test-"));
  try {
    const root = path.join(directory, "sessions");
    fs.mkdirSync(root);
    const subagent = (parent) => ({ parent_thread_id: parent, source: { subagent: { other: "synthetic" } } });
    rollout(root, "parent", {}, [
      { id: "prep", at: -10, used: 100, counts: [[100, 9]] },
      { id: "parent-turn", at: 1, counts: [[150, 10], [200, 13]] },
    ], { old: true });
    rollout(root, "child-one", { source: { subagent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } } } },
      [{ id: "child-turn", at: 2, used: 30, parent: "parent-turn", rootTurn: "parent-turn" }], { old: true });
    const second = rollout(root, "child-two", subagent("parent"), [
      { id: "context-copy", at: -20, used: 99 },
      { id: "pending", at: 2, used: 20, rootTurn: "parent-turn", running: true },
    ], { old: true });
    const contents = fs.readFileSync(second, "utf8").trimEnd().split("\n").map(JSON.parse);
    contents[0].payload.subagent_history_start_ordinal = contents.find((item) => item.payload?.turn_id === "pending").ordinal;
    fs.writeFileSync(second, contents.map((item) => JSON.stringify(item)).join("\n") + "\n");
    rollout(root, "nested", subagent("child-one"),
      [{ id: "nested-turn", at: 3, used: 10, parent: "child-turn", rootTurn: "parent-turn" }], { old: true });
    rollout(root, "unknown", subagent("parent"),
      [{ id: "orphan-turn", at: 2, used: 5 }], { old: true });
    const store = new StateStore(path.join(directory, "state.json"));
    const options = { root, store, seenFiles: new Map(), now: fixtureTime, prioritySessionIds: new Set(["parent"]), targetedOnly: true };
    assert.equal(recoverRecentTranscripts(options), 5);
    assert.equal(recoverRecentTranscripts(options), 0);
    const view = usageView(store.snapshot(), { now: fixtureTime + 60_000 });
    const parent = view.sessions.parent.turns.at(-1);
    const [first, pending] = parent.subagents.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    assert.equal(parent.usage.total_tokens, 100);
    assert.equal(view.sessions.parent.usageSummary.totalTokens, 200);
    assert.equal(parent.quotaEstimate.primary.reason, "ambiguous-subagent-usage");
    assert.equal(first.status, "completed");
    assert.equal(first.source, "thread_spawn");
    assert.equal(first.parentUsageCoverage, "unknown");
    assert.equal(first.subagents[0].usage.total_tokens, 10);
    assert.equal(pending.attribution, "root-turn-id");
    assert.equal(pending.status, "running");
    assert.equal(view.sessions["child-two"].turns.length, 0);
    assert.equal(view.sessions.parent.unattributedSubagents[0].attribution, "unknown");
    assert.equal(view.calibration.models["gpt-6-sol"].primary.intervals, 0);

    fs.appendFileSync(second, JSON.stringify({
      ...event("task_complete", { turn_id: "pending" }, 6), ordinal: contents.length,
    }) + "\n");
    assert.equal(recoverRecentTranscripts(options), 1);
    assert.equal(store.snapshot().activeTurns["child-two"], undefined);
    assert.equal(usageView(store.snapshot()).sessions.parent.turns.at(-1).subagents
      .find((child) => child.sessionId === "child-two").status, "completed");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("queue replay retains late ledgers and lineage and can safely repeat after a rescan", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-queue-lineage-test-"));
  try {
    const root = path.join(directory, "sessions");
    const queue = path.join(directory, "queue");
    fs.mkdirSync(root);
    fs.mkdirSync(queue);
    const transcript = rollout(root, "child", {
      parent_thread_id: "parent", source: { subagent: { other: "synthetic" } },
    }, [
      { id: "child-turn", at: 2, used: 22, late: true, parent: "parent-turn", rootTurn: "parent-turn" },
      { id: "next", at: 6, running: true },
    ]);
    const lines = fs.readFileSync(transcript, "utf8").trimEnd().split("\n").map(JSON.parse);
    const [ledger] = lines.splice(lines.findIndex((item) => item.type === "token_usage_record"), 1);
    lines.push(ledger);
    fs.writeFileSync(transcript, lines.map((item, ordinal) => JSON.stringify({ ...item, ordinal })).join("\n") + "\n");
    const eventFile = path.join(queue, "event.json");
    const stop = { session_id: "child", turn_id: "child-turn", transcript_path: transcript };
    fs.writeFileSync(eventFile, JSON.stringify(stop));
    fs.writeFileSync(path.join(queue, "duplicate.json"), JSON.stringify(stop));
    const store = new StateStore(path.join(directory, "state.json"));
    assert.equal(drainHookEvents(store, queue), 1);
    assert.deepEqual(fs.readdirSync(queue), []);
    assert.equal(recoverRecentTranscripts({ store, root, now: fixtureTime }), 0);
    fs.writeFileSync(eventFile, JSON.stringify(stop));
    assert.equal(drainHookEvents(store, queue), 0);
    assert.deepEqual(fs.readdirSync(queue), []);
    const restored = new StateStore(store.filePath).snapshot().sessions.child;
    assert.equal(restored.lineage.parentSessionId, "parent");
    assert.equal(restored.turns[0].parentTurnId, "parent-turn");
    assert.equal(restored.turns[0].usage.total_tokens, 22);
    assert.equal(restored.turns[0].completedAt, time(5));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startHookServer } from "../src/hook-server.mjs";
import { StateStore } from "../src/state-store.mjs";
import { createUsageAnalysis } from "../src/usage-analysis.mjs";
import { usageView } from "../src/quota-estimator.mjs";

test("Stop hook acknowledges only after a turn has been saved", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-hook-server-test-"));
  const transcript = path.join(directory, "turn.jsonl");
  const store = new StateStore(path.join(directory, "state.json"));
  const entries = [
    { type: "session_meta", payload: { id: "session-1" } },
    { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-6-sol" } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ];
  fs.writeFileSync(transcript, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const server = startHookServer({ port: 0, store });
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "Stop", session_id: "session-1", turn_id: "turn-1", transcript_path: transcript }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).saved, true);
    assert.equal(store.snapshot().sessions["session-1"].turns.length, 1);
    const health = await (await fetch(`http://127.0.0.1:${server.address().port}/health`)).json();
    assert.equal(health.persistence.error, null);
    assert.equal(health.persistence.lastPersistedAt, store.snapshot().updatedAt);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("quota selection persists and immediately switches ordinary views without changing comparison labels", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cuo-algorithm-"));
  const file = path.join(directory, "state.json");
  const store = new StateStore(file);
  const now = Date.now();
  const at = (seconds) => new Date(now - seconds * 1000).toISOString();
  const limits = (usedPercent) => ({ limitId: "codex",
    primary: { windowDurationMins: 300, usedPercent, resetsAt: Math.floor(now / 1000) + 3600 } });
  const usage = { input_tokens: 100000, total_tokens: 100000 };
  const metrics = { accountingVersion: 2, usageSource: "turn-ledger", turnUsage: usage, conversationUsage: usage };
  store.recordTurn({ sessionId: "training", turnId: "a" }, {
    ...metrics, model: "gpt-6-sol", startedAt: at(60), completedAt: at(50),
    quotaObservations: [{ startedAt: at(60), completedAt: at(50), before: limits(10), after: limits(15), usage }],
  });
  const model = "gpt-6-luna";
  store.recordTurn({ sessionId: "cold", turnId: "b" }, {
    ...metrics, model, startedAt: at(40), completedAt: at(30),
  });
  store.setActiveTurn("cold", { turnId: "c", model, accountingVersion: 2, startedAt: at(10), usage });
  const analysis = createUsageAnalysis(store, { transcriptRoot: directory });
  const server = startHookServer({ port: 0, store, dashboard: { analysis, onView() {} } });
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path) => {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      return response.json();
    };
    const post = (settings, headers = {}) => fetch(base + "/api/settings", {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(settings),
    });
    assert.equal((await post({ quotaAlgorithm: "other" })).status, 400);
    assert.equal((await post({ quotaAlgorithm: "experimental", sidebar: true })).status, 400);
    assert.equal((await post({ quotaAlgorithm: "experimental" }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await post({ quotaAlgorithm: "experimental" }, { origin: "https://example.org" })).status, 403);
    for (const quotaAlgorithm of ["standard", "experimental", "standard"]) {
      if (store.quotaAlgorithm !== quotaAlgorithm) {
        const saved = await post({ quotaAlgorithm });
        assert.equal(saved.status, 200);
        assert.deepEqual(await saved.json(), { quotaAlgorithm });
      }
      assert.deepEqual(await get("/api/settings"), { quotaAlgorithm });
      const reopened = new StateStore(file);
      assert.equal(reopened.quotaAlgorithm, quotaAlgorithm);
      const ordinary = await get("/api/session?id=cold");
      const compared = await get("/api/session?id=cold&compareQuota=1");
      const calibration = await get("/api/quota/calibration");
      assert.equal(calibration.quotaAlgorithm, quotaAlgorithm);
      assert.deepEqual(calibration.standard, analysis.snapshot(false).calibration);
      assert.deepEqual(calibration.experimental, analysis.snapshot(true).calibration);
      assert.deepEqual(analysis.snapshot().calibration, calibration[quotaAlgorithm]);
      assert.equal(ordinary.quotaComparison, undefined);
      assert.equal(compared.quotaComparison.standard.latest.primary.percent, null);
      assert.ok(compared.quotaComparison.experimental.latest.primary.percent > 0);
      assert.deepEqual(ordinary.activeTurn.quotaEstimate, compared.quotaComparison[quotaAlgorithm].latest);
      assert.deepEqual(ordinary.conversationQuotaEstimate, compared.quotaComparison[quotaAlgorithm].cumulative);
      const persisted = usageView(reopened.snapshot()).sessions.cold.quotaEstimate;
      assert.equal(ordinary.quotaEstimate.primary.source, persisted.primary.source);
      assert.equal(persisted.primary.percent?.toFixed(6), quotaAlgorithm === "experimental" ? "0.500000" : undefined);
      assert.deepEqual(ordinary.turns[0].quotaEstimate, analysis.snapshot().sessions.cold.turns[0].quotaEstimate);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

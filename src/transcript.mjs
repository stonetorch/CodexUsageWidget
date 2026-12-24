import fs from "node:fs";
import readline from "node:readline";

const TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

function subtractUsage(after = {}, before = {}) {
  return Object.fromEntries(
    TOKEN_FIELDS.map((field) => [field, Math.max(0, Number(after[field] || 0) - Number(before[field] || 0))]),
  );
}

function normalizeLimits(limits) {
  if (!limits) return null;
  return {
    limitId: limits.limit_id ?? limits.limitId ?? null,
    primary: normalizeWindow(limits.primary),
    secondary: normalizeWindow(limits.secondary),
  };
}

function normalizeWindow(window) {
  if (!window) return null;
  const usedPercent = window.used_percent ?? window.usedPercent;
  if (usedPercent == null || !Number.isFinite(Number(usedPercent))) return null;
  return {
    usedPercent: Number(usedPercent),
    windowDurationMins: Number(window.window_minutes ?? window.windowDurationMins ?? 0),
    resetsAt: Number(window.resets_at ?? window.resetsAt ?? 0),
  };
}

function extractAssistantText(item) {
  if (item?.type !== "response_item") return null;
  const payload = item.payload;
  if (payload?.type === "message" && payload.role === "assistant") {
    return (Array.isArray(payload.content) ? payload.content : [])
      .filter((part) => part?.type === "output_text" || part?.type === "text")
      .map((part) => part.text || "")
      .join("\n")
      .trim() || null;
  }
  return null;
}

function extractUserText(item, { preview = false } = {}) {
  if (item?.type !== "response_item" || item.payload?.type !== "message" || item.payload.role !== "user") return null;
  return (Array.isArray(item.payload.content) ? item.payload.content : []).filter((part) => part?.type === "input_text" || part?.type === "text")
    .map((part) => preview ? userPreviewText(part.text) : part.text || "")
    .filter(Boolean)
    .join("\n").trim() || null;
}

function isInjectedUserContext(text) {
  const value = text.trim();
  return /^<(environment_context|subagent_notification)>[\s\S]*<\/\1>$/u.test(value)
    || /^# AGENTS\.md(?: [^\r\n]*)?\s+<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>$/u.test(value);
}

const ORCA_WORKER_PREAMBLE = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";

function userPreviewText(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (isInjectedUserContext(text)) return null;
  if (text.startsWith(ORCA_WORKER_PREAMBLE)) {
    const task = /^=== TASK ===[ \t]*(?:\r?\n|$)/mu.exec(text);
    if (task) return text.slice(task.index + task[0].length).trim() || null;
  }
  return text || null;
}

function entryTimestamp(entry) {
  const value = entry?.timestamp ?? entry?.payload?.timestamp;
  return Number.isFinite(Date.parse(value || "")) ? new Date(value).toISOString() : null;
}

function transcriptEntries(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.type === "string") entries.push(entry);
    } catch {
      // A concurrently written final line can be incomplete. Ignore it and retry on the next hook.
    }
  }

  return entries;
}

function ordinal(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function transcriptMetadata(entry) {
  if (entry?.type !== "session_meta" || !entry.payload?.id) return null;
  const meta = entry.payload;
  const spawn = meta.source?.subagent?.thread_spawn;
  const subagentParent = spawn?.parent_thread_id || meta.parent_thread_id;
  const forkParent = meta.forked_from_id || (!subagentParent && meta.history_base?.thread_id);
  let lineage = null;
  if (forkParent) {
    lineage = {
      kind: "fork", parentSessionId: forkParent,
      endOrdinalExclusive: ordinal(meta.forked_from_ordinal_exclusive)
        ?? (meta.history_base?.thread_id === forkParent ? ordinal(meta.history_base.end_ordinal_exclusive) : null),
      historyBase: meta.history_base?.thread_id ? {
        sessionId: meta.history_base.thread_id,
        endOrdinalExclusive: ordinal(meta.history_base.end_ordinal_exclusive),
        endByteOffset: ordinal(meta.history_base.end_byte_offset),
      } : null,
      attached: meta.attached_thread === true,
      threadSource: typeof meta.thread_source === "string" ? meta.thread_source : null,
      source: meta.forked_from_id ? "forked_from_id" : "history_base",
      createdAt: entryTimestamp(entry),
    };
  } else if (subagentParent) {
    lineage = {
      kind: "subagent", parentSessionId: subagentParent,
      source: spawn?.parent_thread_id ? "thread_spawn" : "parent_thread_id",
      historyStartOrdinal: ordinal(meta.subagent_history_start_ordinal),
    };
  }
  return { sessionId: meta.id, cwd: meta.cwd || null, lineage };
}

function turnContextId(entry) {
  return entry.payload?.turn_id ?? entry.payload?.turnId;
}

function taskEvent(entry, type) {
  return entry.type === "event_msg" && entry.payload?.type === type;
}

export function previewText(value, limit) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/gu, " ").trim();
  let count = 0;
  let end = 0;
  for (const character of text) {
    if (++count > limit) return text.slice(0, end).trimEnd() + "…";
    if (count < limit) end += character.length;
  }
  return text || null;
}

export async function readTranscriptPreview(filePath, sessionId) {
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let verified = false;
  let first = null;
  let last = null;
  let firstQuestion = null;
  let latestAnswer = null;
  let turn = null;
  function finishTurn() {
    if (!turn) return;
    first ??= turn;
    last = turn;
    turn = null;
  }
  try {
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry.type !== "string") continue;
      if (!verified) {
        if (transcriptMetadata(entry)?.sessionId !== sessionId) return null;
        verified = true;
        continue;
      }
      const payload = entry.payload;
      const id = turnContextId(entry);
      if (id && (taskEvent(entry, "task_started") || entry.type === "turn_context") && turn?.turnId !== id) {
        finishTurn();
        turn = { turnId: id, question: null, answer: null, running: true };
      }
      if (!turn) continue;
      const question = previewText(extractUserText(entry, { preview: true })
        ?? (taskEvent(entry, "user_message") ? userPreviewText(payload.message) : null), 160);
      if (question) {
        firstQuestion ??= question;
        turn.question = question;
      }
      const completion = (taskEvent(entry, "task_complete") || taskEvent(entry, "turn_aborted")) && (!id || id === turn.turnId);
      const answer = previewText(
        (completion ? payload.last_agent_message : null)
        ?? (taskEvent(entry, "agent_message") && payload.phase !== "commentary" ? payload.message : null)
        ?? (payload?.phase !== "commentary" ? extractAssistantText(entry) : null), 220);
      if (answer) {
        latestAnswer = answer;
        turn.answer = answer;
      }
      if (completion) {
        turn.running = false;
        finishTurn();
      }
    }
    finishTurn();
    return verified ? { firstQuestion, latestAnswer, first, last: first?.turnId === last?.turnId ? null : last } : null;
  } finally {
    lines.close();
    input.destroy();
  }
}

function indexTurns(entries, metadata) {
  const turns = new Map();
  let latestTurnId = null;
  let baseline = null;
  for (const [index, entry] of entries.entries()) {
    const payload = entry.payload;
    const id = turnContextId(entry);
    if (taskEvent(entry, "task_started") && id) {
      turns.set(id, { started: entry });
    } else if (entry.type === "turn_context") {
      const turn = turns.get(id) || {};
      if (turn.contextIndex == null) {
        turn.contextIndex = index;
        turn.baseline = baseline;
      }
      turns.set(id, turn);
      latestTurnId = id;
    } else if (entry.type === "token_usage_record" && id) {
      const turn = turns.get(id) || {};
      if (metadata?.sessionId && payload.thread_id && payload.thread_id !== metadata.sessionId) {
        turn.foreignLedger = true;
      } else {
        turn.ledger = { ...turn.ledger, ...payload };
      }
      turns.set(id, turn);
    } else if (taskEvent(entry, "token_count") && payload.info?.total_token_usage) {
      baseline = payload.info.total_token_usage;
    }
  }
  return { turns, latestTurnId };
}

export function parseTranscriptText(text, requestedTurnId = null) {
  const entries = transcriptEntries(text);
  const metadata = transcriptMetadata(entries.find((entry) => entry.type === "session_meta"));
  const index = indexTurns(entries, metadata);
  const turnId = requestedTurnId ?? index.latestTurnId;
  return parseTranscriptEntries(entries, turnId, metadata, index.turns.get(turnId));
}

function parseTranscriptEntries(entries, turnId, metadata, indexed, allowUnmeasured = false) {
  if (indexed?.contextIndex == null) return null;
  const { contextIndex, started, baseline: baselineUsage, ledger } = indexed;
  const context = entries[contextIndex];
  const { lineage } = metadata || {};
  if (lineage?.historyStartOrdinal != null && ordinal(context.ordinal) !== null
    && context.ordinal < lineage.historyStartOrdinal) return null;
  const attribution = started?.payload?.turn_attribution;
  const startedAt = entryTimestamp(started) || entryTimestamp(context);
  const rootTurnId = attribution?.root_turn_id || started?.payload?.root_turn_id
    || context.payload?.root_turn_id || ledger?.root_turn_id || null;
  const model = context.payload?.model ?? ledger?.model ?? null;
  const explicitTurnUsage = ledger?.turn_token_usage || null;
  const threadUsage = ledger?.thread_token_usage || null;

  let finalUsage = null;
  let previousUsage = baselineUsage;
  let counterReset = false;
  let finalLimits = null;
  let previousSnapshot = null;
  const quotaObservations = [];
  let lastAssistantMessage = null;
  let lastUserMessage = null;
  let completedAt = startedAt;
  let completionOrdinal = null;
  for (let index = contextIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if ((entry.type === "turn_context" || taskEvent(entry, "task_started")) && turnContextId(entry) !== turnId) break;
    completedAt = entryTimestamp(entry) || completedAt;
    const payload = entry.payload;
    if (taskEvent(entry, "token_count") && payload.info) {
      const nextUsage = payload.info.total_token_usage;
      if (!nextUsage) continue;
      if (previousUsage && TOKEN_FIELDS.some((field) => Number(nextUsage[field] || 0) < Number(previousUsage[field] || 0))) {
        counterReset = true;
        previousSnapshot = null;
      }
      finalUsage = nextUsage;
      previousUsage = nextUsage;
      const limits = normalizeLimits(payload.rate_limits);
      // Only compare snapshots inside this turn. A previous turn's account snapshot
      // includes unrelated spending during the idle gap. Keep quota buckets separate.
      if (limits?.limitId === "codex" && finalUsage) {
        finalLimits = limits;
        const snapshot = { at: entryTimestamp(entries[index]), usage: finalUsage, limits };
        if (previousSnapshot && snapshot.at && previousSnapshot.at
          && Date.parse(snapshot.at) > Date.parse(previousSnapshot.at)
          && TOKEN_FIELDS.every((field) => Number(finalUsage[field] || 0) >= Number(previousSnapshot.usage[field] || 0))) {
          quotaObservations.push({
            startedAt: previousSnapshot.at,
            completedAt: snapshot.at,
            usage: subtractUsage(finalUsage, previousSnapshot.usage),
            before: previousSnapshot.limits,
            after: limits,
          });
        }
        previousSnapshot = snapshot;
      }
    }
    lastAssistantMessage = extractAssistantText(entries[index]) || lastAssistantMessage;
    lastUserMessage = extractUserText(entries[index]) || lastUserMessage;
    if ((taskEvent(entry, "task_complete") || taskEvent(entry, "turn_aborted")) && (!payload.turn_id || payload.turn_id === turnId)) {
      completionOrdinal = ordinal(entry.ordinal);
      break;
    }
  }
  if (!allowUnmeasured && !finalUsage && !explicitTurnUsage) return null;
  // Missing baseline is not zero: compacted/forked transcripts can start with a
  // large inherited cumulative counter. Prefer the explicit per-turn ledger.
  const monotonic = !counterReset && baselineUsage && finalUsage && TOKEN_FIELDS.every((field) =>
    Number(finalUsage[field] || 0) >= Number(baselineUsage[field] || 0));
  const originalStartSeconds = started?.payload?.started_at;
  const precedesFork = lineage?.kind === "fork" && lineage.createdAt && (
    (startedAt && startedAt < lineage.createdAt)
    || (Number.isSafeInteger(originalStartSeconds) && (originalStartSeconds + 1) * 1000 <= Date.parse(lineage.createdAt))
  );
  const inheritedCopy = Boolean(precedesFork || (lineage && indexed.foreignLedger && !ledger));
  const turnUsage = inheritedCopy ? null : explicitTurnUsage || (monotonic ? subtractUsage(finalUsage, baselineUsage) : null);
  const conversationUsage = threadUsage || finalUsage;

  return {
    turnId,
    model,
    startedAt,
    completedAt,
    accountingVersion: 2,
    usageSource: inheritedCopy ? "inherited-copy" : explicitTurnUsage ? "turn-ledger" : turnUsage ? "cumulative-difference" : "unknown",
    lineage: lineage || null,
    completionOrdinal,
    rootTurnId,
    parentTurnId: attribution?.parent_turn_id || null,
    turnUsage,
    conversationUsage: conversationUsage
      ? Object.fromEntries(TOKEN_FIELDS.map((field) => [field, Number(conversationUsage[field] || 0)])) : null,
    // Retained for consumers of the old field; calibration uses interval evidence.
    rateLimitDelta: { primary: null, secondary: null },
    quotaObservations,
    ...(previousSnapshot?.at && !quotaObservations.length && !counterReset
      ? { quotaSnapshot: { at: previousSnapshot.at, limits: previousSnapshot.limits } } : {}),
    rateLimits: finalLimits,
    lastAssistantMessage,
    lastUserMessage,
  };
}

export function parseTranscriptFile(filePath, turnId = null) {
  return parseTranscriptText(fs.readFileSync(filePath, "utf8"), turnId);
}

export function readTranscriptMetadata(filePath) {
  // Rollouts start with one session_meta line, which may include long instructions.
  const fd = fs.openSync(filePath, "r");
  try {
    const chunks = [];
    const buffer = Buffer.alloc(16 * 1024);
    for (let offset = 0; offset < 2 * 1024 * 1024; offset += buffer.length) {
      const bytes = fs.readSync(fd, buffer);
      const newline = buffer.subarray(0, bytes).indexOf(10);
      chunks.push(Buffer.from(buffer.subarray(0, newline < 0 ? bytes : newline)));
      if (newline >= 0 || bytes < buffer.length) return transcriptMetadata(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function parseLatestCompletedTranscriptFile(filePath) {
  return parseCompletedTranscriptFile(filePath).at(-1) || null;
}

export function parseTranscriptRollout(filePath, limit = Infinity, requestedTurnIds = null, endOrdinalExclusive = null) {
  const allEntries = transcriptEntries(fs.readFileSync(filePath, "utf8"));
  const entries = endOrdinalExclusive === null ? allEntries : allEntries.filter((entry) =>
    entry.type === "session_meta" || (ordinal(entry.ordinal) !== null && entry.ordinal < endOrdinalExclusive));
  const metadata = transcriptMetadata(entries.find((entry) => entry.type === "session_meta"));
  if (!metadata) return { metadata: null, active: null, completed: [] };

  let activeTurnId = null;
  let started = null;
  const completedTurnIds = new Set();
  for (const entry of entries) {
    if (taskEvent(entry, "task_started")) {
      activeTurnId = turnContextId(entry);
      started = entry;
    } else if (entry.type === "turn_context") {
      const turnId = turnContextId(entry);
      if (turnId !== activeTurnId && completedTurnIds.has(turnId)) continue;
      if (turnId !== activeTurnId) started = entry;
      activeTurnId = turnId;
    } else if (taskEvent(entry, "task_complete") || taskEvent(entry, "turn_aborted")) {
      const turnId = turnContextId(entry) || activeTurnId;
      if (turnId && (activeTurnId === turnId || completedTurnIds.has(turnId))) completedTurnIds.add(turnId);
      if (activeTurnId === turnId) activeTurnId = null;
    }
  }

  const { turns } = indexTurns(entries, metadata);
  const record = (turnId, metrics) => ({ ...metadata, turnId, metrics });
  const turnIds = requestedTurnIds ? [...completedTurnIds].filter((id) => requestedTurnIds.has(id))
    : limit > 0 ? [...completedTurnIds].slice(-limit) : [];
  const completed = turnIds
    .map((turnId) => record(turnId, parseTranscriptEntries(entries, turnId, metadata, turns.get(turnId), true)))
    .filter(({ metrics }) => metrics && metrics.usageSource !== "inherited-copy");
  const startedOrdinal = ordinal(started?.ordinal);
  const active = activeTurnId && (metadata.lineage?.historyStartOrdinal == null
    || startedOrdinal === null || startedOrdinal >= metadata.lineage.historyStartOrdinal)
    ? record(activeTurnId, parseTranscriptEntries(entries, activeTurnId, metadata, turns.get(activeTurnId), true) || {
      model: null, startedAt: entryTimestamp(started), accountingVersion: 2, turnUsage: null,
      usageSource: "unknown", lineage: metadata.lineage,
      parentTurnId: started?.payload?.turn_attribution?.parent_turn_id || null,
      rootTurnId: started?.payload?.root_turn_id || null,
    }) : null;
  const reachedBoundary = endOrdinalExclusive !== null && (endOrdinalExclusive === 0 || allEntries.some((entry) =>
    ordinal(entry.ordinal) !== null && entry.ordinal + 1 >= endOrdinalExclusive));
  return {
    metadata, active: active?.metrics.usageSource === "inherited-copy" ? null : active, completed, reachedBoundary,
    historyTruncated: limit > 0 && !requestedTurnIds && completedTurnIds.size > limit,
  };
}

export function parseActiveTranscriptFile(filePath) {
  return parseTranscriptRollout(filePath, 1).active;
}

export function parseCompletedTranscriptFile(filePath, limit = Infinity, requestedTurnIds = null) {
  return parseTranscriptRollout(filePath, limit, requestedTurnIds).completed;
}

export function normalizeRateLimitsResult(result) {
  const limits = result?.rateLimitsByLimitId?.codex || result?.rateLimits || result;
  if (!limits) return null;
  return {
    limitId: limits.limitId ?? null,
    primary: normalizeWindow(limits.primary),
    secondary: normalizeWindow(limits.secondary),
    credits: limits.credits ?? null,
    planType: limits.planType ?? null,
  };
}

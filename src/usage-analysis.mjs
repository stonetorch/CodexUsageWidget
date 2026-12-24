import path from "node:path";
import { resolveSession } from "./session-resolver.mjs";
import { conversationQuota } from "./conversation-usage.mjs";
import { usageView } from "./quota-estimator.mjs";
import { normalizeRateLimitsResult } from "./transcript.mjs";
import { recoverRecentTranscripts } from "./transcript-recovery.mjs";
import { createSessionPreviews } from "./session-preview.mjs";
import { readReviewSessionIds } from "./review-sessions.mjs";

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function withinWorkspace(cwd, workspace) {
  if (!cwd) return false;
  const paths = /^(?:[a-z]:[\\/]|\\\\)/i.test(workspace) ? path.win32 : path.posix;
  if (!paths.isAbsolute(workspace) || !paths.isAbsolute(cwd)) return false;
  const relative = paths.relative(workspace, cwd);
  return !paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + paths.sep);
}

export function normalizeAccountLimits(result) {
  const raw = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits ?? result;
  const limits = normalizeRateLimitsResult(raw);
  if (!limits || limits.limitId && limits.limitId !== "codex") return null;
  return { ...limits, emptyWindowSlot: raw.primary == null || raw.secondary == null };
}

function displayLimits(limits) {
  if (!limits) return null;
  const windows = [limits.primary, limits.secondary];
  const primary = windows.find((window) => window?.windowDurationMins === 300) ?? null;
  const secondary = windows.find((window) => window?.windowDurationMins === 10080) ?? null;
  const { emptyWindowSlot, ...data } = limits;
  return {
    ...data,
    primary,
    secondary,
    quotaWindows: {
      primary: primary ? "available" : secondary && emptyWindowSlot ? "unlimited" : "unknown",
      secondary: secondary ? "available" : "unknown",
    },
  };
}

const UNKNOWN_WINDOWS = Object.freeze({ primary: "unknown", secondary: "unknown" });

function turnView(turn) {
  if (!turn) return null;
  const { turnId, model, startedAt, completedAt, usageSource, usageSummary, quotaEstimate } = turn;
  const { originSessionId, inherited, parentTurnId, rootTurnId, subagents } = turn;
  return { turnId, model, startedAt, completedAt, usageSource, usageSummary, quotaEstimate,
    originSessionId, inherited, parentTurnId, rootTurnId, subagents };
}

function sessionRecord(state, sessionId) {
  const session = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId] : null;
  const activeTurn = Object.hasOwn(state.activeTurns, sessionId) ? state.activeTurns[sessionId] : null;
  if (!session && !activeTurn) return null;
  return { ...session, sessionId, activeTurn, cwd: activeTurn?.cwd ?? session?.cwd ?? null };
}

function sessionIds(state) {
  return [...new Set([...Object.keys(state.sessions), ...Object.keys(state.activeTurns)])];
}

function projectQuota(state, sessions) {
  const records = sessions.map(({ sessionId }) => sessionRecord(state, sessionId));
  const turns = records.flatMap(({ turns = [], activeTurn }) => [
    ...turns.filter((turn) => !turn.inherited),
    ...(activeTurn && !turns.some((turn) => turn.turnId === activeTurn.turnId && !turn.inherited) ? [activeTurn] : []),
  ]);
  const partialHistory = records.some((record) => record.historyTruncated
    || (record.lineage?.kind !== "fork" && record.quotaEstimate?.primary?.partialHistory));
  const quotaEstimate = Object.fromEntries(["primary", "secondary"].map((window) => {
    let total = 0;
    let estimated = 0;
    let lowerBound = false;
    for (const turn of turns) {
      const estimate = turn.quotaEstimate?.[window];
      if (!Number.isFinite(estimate?.percent)) continue;
      total += estimate.percent;
      estimated++;
      lowerBound ||= estimate.source === "observed-lower-bound" || estimate.source === "estimated-lower-bound";
    }
    const incomplete = partialHistory || estimated < turns.length;
    return [window, {
      percent: estimated ? total : sessions.length ? null : 0,
      partialHistory: incomplete,
      source: incomplete || lowerBound ? "estimated-lower-bound" : "calibrated",
    }];
  }));
  return { windows: state.quotaWindows, quotaEstimate };
}

export function createUsageAnalysis(store, { transcriptRoot } = {}) {
  const previews = createSessionPreviews(transcriptRoot);
  const views = new Map();
  store.addEventListener("changed", () => views.clear());
  let sampledAt;
  function snapshot(experimental = store.quotaAlgorithm === "experimental") {
    // Both algorithms compare observations at the same cutoff and decay time.
    if (!views.size || Date.now() >= sampledAt + 5000) {
      views.clear();
      sampledAt = Date.now();
    }
    if (!views.has(experimental)) {
      const computed = usageView(store.snapshot(), { experimental, now: sampledAt });
      const limits = displayLimits(computed.limits);
      const view = { ...computed, limits, quotaWindows: limits?.quotaWindows ?? UNKNOWN_WINDOWS };
      views.set(experimental, view);
    }
    return views.get(experimental);
  }
  const retryAfter = new Map();
  const recoveryFiles = new Map();
  function findSession(sessionId, recover) {
    let state = snapshot();
    const now = Date.now();
    const current = sessionRecord(state, sessionId);
    const missingLineage = current?.lineage?.kind === "fork" && current.historyStatus !== "resolved";
    if (recover && SESSION_ID.test(sessionId) && (!current || missingLineage) && !(retryAfter.get(sessionId) > now)) {
      if (retryAfter.size >= 128) retryAfter.clear();
      retryAfter.set(sessionId, now + 10_000);
      recoverRecentTranscripts({ store, root: transcriptRoot, seenFiles: recoveryFiles,
        prioritySessionIds: new Set([sessionId]), targetedOnly: true });
      state = snapshot();
    }
    return { state, record: sessionRecord(state, sessionId) };
  }

  return {
    snapshot,
    sessionTitles: previews.readTitles,
    sessionPreview: previews.readPreview,
    accountLimits: displayLimits,
    resolve(query, { recover = false } = {}) {
      if (query && typeof query.sessionId === "string" && Object.keys(query).length === 1) {
        const { record } = findSession(query.sessionId, recover);
        return resolveSession(query, record ? [record] : []);
      }
      const state = snapshot();
      const result = resolveSession(query, sessionIds(state).map((id) => sessionRecord(state, id)));
      // Only a limited history is indexed. A turn alone cannot prove globally unique ownership.
      return result.status === "matched" && result.reason === "turnId"
        ? { ...result, status: "candidate", reason: "retained_history_only", sessionId: null } : result;
    },
    async listSessions({ cwd } = {}) {
      const state = snapshot();
      const sessions = sessionIds(state)
        .map((id) => {
          const session = sessionRecord(state, id);
          return {
            sessionId: id,
            model: session.activeTurn?.model ?? session.model ?? null,
            cwd: session.cwd,
            updatedAt: session.activeTurn?.updatedAt ?? session.usageUpdatedAt ?? session.updatedAt ?? null,
            running: !!session.activeTurn,
            lineage: session.lineage ?? session.activeTurn?.lineage ?? null,
          };
        })
        .filter((session) => cwd == null || withinWorkspace(session.cwd, cwd))
        .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
      const reviews = await readReviewSessionIds(sessions.map(({ sessionId }) => sessionId), transcriptRoot);
      const visible = sessions.filter(({ sessionId }) => !reviews.has(sessionId));
      return { sessions: visible, ...(cwd == null ? {} : { project: projectQuota(state, visible) }) };
    },
    session(sessionId, { recover = false, compareQuota = false } = {}) {
      const { state, record } = findSession(sessionId, recover);
      if (!record || resolveSession({ sessionId }, [record]).status !== "matched") return null;
      const { activeTurn } = record;
      return {
        sessionId,
        model: activeTurn?.model ?? record.model ?? null,
        cwd: record.cwd,
        usageSummary: record.usageSummary ?? null,
        quotaEstimate: record.quotaEstimate ?? null,
        conversationQuotaEstimate: conversationQuota(record.quotaEstimate, activeTurn, state.quotaWindows),
        quotaWindows: state.quotaWindows,
        ...(compareQuota ? { quotaComparison: Object.fromEntries(
          [["standard", false], ["experimental", true]].map(([algorithm, experimental]) => {
            const view = snapshot(experimental);
            const session = sessionRecord(view, sessionId);
            const turn = session.activeTurn || session.turns?.at(-1);
            const model = turn?.model || session.model || null;
            return [algorithm, {
              model,
              running: Boolean(session.activeTurn),
              latest: turn?.quotaEstimate ?? null,
              cumulative: conversationQuota(session.quotaEstimate, session.activeTurn, view.quotaWindows),
              evidence: {
                primary: view.calibration.primary,
                secondary: view.calibration.secondary,
                model: view.calibration.models?.[String(model || "").trim().toLowerCase()] ?? null,
              },
            }];
          }),
        ) } : {}),
        lineage: record.lineage ?? activeTurn?.lineage ?? null,
        historyStatus: record.historyStatus ?? null,
        unattributedSubagents: record.unattributedSubagents ?? activeTurn?.unattributedSubagents ?? [],
        activeTurn: turnView(activeTurn),
        turns: (record.turns || []).map(turnView),
      };
    },
  };
}

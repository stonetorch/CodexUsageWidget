import path from "node:path";
import { usageView } from "./quota-estimator.mjs";
import { normalizeRateLimitsResult } from "./transcript.mjs";
import { recoverRecentTranscripts } from "./transcript-recovery.mjs";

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
  return { turnId, model, startedAt, completedAt, usageSource, usageSummary, quotaEstimate };
}

export function createUsageAnalysis(store, { transcriptRoot } = {}) {
  let view;
  let expiresAt = 0;
  store.addEventListener("changed", () => { view = null; });
  function snapshot() {
    if (!view || Date.now() >= expiresAt) {
      const computed = usageView(store.snapshot());
      const limits = displayLimits(computed.limits);
      view = { ...computed, limits, quotaWindows: limits?.quotaWindows ?? UNKNOWN_WINDOWS };
      expiresAt = Date.now() + 5000;
    }
    return view;
  }
  return {
    snapshot,
    accountLimits: displayLimits,
    listSessions({ cwd } = {}) {
      const state = snapshot();
      return [...new Set([...Object.keys(state.sessions), ...Object.keys(state.activeTurns)])]
        .map((sessionId) => {
          const session = state.sessions[sessionId];
          const active = state.activeTurns[sessionId];
          return {
            sessionId,
            model: active?.model ?? session?.model ?? null,
            cwd: active?.cwd ?? session?.cwd ?? null,
            updatedAt: active?.updatedAt ?? session?.usageUpdatedAt ?? session?.updatedAt ?? null,
            running: !!active,
          };
        })
        .filter((session) => cwd == null || withinWorkspace(session.cwd, cwd))
        .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
    },
    session(sessionId, { recover = false } = {}) {
      let state = snapshot();
      if (recover && !Object.hasOwn(state.sessions, sessionId) && !Object.hasOwn(state.activeTurns, sessionId)
        && SESSION_ID.test(sessionId)) {
        recoverRecentTranscripts({ store, root: transcriptRoot, prioritySessionIds: new Set([sessionId]), targetedOnly: true });
        state = snapshot();
      }
      const session = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId] : null;
      const active = Object.hasOwn(state.activeTurns, sessionId) ? state.activeTurns[sessionId] : null;
      if (!session && !active) return null;
      return {
        sessionId,
        model: active?.model ?? session?.model ?? null,
        cwd: active?.cwd ?? session?.cwd ?? null,
        usageSummary: session?.usageSummary ?? null,
        quotaEstimate: session?.quotaEstimate ?? null,
        quotaWindows: state.quotaWindows,
        activeTurn: turnView(active),
        turns: (session?.turns || []).map(turnView),
      };
    },
  };
}

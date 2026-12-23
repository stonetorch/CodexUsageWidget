import { usageView } from "./quota-estimator.mjs";
import { recoverRecentTranscripts } from "./transcript-recovery.mjs";

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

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
      view = usageView(store.snapshot());
      expiresAt = Date.now() + 5000;
    }
    return view;
  }
  return {
    snapshot,
    listSessions() {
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
        activeTurn: turnView(active),
        turns: (session?.turns || []).map(turnView),
      };
    },
  };
}

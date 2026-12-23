import fs from "node:fs";
import path from "node:path";
import { statePath } from "./config.mjs";
import { forkHistorySource } from "./usage-lineage.mjs";

export const QUOTA_BAR_MODES = Object.freeze(["classic", "segmented", "horizontal"]);

export const DEFAULT_SETTINGS = Object.freeze({
  quotaAlgorithm: "standard",
  quotaBarMode: "horizontal",
  sidebar: false,
  turnBadges: false,
  budgets: { primary: 1, secondary: 5 },
  calibrationResetAt: null,
});
const EMPTY_STATE = { version: 5, updatedAt: null, limits: null, sessions: {}, settings: DEFAULT_SETTINGS };

function transcriptTurn(turnId, metrics, lastAssistantMessage = null) {
  return {
    turnId,
    startedAt: metrics.startedAt || null,
    completedAt: metrics.completedAt || null,
    accountingVersion: metrics.accountingVersion || 1,
    usageSource: metrics.usageSource || "unknown",
    completionOrdinal: metrics.completionOrdinal ?? null,
    parentTurnId: metrics.parentTurnId ?? null,
    rootTurnId: metrics.rootTurnId ?? null,
    model: metrics.model || null,
    usage: metrics.turnUsage,
    rateLimitDelta: metrics.rateLimitDelta,
    quotaObservations: metrics.quotaObservations || [],
    ...(metrics.quotaSnapshot ? { quotaSnapshot: metrics.quotaSnapshot } : {}),
    lastAssistantMessage,
  };
}

function applyLineage(session, lineage) {
  if (!lineage) return;
  if (JSON.stringify(forkHistorySource(session.lineage)) !== JSON.stringify(forkHistorySource(lineage))) {
    delete session.forkHistory;
  }
  session.lineage = lineage;
}

export class StateStore extends EventTarget {
  constructor(filePath = statePath()) {
    super();
    this.filePath = filePath;
    this.state = this.#read();
    this.persistedState = structuredClone(this.state);
    this.activeTurns = new Map();
    this.lastPersistedAt = this.state.updatedAt;
    this.persistenceError = null;
  }

  persistenceStatus() {
    return { lastPersistedAt: this.lastPersistedAt, error: this.persistenceError };
  }

  snapshot() {
    return { ...structuredClone(this.state), activeTurns: Object.fromEntries(this.activeTurns) };
  }

  get quotaAlgorithm() {
    return this.state.settings.quotaAlgorithm;
  }

  get quotaBarMode() {
    return this.state.settings.quotaBarMode;
  }

  setActiveTurn(sessionId, turn) {
    const previous = this.activeTurns.get(sessionId);
    if (JSON.stringify(previous) === JSON.stringify(turn)) return;
    if (turn) this.activeTurns.set(sessionId, turn);
    else this.activeTurns.delete(sessionId);
    this.dispatchEvent(new Event("changed"));
  }

  setLimits(limits) {
    this.state.limits = limits;
    this.#commit();
  }

  updateSettings(input) {
    if (!input || typeof input !== "object") return;
    const settings = this.state.settings || DEFAULT_SETTINGS;
    const budgets = input.budgets || {};
    const positive = (value, fallback) => Number.isFinite(Number(value)) && Number(value) >= 0.01 && Number(value) <= 1000
      ? Number(value) : fallback;
    this.state.settings = {
      quotaAlgorithm: ["standard", "experimental"].includes(input.quotaAlgorithm)
        ? input.quotaAlgorithm : settings.quotaAlgorithm,
      quotaBarMode: QUOTA_BAR_MODES.includes(input.quotaBarMode)
        ? input.quotaBarMode : settings.quotaBarMode,
      sidebar: input.sidebar === undefined ? settings.sidebar : input.sidebar === true,
      turnBadges: input.turnBadges === undefined ? settings.turnBadges : input.turnBadges === true,
      calibrationResetAt: settings.calibrationResetAt || null,
      budgets: {
        primary: positive(budgets.primary, settings.budgets?.primary ?? DEFAULT_SETTINGS.budgets.primary),
        secondary: positive(budgets.secondary, settings.budgets?.secondary ?? DEFAULT_SETTINGS.budgets.secondary),
      },
    };
    this.#commit();
  }

  clearCalibrationEvidence(at = new Date().toISOString()) {
    const parsed = Date.parse(at);
    if (!Number.isFinite(parsed)) return;
    this.state.settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...this.state.settings,
      calibrationResetAt: new Date(parsed).toISOString(),
    };
    this.#commit();
  }

  recordRolloutMetadata({ sessionId, cwd, lineage }, historyTruncated) {
    const previous = Object.hasOwn(this.state.sessions, sessionId) ? this.state.sessions[sessionId] : null;
    const changedLineage = lineage && JSON.stringify(previous?.lineage) !== JSON.stringify(lineage);
    if (!changedLineage && (!historyTruncated || previous?.historyTruncated)) return;
    const session = previous || { sessionId, cwd, model: null, conversationUsage: null, turns: [] };
    applyLineage(session, lineage);
    if (historyTruncated) session.historyTruncated = true;
    session.updatedAt ||= new Date().toISOString();
    Object.defineProperty(this.state.sessions, sessionId, { value: session, enumerable: true, writable: true, configurable: true });
    this.#commit();
  }

  recordForkHistory(metadata, records, complete) {
    const session = Object.hasOwn(this.state.sessions, metadata.sessionId) ? this.state.sessions[metadata.sessionId] : null;
    if (!session || session.lineage?.kind !== "fork") return;
    if (!complete && session.forkHistory?.complete) return;
    const history = { complete, turns: records.map(({ turnId, metrics }) => transcriptTurn(turnId, metrics)) };
    if (JSON.stringify(session.forkHistory) === JSON.stringify(history)) return;
    session.forkHistory = history;
    this.#commit();
  }

  recordTurn(event, metrics) {
    const sessionId = event.session_id || event.sessionId;
    const turnId = event.turn_id || event.turnId;
    if (!sessionId || !turnId || !metrics || metrics.usageSource === "inherited-copy") return false;
    const previousActiveTurn = this.activeTurns.get(sessionId);
    const session = (Object.hasOwn(this.state.sessions, sessionId) ? this.state.sessions[sessionId] : null) || {
      sessionId,
      cwd: event.cwd || null,
      model: event.model || metrics.model || null,
      conversationUsage: null,
      turns: [],
      updatedAt: null,
    };
    const previousTurn = session.turns.find((turn) => turn.turnId === turnId);
    const record = transcriptTurn(turnId, { ...metrics, model: metrics.model || event.model },
      event.last_assistant_message || metrics.lastAssistantMessage || previousTurn?.lastAssistantMessage || null);
    const metricsAt = metrics.completedAt || null;
    const accountingVersion = metrics.accountingVersion || 1;
    const previousVersion = session.usageAccountingVersion || 1;
    const updatesUsage = metrics.conversationUsage != null && (accountingVersion > previousVersion
      || (accountingVersion === previousVersion && (!session.usageUpdatedAt
        || (metricsAt && Date.parse(metricsAt) >= Date.parse(session.usageUpdatedAt)))));
    if (JSON.stringify(previousTurn) === JSON.stringify(record)
      && (!updatesUsage || JSON.stringify(session.conversationUsage) === JSON.stringify(metrics.conversationUsage))
      && (!metrics.lineage || JSON.stringify(session.lineage) === JSON.stringify(metrics.lineage))
      && (!event.cwd || event.cwd === session.cwd)) {
      if (previousActiveTurn?.turnId === turnId) this.setActiveTurn(sessionId, null);
      return false;
    }

    if (previousActiveTurn?.turnId === turnId) this.activeTurns.delete(sessionId);
    session.cwd = event.cwd || session.cwd;
    applyLineage(session, metrics.lineage);
    // Legacy completion times may be the recovery time, not the source time.
    // A verified ledger replaces legacy totals even when its real timestamp is older.
    if (updatesUsage) {
      session.model = metrics.model || event.model || session.model;
      session.conversationUsage = metrics.conversationUsage;
      session.usageUpdatedAt = metricsAt;
      session.usageAccountingVersion = accountingVersion;
    }
    session.updatedAt = new Date().toISOString();
    const turns = [...session.turns.filter((turn) => turn.turnId !== turnId), record];
    if (turns.length > 200) session.historyTruncated = true;
    session.turns = turns.sort((a, b) => String(a.completedAt || "").localeCompare(String(b.completedAt || ""))).slice(-200);
    Object.defineProperty(this.state.sessions, sessionId, { value: session, enumerable: true, writable: true, configurable: true });

    const newest = Object.values(this.state.sessions)
      .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
      .slice(0, 100);
    this.state.sessions = Object.fromEntries(newest.map((entry) => [entry.sessionId, entry]));
    try { this.#commit(); }
    catch (error) {
      if (previousActiveTurn?.turnId === turnId) this.activeTurns.set(sessionId, previousActiveTurn);
      throw error;
    }
    return true;
  }

  #read() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return {
        ...structuredClone(EMPTY_STATE),
        ...saved,
        version: EMPTY_STATE.version,
        settings: {
          ...structuredClone(DEFAULT_SETTINGS),
          ...saved.settings,
          quotaAlgorithm: saved.settings?.quotaAlgorithm === "experimental" ? "experimental" : "standard",
          quotaBarMode: QUOTA_BAR_MODES.includes(saved.settings?.quotaBarMode)
            ? saved.settings.quotaBarMode : DEFAULT_SETTINGS.quotaBarMode,
          budgets: { ...DEFAULT_SETTINGS.budgets, ...saved.settings?.budgets },
        },
      };
    } catch {
      return structuredClone(EMPTY_STATE);
    }
  }

  #commit() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      if (fs.statSync(this.filePath, { throwIfNoEntry: false })?.isDirectory()) {
        throw Object.assign(new Error("State path is a directory"), { code: "EISDIR" });
      }
      const pendingFile = this.filePath + "." + process.pid + ".tmp";
      fs.writeFileSync(pendingFile, JSON.stringify(this.state, null, 2), { flush: true });
      fs.renameSync(pendingFile, this.filePath);
      this.persistedState = structuredClone(this.state);
      this.lastPersistedAt = this.state.updatedAt;
      this.persistenceError = null;
    } catch (error) {
      this.state = structuredClone(this.persistedState);
      this.persistenceError = error?.code || error?.name || "write-error";
      throw error;
    }
    this.dispatchEvent(new Event("changed"));
  }
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTranscriptRollout, readTranscriptMetadata } from "./transcript.mjs";
import { forkHistorySource } from "./usage-lineage.mjs";

const MAX_AGE_MS = 48 * 60 * 60 * 1000;
const MAX_FILES = 200;
const CHILD_SUFFIX = /^_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.jsonl$/i;

export function filenameHasSessionId(filename, sessionId) {
  const marker = `-${sessionId}`;
  const index = filename.lastIndexOf(marker);
  if (index < 0) return false;
  const suffix = filename.slice(index + marker.length);
  return suffix === ".jsonl" || CHILD_SUFFIX.test(suffix);
}

function rolloutFiles(roots, seenFiles) {
  const directories = [...roots];
  const files = [];
  while (directories.length) {
    const directory = directories.pop();
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(filePath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const { mtimeMs: modified, size } = fs.statSync(filePath);
          if (!size) continue;
          const signature = `${modified}:${size}`;
          const seen = seenFiles.get(filePath);
          let metadata = seen?.metadata;
          if (seen?.signature !== signature) {
            try { metadata = readTranscriptMetadata(filePath); } catch { metadata = null; }
          }
          seenFiles.set(filePath, { ...seen, signature, metadata });
          files.push({ filePath, name: entry.name, modified, size, signature, metadata });
        } catch { /* A transcript may be removed while scanning. */ }
      }
    }
  }
  const paths = new Set(files.map((file) => file.filePath));
  for (const key of seenFiles.keys()) if (!paths.has(key)) seenFiles.delete(key);
  return files.sort((a, b) => b.modified - a.modified);
}

function connectedFiles(files, seeds, knownSessions) {
  const byId = new Map();
  const descendants = new Map();
  const parents = new Map();
  const append = (map, id, value) => map.set(id, [...(map.get(id) || []), value]);
  for (const { metadata, filePath } of files) {
    if (!metadata) continue;
    append(byId, metadata.sessionId, filePath);
    if (metadata.lineage) append(parents, metadata.sessionId, metadata.lineage.parentSessionId);
    if (metadata.lineage?.historyBase) append(parents, metadata.sessionId, metadata.lineage.historyBase.sessionId);
    if (metadata.lineage?.kind === "subagent") append(descendants, metadata.lineage.parentSessionId, metadata.sessionId);
  }
  for (const session of Object.values(knownSessions)) {
    if (session.lineage) append(parents, session.sessionId, session.lineage.parentSessionId);
    if (session.lineage?.historyBase) append(parents, session.sessionId, session.lineage.historyBase.sessionId);
    if (session.lineage?.kind === "subagent") append(descendants, session.lineage.parentSessionId, session.sessionId);
  }
  const selected = new Set();
  const visited = new Set();
  const pending = [...seeds];
  for (let index = 0; index < pending.length; index += 1) {
    const id = pending[index];
    if (visited.has(id)) continue;
    visited.add(id);
    for (const file of byId.get(id) || []) selected.add(file);
    pending.push(...(parents.get(id) || []), ...(descendants.get(id) || []));
  }
  return selected;
}

export function recoverRecentTranscripts({
  root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions"),
  archiveRoot = path.basename(root) === "sessions" ? path.join(path.dirname(root), "archived_sessions") : null,
  store,
  now = Date.now(),
  logger = console,
  seenFiles = new Map(),
  targetedOnly = false,
  prioritySessionIds = new Set(),
}) {
  const snapshot = store.snapshot();
  const known = new Map(Object.values(snapshot.sessions || {})
    .flatMap((session) => (session.turns || []).map((turn) => [`${session.sessionId}:${turn.turnId}`, turn])));
  const sessionIds = new Set([...Object.keys(snapshot.sessions || {}), ...Object.keys(snapshot.activeTurns || {})]);
  let added = 0;
  const activeSessions = new Map();
  const considerActive = (sessionId, turn, modified) => {
    if (!activeSessions.has(sessionId) || modified > activeSessions.get(sessionId).modified) {
      activeSessions.set(sessionId, { turn, modified });
    }
  };
  const files = rolloutFiles([root, archiveRoot].filter(Boolean), seenFiles);
  const priority = files.filter((file) => prioritySessionIds.has(file.metadata?.sessionId)
    || [...prioritySessionIds].some((id) => filenameHasSessionId(file.name, id)));
  const recent = targetedOnly ? [] : files.filter((file) => file.modified >= now - MAX_AGE_MS);
  const knownFiles = recent.filter((file) => sessionIds.has(file.metadata?.sessionId));
  const knownPaths = new Set(knownFiles.map((file) => file.filePath));
  const generic = recent.filter((file) => !knownPaths.has(file.filePath) && file.size <= 64 * 1024 * 1024).slice(0, MAX_FILES);
  const selected = [...priority, ...knownFiles, ...generic];
  const seeds = new Set([...prioritySessionIds, ...selected.map((file) => file.metadata?.sessionId).filter(Boolean)]);
  const connected = connectedFiles(files, seeds, snapshot.sessions || {});
  for (const file of selected) connected.add(file.filePath);

  const selectedFiles = files.filter((file) => connected.has(file.filePath));
  for (const { filePath, modified, signature } of selectedFiles) {
    const seen = seenFiles?.get(filePath);
    if (seen?.recoveredSignature === signature && (!seen.persistedSessionId
      || Object.hasOwn(snapshot.sessions || {}, seen.persistedSessionId))) {
      if (seen.active) considerActive(seen.active.sessionId, seen.active.turn, modified);
      continue;
    }
    try {
      const { metadata, active, completed, historyTruncated } = parseTranscriptRollout(filePath, 200);
      let activeRecord = null;
      if (active) {
        const turn = {
          turnId: active.turnId, model: active.metrics.model, startedAt: active.metrics.startedAt,
          usage: active.metrics.turnUsage, accountingVersion: 2,
          lastUserMessage: active.metrics.lastUserMessage,
          usageSource: active.metrics.usageSource, lineage: active.lineage,
          parentTurnId: active.metrics.parentTurnId, rootTurnId: active.metrics.rootTurnId,
          quotaObservations: active.metrics.quotaObservations || [],
          updatedAt: new Date(modified).toISOString(), cwd: active.cwd,
        };
        activeRecord = { sessionId: active.sessionId, turn };
        considerActive(active.sessionId, turn, modified);
      }
      for (const record of completed) {
        const key = `${record.sessionId}:${record.turnId}`;
        const previous = known.get(key);
        const metrics = record.metrics;
        // Upgrade legacy estimates, and refresh a completed turn whose ledger flushed later.
        if (previous?.accountingVersion === 2
          && JSON.stringify(previous.usage) === JSON.stringify(metrics.turnUsage)
          && JSON.stringify(previous.quotaObservations) === JSON.stringify(metrics.quotaObservations)
          && JSON.stringify(previous.quotaSnapshot) === JSON.stringify(metrics.quotaSnapshot)
          && previous.completedAt === metrics.completedAt
          && previous.usageSource === metrics.usageSource
          && previous.startedAt === metrics.startedAt
          && previous.completionOrdinal === metrics.completionOrdinal
          && previous.parentTurnId === metrics.parentTurnId
          && previous.rootTurnId === metrics.rootTurnId) continue;
        const changed = store.recordTurn({ session_id: record.sessionId, turn_id: record.turnId, cwd: record.cwd }, metrics);
        known.set(key, { ...metrics, usage: metrics.turnUsage });
        if (changed !== false) added += 1;
      }
      if (metadata) store.recordRolloutMetadata(metadata, historyTruncated);
      seenFiles.set(filePath, {
        ...seen, signature, metadata, recoveredSignature: signature, active: activeRecord,
        persistedSessionId: completed.length || metadata?.lineage ? metadata.sessionId : null,
      });
    } catch (error) {
      logger.warn?.(`Could not recover a completed transcript: ${error.code || error.name || "unknown error"}`);
    }
  }
  for (const file of selectedFiles) {
    const { metadata } = file;
    const source = forkHistorySource(metadata?.lineage);
    if (source?.endOrdinalExclusive == null) continue;
    const parents = selectedFiles.filter((candidate) => candidate.metadata?.sessionId === source.sessionId);
    const signature = JSON.stringify([source, ...parents.map((parent) => [parent.filePath, parent.signature])]);
    const seen = seenFiles.get(file.filePath);
    if (!parents.length || (seen.forkSignature === signature && snapshot.sessions[metadata.sessionId]?.forkHistory)) continue;
    try {
      for (const parent of parents) {
        const prefix = parseTranscriptRollout(parent.filePath, Infinity, null, source.endOrdinalExclusive);
        store.recordForkHistory(metadata, prefix.completed, prefix.reachedBoundary);
        if (prefix.reachedBoundary) break;
      }
      seen.forkSignature = signature;
    } catch (error) {
      logger.warn?.(`Could not recover a fork history: ${error.code || error.name || "unknown error"}`);
    }
  }
  for (const [sessionId, active] of activeSessions) store.setActiveTurn(sessionId, active.turn);
  for (const sessionId of Object.keys(store.snapshot().activeTurns || {})) {
    if (!activeSessions.has(sessionId) && (!targetedOnly || prioritySessionIds.has(sessionId)
      || files.some((file) => connected.has(file.filePath) && file.metadata?.sessionId === sessionId))) {
      store.setActiveTurn(sessionId, null);
    }
  }
  return added;
}

export function startTranscriptRecovery({ store, intervalMs = 15_000, logger = console, prioritySessionIds = () => new Set() }) {
  const seenFiles = new Map();
  const run = () => {
    const count = recoverRecentTranscripts({ store, logger, seenFiles, prioritySessionIds: prioritySessionIds() });
    if (count) logger.log?.(`Recovered ${count} completed turn${count === 1 ? "" : "s"} from local transcripts.`);
  };
  run();
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
}

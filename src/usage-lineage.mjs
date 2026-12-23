function turnKey(sessionId, turnId) {
  return JSON.stringify([sessionId, turnId]);
}

export function turnOrigin(sessionId, turn) {
  return turnKey(turn.originSessionId || sessionId, turn.turnId);
}

export function forkHistorySource(lineage) {
  if (lineage?.kind !== "fork") return null;
  if (lineage.historyBase?.endOrdinalExclusive != null) return lineage.historyBase;
  return { sessionId: lineage.parentSessionId, endOrdinalExclusive: lineage.endOrdinalExclusive };
}

export function resolveUsageLineage(sessions = {}, activeTurns = {}) {
  const resolved = new Map();
  const resolving = new Set();

  function resolve(sessionId) {
    if (resolved.has(sessionId)) return resolved.get(sessionId);
    const session = Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : null;
    if (!session || resolving.has(sessionId)) return null;
    const { lineage } = session;
    resolving.add(sessionId);
    let inherited = [];
    let historyStatus = null;
    let parent = null;
    if (lineage?.kind === "fork") {
      const source = forkHistorySource(lineage);
      parent = resolve(source.sessionId);
      const cutoff = source.endOrdinalExclusive;
      const saved = session.forkHistory;
      if (cutoff == null) historyStatus = "unknown-boundary";
      else if (!parent && !saved) historyStatus = "missing-parent";
      else {
        const available = (parent?.turns || []).filter((turn) => turn.inherited
          || (Number.isSafeInteger(turn.completionOrdinal) && turn.completionOrdinal < cutoff));
        const turns = new Map((saved?.turns || []).map((turn) =>
          [turnOrigin(source.sessionId, turn), { ...turn, originSessionId: source.sessionId }]));
        for (const turn of available) turns.set(turnOrigin(lineage.parentSessionId, turn), turn);
        inherited = [...turns.values()].sort((left, right) =>
          String(left.completedAt || "").localeCompare(String(right.completedAt || "")));
        historyStatus = !parent || saved?.complete === false || (parent.historyStatus && parent.historyStatus !== "resolved")
          || (!saved?.complete && (parent.historyTruncated
            || parent.turns.some((turn) => !turn.inherited && turn.completionOrdinal == null)))
          ? "partial" : "resolved";
      }
    }
    const inheritedIds = new Set(inherited.map((turn) => turn.turnId));
    const parentIds = new Set(parent?.turns.map((turn) => turn.turnId));
    const turns = (session.turns || []).filter((turn) => {
      if (inheritedIds.has(turn.turnId)) return false;
      if (lineage?.kind !== "fork") return true;
      const start = turn.startedAt || turn.completedAt;
      return !parentIds.has(turn.turnId) && turn.usageSource !== "inherited-copy"
        && (!lineage.createdAt || !start || Date.parse(start) >= Date.parse(lineage.createdAt));
    });
    const { forkHistory, ...sessionData } = session;
    const result = {
      ...sessionData, historyStatus,
      turns: [...inherited.map((turn) => ({ ...turn, inherited: true })), ...turns.map((turn) => ({
        ...turn, model: turn.model || session.model, originSessionId: sessionId, inherited: false,
      }))],
    };
    resolving.delete(sessionId);
    resolved.set(sessionId, result);
    return result;
  }
  for (const sessionId of Object.keys(sessions)) resolve(sessionId);

  const children = new Map();
  const unattributed = new Map();
  const parents = new Map();
  const add = (map, key, entry) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  };
  for (const [sessionId, session] of resolved) {
    for (const turn of session.turns) {
      const key = turnOrigin(sessionId, turn);
      if (!turn.inherited || !parents.has(key)) parents.set(key, turn);
    }
  }
  for (const [sessionId, turn] of Object.entries(activeTurns)) {
    parents.set(turnOrigin(sessionId, turn), turn);
  }

  for (const sessionId of new Set([...resolved.keys(), ...Object.keys(activeTurns)])) {
    const session = resolved.get(sessionId);
    const active = Object.hasOwn(activeTurns, sessionId) ? activeTurns[sessionId] : null;
    const lineage = session?.lineage || active?.lineage;
    if (lineage?.kind !== "subagent" || lineage.parentSessionId === sessionId) continue;
    const completed = (session?.turns || []).filter((turn) => !turn.inherited && turn.turnId !== active?.turnId);
    for (const [turn, status] of [...completed.map((turn) => [turn, "completed"]), ...(active ? [[active, "running"]] : [])]) {
      const parentSessionId = lineage.parentSessionId;
      const root = parents.get(turnKey(parentSessionId, turn.rootTurnId));
      const parentTurnId = turn.parentTurnId || (root && (!root.rootTurnId || root.rootTurnId === root.turnId)
        ? turn.rootTurnId : null);
      const parentKey = turnKey(parentSessionId, parentTurnId);
      const attribution = turn.parentTurnId ? "parent-turn-id" : parentTurnId ? "root-turn-id" : "unknown";
      const detail = {
        sessionId, turnId: turn.turnId, model: turn.model || session?.model || null, parentSessionId, parentTurnId,
        rootTurnId: turn.rootTurnId || null, status, source: lineage.source, attribution,
        usage: turn.usage ?? null, usageSource: turn.usageSource || "unknown",
        startedAt: turn.startedAt || null, completedAt: status === "completed" ? turn.completedAt : null,
        // Keep both sources visible even when the parent counter might already include this usage.
        parentUsageCoverage: "unknown",
      };
      if (parentTurnId && parents.has(parentKey)) add(children, parentKey, detail);
      else add(unattributed, parentSessionId, detail);
    }
  }

  function descendants(sessionId, turn, ancestors = new Set()) {
    const key = turnOrigin(sessionId, turn);
    if (ancestors.has(key)) return [];
    const visited = new Set([...ancestors, key]);
    return (children.get(key) || []).filter((child) => !visited.has(turnKey(child.sessionId, child.turnId)))
      .map((child) => ({ ...child, subagents: descendants(child.sessionId, child, visited) }));
  }

  return {
    sessions: Object.fromEntries([...resolved].map(([id, session]) => [id, {
      ...session, unattributedSubagents: unattributed.get(id) || [],
      turns: session.turns.map((turn) => ({ ...turn, subagents: descendants(id, turn) })),
    }])),
    activeTurns: Object.fromEntries(Object.entries(activeTurns).map(([id, turn]) => [id, {
      ...turn, subagents: descendants(id, turn), unattributedSubagents: unattributed.get(id) || [],
    }])),
  };
}

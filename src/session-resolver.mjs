import path from "node:path";

const fields = ["sessionId", "rolloutId", "turnId", "cwd", "model", "at", "message"];
const text = (value) => typeof value === "string" && value.trim().length > 0;
const compact = (value) => value.trim().replace(/\s+/gu, " ");

function directory(value) {
  if (!text(value)) return null;
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(value);
  const paths = windows ? path.win32 : path.posix;
  if (!paths.isAbsolute(value)) return null;
  const resolved = paths.resolve(value);
  return windows ? resolved.toLowerCase() : resolved;
}

function result(status, reason, ids = []) {
  const candidates = [...new Set(ids)].sort();
  return { status, reason, sessionId: status === "matched" ? candidates[0] : null, candidates };
}

function evidence(session, turn) {
  const message = turn.lastUserMessage ?? turn.message;
  const start = Date.parse(turn.startedAt);
  const end = Date.parse(turn.completedAt ?? turn.updatedAt);
  return {
    sessionId: session.sessionId,
    rolloutId: session.rolloutId ?? session.sessionId,
    turnId: turn.turnId,
    inherited: turn.inherited === true || (text(turn.originSessionId) && turn.originSessionId !== session.sessionId),
    cwd: directory(turn.cwd ?? session.cwd),
    model: turn.model ?? session.model,
    message: text(message) ? compact(message) : null,
    at: Number.isFinite(start) || Number.isFinite(end)
      ? [Number.isFinite(start) ? start : end, Number.isFinite(end) ? end : start] : null,
  };
}

// Each row describes one turn. Never combine a message from one turn with
// the model or timestamp of a different turn to satisfy the same request.
export function resolveSession(query, sessions) {
  if (!query || typeof query !== "object" || Array.isArray(query) || !Array.isArray(sessions)
    || Object.keys(query).some((key) => !fields.includes(key))) return result("invalid", "invalid_request");
  const keys = fields.filter((key) => Object.hasOwn(query, key));
  if (!keys.length) return result("insufficient", "no_evidence");
  if (keys.some((key) => !text(query[key]))) return result("invalid", "invalid_hint");
  const hints = { ...query };
  if (hints.cwd) {
    hints.cwd = directory(hints.cwd);
    if (!hints.cwd) return result("invalid", "invalid_cwd");
  }
  if (hints.at) {
    hints.at = Date.parse(hints.at);
    if (!Number.isFinite(hints.at)) return result("invalid", "invalid_time");
  }
  if (hints.message) hints.message = compact(hints.message);

  let rows = [];
  for (const session of sessions) {
    if (!text(session?.sessionId)) continue;
    if (session.rolloutId != null && session.rolloutId !== session.sessionId) {
      return result("conflict", "inconsistent_rollout");
    }
    const turns = Array.isArray(session.turns) ? session.turns.filter(Boolean) : [];
    if (session.activeTurn) turns.push(session.activeTurn);
    for (const turn of turns.length ? turns : [session]) rows.push(evidence(session, turn));
  }
  if (hints.sessionId && hints.rolloutId && hints.sessionId !== hints.rolloutId) {
    return result("conflict", "identity_mismatch");
  }
  const matches = (row, key) => key === "at"
    ? row.at && row.at[0] <= hints.at && hints.at <= row.at[1]
    : row[key] === hints[key];
  const all = rows;
  let identity = null;
  for (const key of keys) {
    const filtered = rows.filter((row) => matches(row, key));
    if (!filtered.length) {
      if (rows.length && (all.some((row) => matches(row, key))
        || (identity && rows.some((row) => row[key] != null)))) {
        return result("conflict", key + "_mismatch");
      }
      return result("unmatched", key + "_not_found");
    }
    rows = filtered;
    if (["sessionId", "rolloutId", "turnId"].includes(key) && !identity) identity = key;
  }
  const ids = [...new Set(rows.map((row) => row.sessionId))];
  if (!identity && keys.length < 2) return result("insufficient", "single_hint");
  if (ids.length > 1) return result("ambiguous", "multiple_sessions", ids);
  // A weak hint cannot establish ownership of an inherited turn.
  if (identity === "turnId") {
    const owners = new Set(all.filter((row) => row.turnId === hints.turnId).map((row) => row.sessionId));
    if (owners.size > 1) return result("ambiguous", "shared_turn", owners);
    if (rows.every((row) => row.inherited)) return result("insufficient", "inherited_only", ids);
  }
  return identity ? result("matched", identity, ids) : result("candidate", "weak_evidence", ids);
}

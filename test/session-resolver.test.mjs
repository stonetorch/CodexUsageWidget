import assert from "node:assert/strict";
import { resolveSession } from "../src/session-resolver.mjs";

const cwd = "C:\\Repo";
const message = "private fixture only";
const common = { turnId: "shared", model: "old", lastUserMessage: message };
const sessions = [
  { sessionId: "parent", cwd, turns: [common], running: true },
  { sessionId: "child", cwd, turns: [common, {
    turnId: "second", model: "new", startedAt: "2026-01-01T01:00:00Z", completedAt: "2026-01-01T01:02:00Z",
  }] },
  { sessionId: "grandchild", cwd: "/tmp", turns: [common, { turnId: "second" }],
    activeTurn: { turnId: "only", model: "new" } },
];
const resolve = (query) => resolveSession(query, sessions);
assert.equal(resolve({ sessionId: "grandchild", turnId: "shared" }).sessionId, "grandchild");
assert.equal(resolve({ rolloutId: "child", turnId: "second" }).sessionId, "child");
assert.equal(resolve({ sessionId: "bad", turnId: "only" }).reason, "sessionId_not_found");
assert.equal(resolve({ sessionId: "parent", rolloutId: "child" }).status, "conflict");
assert.equal(resolve({ sessionId: "parent", turnId: "only" }).status, "conflict");
assert.equal(resolve({ sessionId: "parent", cwd: "/tmp" }).status, "conflict");
assert.equal(resolve({ sessionId: "child", model: "new", message }).status, "conflict");
assert.equal(resolve({ turnId: "only" }).sessionId, "grandchild");
assert.deepEqual(resolve({ turnId: "shared" }).candidates, ["child", "grandchild", "parent"]);
assert.equal(resolve({ turnId: "second", cwd }).reason, "shared_turn");
assert.equal(resolve({ turnId: "missing" }).status, "unmatched");
assert.equal(resolve({ cwd }).status, "insufficient");
assert.equal(resolveSession({ cwd }, sessions.slice(0, 1)).sessionId, null);
assert.deepEqual(resolve({ cwd: "c:/repo/", model: "old" }).candidates, ["child", "parent"]);
assert.deepEqual(resolve({ cwd, at: "2026-01-01T01:01:00Z" }), {
  status: "candidate", reason: "weak_evidence", candidates: ["child"], sessionId: null,
});
assert.equal(resolve({ cwd, message }).status, "ambiguous");
assert.ok(!JSON.stringify(resolve({ cwd, message })).includes(message));
assert.equal(resolveSession({ turnId: "shared" }, [sessions[0], sessions[0]]).sessionId, "parent");
assert.equal(resolveSession({ sessionId: "a" }, [{ sessionId: "a", rolloutId: "b" }]).status, "conflict");
assert.equal(resolveSession({ sessionId: "a" }, [{ sessionId: "a", running: false }]).status, "matched");
assert.equal(resolve({}).status, "insufficient");
for (const query of [null, { running: true }, { sessionId: "" }, { at: "invalid" }, { cwd: "." }]) {
  assert.equal(resolve(query).status, "invalid");
}
const inherited = [{ sessionId: "leaf", turns: [{ ...common, inherited: true, originSessionId: "parent" }] }];
assert.equal(resolveSession({ turnId: "shared" }, inherited).reason, "inherited_only");
assert.equal(resolveSession({ turnId: "shared", sessionId: "leaf" }, inherited).sessionId, "leaf");

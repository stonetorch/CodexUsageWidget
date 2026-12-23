import os from "node:os";
import path from "node:path";

export async function readReviewSessionIds(sessionIds, transcriptRoot) {
  const reviews = new Set();
  if (!sessionIds.length) return reviews;

  const defaultHome = path.join(os.homedir(), ".codex");
  const homes = transcriptRoot
    ? [path.basename(transcriptRoot) === "sessions" ? path.dirname(transcriptRoot) : transcriptRoot]
    : new Set([process.env.CODEX_HOME || defaultHome, defaultHome]);
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return reviews;
  const ids = JSON.stringify(sessionIds);
  for (const home of homes) readIndex(sqlite.DatabaseSync, home, ids, reviews);
  return reviews;
}

function readIndex(DatabaseSync, home, ids, reviews) {
  let database;
  try {
    database = new DatabaseSync(path.join(home, "state_5.sqlite"), { readOnly: true });
    const columns = database.prepare("PRAGMA table_info(threads)").all();
    const threadSource = columns.some(({ name }) => name === "thread_source") ? "threads.thread_source" : "NULL";
    const rows = database.prepare(`
      SELECT threads.id
      FROM json_each(?) AS listed
      JOIN threads ON threads.id = listed.value
      WHERE ${threadSource} = 'guardian_review'
        OR CASE WHEN json_valid(threads.source)
             THEN json_extract(threads.source, '$.subagent.other') = 'guardian'
           END
    `).all(ids);
    for (const { id } of rows) reviews.add(id);
  } catch {
    // The Codex index is optional, and may be unavailable during migration.
  } finally {
    database?.close();
  }
}

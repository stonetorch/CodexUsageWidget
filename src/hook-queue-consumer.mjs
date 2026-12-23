import fs from "node:fs";
import path from "node:path";
import { queuePath } from "./hook-queue.mjs";
import { parseCompletedTranscriptFile } from "./transcript.mjs";

export function drainHookEvents(store, directory = queuePath(), logger = console) {
  let files;
  try { files = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== "ENOENT") logger.warn?.(`Could not list hook events: ${error.code}`);
    return 0;
  }

  const byTranscript = new Map();
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const filename = path.join(directory, file.name);
    try {
      const entry = JSON.parse(fs.readFileSync(filename, "utf8"));
      if (typeof entry?.transcript_path !== "string" || typeof entry.session_id !== "string"
        || typeof entry.turn_id !== "string") continue;
      if (!byTranscript.has(entry.transcript_path)) byTranscript.set(entry.transcript_path, []);
      byTranscript.get(entry.transcript_path).push({ entry, filename });
    } catch (error) {
      if (error.code !== "ENOENT") logger.warn?.(`Could not read a hook event: ${error.code || error.name}`);
    }
  }

  let saved = 0;
  for (const [transcript, entries] of byTranscript) {
    try {
      const requested = new Set(entries.map(({ entry }) => entry.turn_id));
      const turns = parseCompletedTranscriptFile(transcript, Infinity, requested);
      const available = new Map(turns.map((turn) => [turn.turnId, turn]));
      const imported = new Set();
      for (const { entry, filename } of entries) {
        const turn = available.get(entry.turn_id);
        if (!turn || turn.sessionId !== entry.session_id) continue;
        if (!imported.has(turn.turnId)) {
          const changed = store.recordTurn({ ...entry, cwd: entry.cwd ?? turn.cwd }, turn.metrics);
          imported.add(turn.turnId);
          if (changed !== false) saved += 1;
        }
        fs.unlinkSync(filename);
      }
    } catch (error) {
      if (error.code !== "ENOENT") logger.warn?.(`Could not import queued hook events: ${error.code || error.name}`);
    }
  }
  return saved;
}

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { appDataDirectory } from "./config.mjs";

export const queuePath = () => path.join(appDataDirectory(), "hook-events");
const text = (value) => typeof value === "string" && value.length > 0;

export function enqueueHookEvent(event, directory = queuePath()) {
  if (event?.hook_event_name !== "Stop" || !text(event.session_id) || !text(event.turn_id)
    || !text(event.transcript_path)) return false;
  const entry = {
    session_id: event.session_id,
    turn_id: event.turn_id,
    transcript_path: event.transcript_path,
    cwd: text(event.cwd) ? event.cwd : null,
    model: text(event.model) ? event.model : null,
    recordedAt: new Date().toISOString(),
  };
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, randomUUID());
  fs.writeFileSync(file + ".tmp", JSON.stringify(entry), { flag: "wx", flush: true });
  fs.renameSync(file + ".tmp", file + ".json");
  return true;
}


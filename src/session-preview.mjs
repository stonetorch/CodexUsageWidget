import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { previewText, readTranscriptPreview } from "./transcript.mjs";
import { filenameHasSessionId } from "./transcript-recovery.mjs";

export function createSessionPreviews(transcriptRoot) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const root = transcriptRoot ?? path.join(codexHome, "sessions");
  const home = path.basename(root) === "sessions" ? path.dirname(root) : root;
  const roots = path.basename(root) === "sessions" ? [root, path.join(home, "archived_sessions")] : [root];
  const index = path.join(home, "session_index.jsonl");
  let indexSignature;
  let titles = new Map();
  const previews = new Map();

  async function readTitles() {
    try {
      const { mtimeMs, size } = await fs.stat(index);
      const signature = `${mtimeMs}:${size}`;
      if (signature !== indexSignature) {
        const next = new Map();
        for (const line of (await fs.readFile(index, "utf8")).split("\n")) {
          let item;
          try { item = JSON.parse(line); } catch { continue; }
          if (typeof item?.id === "string") next.set(item.id, previewText(item.thread_name, 80));
        }
        titles = next;
        indexSignature = signature;
      }
    } catch {
      titles = new Map();
      indexSignature = undefined;
    }
    return titles;
  }

  async function readPreview(sessionId) {
    const previous = previews.get(sessionId);
    if (previous?.retryAt > Date.now()) return null;
    const readFile = async (file) => {
      try {
        const { mtimeMs, size } = await fs.stat(file);
        const signature = `${mtimeMs}:${size}`;
        if (file === previous?.file && signature === previous.signature) return previous.preview;
        const preview = await readTranscriptPreview(file, sessionId);
        if (preview) previews.set(sessionId, { file, signature, preview });
        return preview;
      } catch { return null; }
    };
    if (previews.size >= 64 && !previews.has(sessionId)) previews.delete(previews.keys().next().value);
    if (previous?.file) {
      const preview = await readFile(previous.file);
      if (preview) return preview;
    }
    for (const directory of roots) {
      const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !filenameHasSessionId(entry.name, sessionId)) continue;
        const preview = await readFile(path.join(entry.parentPath, entry.name));
        if (preview) return preview;
      }
    }
    previews.set(sessionId, { retryAt: Date.now() + 10_000 });
    return null;
  }

  return { readTitles, readPreview };
}

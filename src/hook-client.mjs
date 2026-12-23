import { enqueueHookEvent } from "./hook-queue.mjs";

try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("Stop hook payload is too large");
    chunks.push(chunk);
  }
  enqueueHookEvent(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
} catch (error) {
  process.stderr.write(`Codex Usage Widget: Stop hook was not saved (${error.code || error.name}).\n`);
}
process.stdout.write("{}\n");

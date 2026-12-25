import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const HEALTH_URL = "http://127.0.0.1:47839/health";
let startup;
let activeChild;
let lastLaunchAt = -Infinity;
let automaticFailure;

export function backendReachable() {
  automaticFailure = undefined;
}

async function ready() {
  const response = await fetch(HEALTH_URL, {
    redirect: "error",
    signal: AbortSignal.timeout(500),
  }).catch(() => null);
  const health = response?.ok ? await response.json().catch(() => null) : null;
  return health?.running === true && health.dashboard === true;
}

async function launch({ automatic, signal }) {
  if (await ready()) return "ready";
  if (signal?.aborted) return "failed";
  if (automatic && automaticFailure) return automaticFailure;
  if (activeChild || (automatic && Date.now() - lastLaunchAt < 60_000)) return "failed";
  if (process.platform !== "win32") return "missing";
  const directory = process.env.LOCALAPPDATA;
  const registered = directory
    ? await readFile(join(directory, "CodexUsageOverlay", "launcher-path.txt"), "utf8").catch(() => "")
    : "";
  const executable = process.env.CODEX_USAGE_WIDGET_EXE || registered.trim();
  if (!isAbsolute(executable) || extname(executable).toLowerCase() !== ".exe"
      || !(await stat(executable).catch(() => null))?.isFile()) return "missing";

  if (signal?.aborted) return "failed";
  lastLaunchAt = Date.now();
  const child = spawn(executable, ["--headless"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  activeChild = child;
  const release = () => { if (activeChild === child) activeChild = undefined; };
  child.once("exit", release);
  child.once("error", release);
  let failed = false;
  child.once("error", () => { failed = true; });
  child.unref();

  // An overlapping launch may exit as soon as it finds the other instance.
  const deadline = Date.now() + 10_000;
  do {
    if (await ready()) return "ready";
    if (failed) break;
    await delay(250);
  } while (Date.now() < deadline);
  return "failed";
}

export function startBackend({ automatic = false, signal } = {}) {
  if (signal?.aborted) return Promise.resolve("failed");
  startup ??= launch({ automatic, signal }).catch(() => "failed").then((status) => {
    if (status === "ready") backendReachable();
    else if (!signal?.aborted || activeChild) automaticFailure = status;
    return status;
  }).finally(() => { startup = undefined; });
  return startup;
}

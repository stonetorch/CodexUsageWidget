import fs from "node:fs";
import { spawn } from "node:child_process";
import { AppServerClient } from "./app-server-client.mjs";
import { connectionPath, ensureAppDataDirectory, parseArgs } from "./config.mjs";
import { prepareDesktop, startDesktopOverlay } from "./desktop-overlay.mjs";
import { ensureHookInstalled } from "./hook-installer.mjs";
import { drainHookEvents } from "./hook-queue-consumer.mjs";
import { startHookServer } from "./hook-server.mjs";
import { StateStore } from "./state-store.mjs";
import { fetchResetProbabilities, RESET_PROBABILITY_REFRESH_MS } from "./reset-probability.mjs";
import { startTranscriptRecovery } from "./transcript-recovery.mjs";
import { createUsageAnalysis, normalizeAccountLimits } from "./usage-analysis.mjs";

function openDashboard(url) {
  console.log(`Usage dashboard: ${url}`);
  if (process.platform !== "win32") return;
  const browser = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { stdio: "ignore", windowsHide: true });
  browser.on("error", (error) => console.warn(`Could not open the browser: ${error.message}`));
  browser.unref();
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const url = `http://127.0.0.1:${options.hookPort}/`;
  async function reuseBackend() {
    const health = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(500), redirect: "error" })
      .then((response) => response.ok ? response.json() : null)
      .catch(() => null);
    if (!health?.running || !health.dashboard) return false;
    if (options.headless) return true;
    if (options.dashboard) openDashboard(url);
    else {
      const activation = await fetch(new URL("/desktop", url), {
        method: "POST",
        headers: { "x-cuo-launcher": "1", "x-cuo-attach": options.attach ? "1" : "0" },
      });
      if (!activation.ok) {
        if (options.attach) throw new Error("No injectable Codex Desktop renderer was exposed");
        openDashboard(url);
      }
    }
    return true;
  }
  if (await reuseBackend()) return;

  // An explicit attach should retain its failure behavior when CDP is unavailable.
  if (options.attach && !options.dashboard && !options.headless) await prepareDesktop(options);
  const store = new StateStore();
  const analysis = createUsageAnalysis(store);
  const appServer = new AppServerClient();
  const pageSessionIds = new Map();
  let desktop = null;
  let desktopActivation;
  let resetProbability = null;
  let resetTimer;
  let lastViewerAt = Date.now();
  let lastDesktopAt = Date.now();
  let lastLimitsRequestAt = -Infinity;
  let limitsTask;
  let dashboardLimits = null;
  const idleMs = 120_000;

  function widgetState() {
    return { ...analysis.snapshot(), resetProbability, persistence: store.persistenceStatus() };
  }

  function refreshLimits() {
    if (limitsTask) return limitsTask;
    if (Date.now() - lastLimitsRequestAt < 60_000) return;
    lastLimitsRequestAt = Date.now();
    limitsTask = (async () => {
      try {
        await appServer.start();
        const limits = normalizeAccountLimits(await appServer.readRateLimits());
        dashboardLimits = limits;
        if (limits) store.setLimits(limits);
      } catch (error) {
        dashboardLimits = null;
        console.warn(`Unable to refresh limits: ${error.message}`);
        appServer.close();
      } finally {
        if (!desktop) appServer.close();
        limitsTask = null;
      }
    })();
    return limitsTask;
  }

  appServer.addEventListener("notification", (event) => {
    if (desktop && event.detail.method === "account/rateLimits/updated") {
      const limits = normalizeAccountLimits(event.detail.params);
      if (limits) {
        dashboardLimits = limits;
        try { store.setLimits(limits); }
        catch (error) { console.warn(`Could not save refreshed limits: ${error.message}`); }
      }
    }
  });

  async function refreshResetProbability() {
    try {
      const next = await fetchResetProbabilities();
      if (next) {
        resetProbability = next;
        desktop?.pushState();
      }
    } catch (error) {
      console.warn(`Unable to refresh reset probabilities: ${error.message}`);
    }
  }

  function activateDesktop(attach, prepared = false) {
    if (desktopActivation) return desktopActivation;
    desktopActivation = (async () => {
      if (!prepared && !await prepareDesktop({ ...options, attach })) return false;
      lastDesktopAt = Date.now();
      if (!desktop) {
        desktop = startDesktopOverlay({ debugPort: options.debugPort, store, widgetState, pageSessionIds, resolveSession: analysis.resolve });
        void refreshLimits();
        void refreshResetProbability();
        resetTimer = setInterval(refreshResetProbability, RESET_PROBABILITY_REFRESH_MS);
      }
      return true;
    })().finally(() => { desktopActivation = null; });
    return desktopActivation;
  }

  function consumeQueue() {
    return drainHookEvents(store);
  }

  const hookServer = startHookServer({
    port: options.hookPort,
    store,
    dashboard: {
      analysis,
      activateDesktop,
      onView() { lastViewerAt = Date.now(); },
      refreshLimits,
      async limits() {
        await refreshLimits();
        return analysis.accountLimits(dashboardLimits);
      },
    },
  });
  try {
    await new Promise((resolve, reject) => {
      hookServer.once("listening", resolve);
      hookServer.once("error", reject);
    });
  } catch (error) {
    // Desktop and either plugin can start at the same time.
    if (error.code === "EADDRINUSE" && await reuseBackend()) return;
    throw error;
  }

  ensureAppDataDirectory();
  try {
    if (ensureHookInstalled()) console.log("Installed Stop hook; Codex may request trust confirmation.");
  } catch (error) { console.warn(`Could not install Stop hook: ${error.message}`); }
  fs.writeFileSync(connectionPath(), JSON.stringify({ hookPort: options.hookPort, debugPort: options.debugPort }));

  hookServer.recordQueuedTurns(consumeQueue());
  const stopRecovery = startTranscriptRecovery({ store, prioritySessionIds: () => new Set(pageSessionIds.values()) });
  const queueTimer = setInterval(() => hookServer.recordQueuedTurns(consumeQueue()), 3000);
  const limitTimer = setInterval(() => { if (desktop) void refreshLimits(); }, 60_000);
  const idleTimer = setInterval(() => {
    const now = Date.now();
    if (desktop?.hasClients()) lastDesktopAt = now;
    if (desktop && !desktopActivation && now - lastDesktopAt >= idleMs) {
      desktop.close();
      desktop = null;
      clearInterval(resetTimer);
      appServer.close();
    }
    if (!desktop && !desktopActivation && now - lastViewerAt >= idleMs) shutdown();
  }, 10_000);

  function shutdown() {
    stopRecovery();
    clearInterval(queueTimer);
    clearInterval(limitTimer);
    clearInterval(resetTimer);
    clearInterval(idleTimer);
    desktop?.close();
    appServer.close();
    hookServer.close();
  }

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  if (options.headless) return;
  if (options.dashboard) openDashboard(url);
  else {
    try {
      if (!await activateDesktop(options.attach, options.attach)) openDashboard(url);
    } catch (error) {
      console.warn(`Could not start the Desktop overlay: ${error.message}`);
      openDashboard(url);
    }
  }
}

try {
  await run();
} catch (error) {
  console.error(`Codex Usage Overlay could not start: ${error.message}`);
  process.exit(1);
}

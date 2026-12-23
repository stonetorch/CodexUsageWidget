import { CdpClient, isCodexAppTarget, listCdpTargets } from "./cdp-client.mjs";
import { isChatGptRunning, launchChatGpt } from "./desktop-launcher.mjs";
import { updateSource } from "./widget-overlay.mjs";

export async function prepareDesktop(options) {
  const appWasRunning = isChatGptRunning();
  const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  let targets;
  try {
    targets = await listCdpTargets(options.debugPort);
  } catch {
    if (options.attach) {
      throw new Error(`No Codex debugging endpoint found on 127.0.0.1:${options.debugPort} or [::1]:${options.debugPort}`);
    }
    if (appWasRunning) {
      launchChatGpt();
      console.log("Codex window activated. It was started without CDP; restart it through this launcher to enable the widget.");
      return false;
    }
    launchChatGpt(options.debugPort);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await delay(250);
      try {
        targets = await listCdpTargets(options.debugPort);
        if (targets.some(isCodexAppTarget)) break;
      } catch { /* wait for Electron */ }
    }
  }
  if (!targets?.some(isCodexAppTarget)) throw new Error("Codex started, but no injectable renderer was exposed");
  if (appWasRunning) launchChatGpt();
  return true;
}

export function startDesktopOverlay({ debugPort, store, widgetState, pageSessionIds, resolveSession }) {
  const clients = new Map();
  const cleanedTargets = new Set();
  const selections = new Map();
  function stateFor(id, state = widgetState()) {
    return { ...state, pageSelection: selections.get(id) ?? null };
  }

  async function trackPageSession(id, client) {
    let hint;
    try {
      const result = await client.evaluate("window.__CODEX_USAGE_WIDGET_SESSION__?.detectedSessionId || null");
      hint = result.result?.value;
    } catch { /* The next discovery will retry a navigated renderer. */ }
    if (clients.get(id) !== client) return;
    const previous = selections.get(id);
    if (typeof hint !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(hint)) {
      if (!previous) return;
      selections.delete(id);
      pageSessionIds.delete(id);
    } else {
      const { sessionId } = resolveSession({ sessionId: hint });
      pageSessionIds.set(id, hint);
      if (previous?.hint === hint && previous.sessionId === sessionId) return;
      selections.set(id, { hint, sessionId });
    }
    try { await client.evaluate(updateSource(stateFor(id))); }
    catch { /* Renderer may have navigated again. */ }
  }
  async function removeOverlay(target) {
    const client = new CdpClient(target.webSocketDebuggerUrl);
    try {
      await client.connect();
      await client.evaluate("window.__codexUsageOverlayV2?.destroy();window.__codexUsageOverlay?.destroy()");
    } finally { client.close(); }
  }
  async function discoverAndInject() {
    let currentTargets = [];
    try { currentTargets = await listCdpTargets(debugPort); } catch { return; }
    const currentIds = new Set(currentTargets.map((target) => target.id));
    for (const id of cleanedTargets) if (!currentIds.has(id)) cleanedTargets.delete(id);
    for (const [id, client] of clients) {
      const target = currentTargets.find((item) => item.id === id);
      if (!target || !isCodexAppTarget(target)) {
        if (target) try { await client.evaluate("window.__codexUsageOverlayV2?.destroy();window.__codexUsageOverlay?.destroy()"); } catch { /* Renderer may have navigated. */ }
        client.close();
        clients.delete(id);
        pageSessionIds.delete(id);
      }
    }
    for (const target of currentTargets) {
      if (!isCodexAppTarget(target)) {
        if (!cleanedTargets.has(target.id)) {
          try { await removeOverlay(target); cleanedTargets.add(target.id); } catch { /* Retry on next discovery. */ }
        }
        continue;
      }
      cleanedTargets.delete(target.id);
      if (clients.has(target.id)) {
        await trackPageSession(target.id, clients.get(target.id));
        continue;
      }
      try {
        const client = new CdpClient(target.webSocketDebuggerUrl);
        await client.connect();
        await client.request("Runtime.enable");
        try { await client.request("Runtime.addBinding", { name: "__codexUsageSaveSettings" }); }
        catch (error) { console.warn(`Settings bridge unavailable for ${target.id}: ${error.message}`); }
        try { await client.request("Page.enable"); } catch { /* Some webviews omit Page domain. */ }
        client.addEventListener("notification", (event) => {
          if (event.detail.method === "Page.frameNavigated" && !event.detail.params?.frame?.parentId) {
            setTimeout(() => void client.evaluate(updateSource(stateFor(target.id))).catch(() => {}), 250);
            return;
          }
          if (event.detail.method !== "Runtime.bindingCalled" || event.detail.params?.name !== "__codexUsageSaveSettings") return;
          try {
            const command = JSON.parse(event.detail.params.payload);
            if (command?.action === "clearCalibrationEvidence") store.clearCalibrationEvidence();
            else store.updateSettings(command?.settings || command);
          }
          catch (error) { console.warn(`Ignored invalid widget settings: ${error.message}`); }
        });
        client.addEventListener("close", () => {
          if (clients.get(target.id) === client) {
            clients.delete(target.id);
            pageSessionIds.delete(target.id);
            selections.delete(target.id);
          }
        });
        clients.set(target.id, client);
        await client.evaluate(updateSource(stateFor(target.id)));
        await trackPageSession(target.id, client);
        console.log(`Injected usage UI into: ${target.title || target.url || target.id}`);
      } catch (error) {
        clients.get(target.id)?.close();
        clients.delete(target.id);
        pageSessionIds.delete(target.id);
        selections.delete(target.id);
        console.warn(`Could not inject target ${target.id}: ${error.message}`);
      }
    }
  }

  async function pushState() {
    const state = widgetState();
    await Promise.allSettled([...clients].map(([id, client]) => client.evaluate(updateSource(stateFor(id, state)))));
  }

  const onChange = () => { if (clients.size) void pushState(); };
  store.addEventListener("changed", onChange);
  let discovering = false;
  async function discover() {
    if (discovering) return;
    discovering = true;
    try { await discoverAndInject(); }
    finally { discovering = false; }
  }
  void discover();
  const timer = setInterval(discover, 2000);
  return {
    pushState: onChange,
    hasClients: () => clients.size > 0,
    close() {
      clearInterval(timer);
      store.removeEventListener("changed", onChange);
      for (const client of clients.values()) client.close();
    },
  };
}

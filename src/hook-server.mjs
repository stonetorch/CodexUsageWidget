import http from "node:http";
import { dashboardHtml, dashboardScript } from "./usage-dashboard.mjs";
import { parseTranscriptFile, previewText } from "./transcript.mjs";
import { QUOTA_BAR_MODES } from "./state-store.mjs";

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("Hook payload is too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function parseWithRetry(filePath, turnId) {
  let lastResult = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt) await wait(250 * attempt);
    try {
      const result = parseTranscriptFile(filePath, turnId);
      if (result) return result;
      lastResult = result;
    } catch {
      // The transcript may still be flushing. Retry briefly.
    }
  }
  return lastResult;
}

function sendJson(response, status, data) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(data));
}

async function serveDashboard(request, response, dashboard, store) {
  const url = new URL(request.url, "http://127.0.0.1");
  const quotaBarSetting = url.pathname === "/api/quota/bar-mode";
  if ((url.pathname === "/api/settings" || quotaBarSetting) && ["GET", "POST"].includes(request.method)) {
    const key = quotaBarSetting ? "quotaBarMode" : "quotaAlgorithm";
    const values = quotaBarSetting ? QUOTA_BAR_MODES : ["standard", "experimental"];
    if (request.method === "POST") {
      if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
        sendJson(response, 415, { error: "expected-json" });
        return true;
      }
      let settings;
      try { settings = await readJson(request); }
      catch { sendJson(response, 400, { error: "invalid-json" }); return true; }
      if (!values.includes(settings?.[key]) || Object.keys(settings).length !== 1) {
        sendJson(response, 400, { error: quotaBarSetting ? "invalid-quota-bar-mode" : "invalid-quota-algorithm" });
        return true;
      }
      store.updateSettings({ [key]: settings[key] });
    }
    dashboard.onView();
    sendJson(response, 200, { [key]: store[key] });
    return true;
  }
  if (request.method === "POST" && url.pathname === "/desktop" && request.headers["x-cuo-launcher"] === "1") {
    const activated = await dashboard.activateDesktop(request.headers["x-cuo-attach"] === "1");
    response.writeHead(activated ? 204 : 409).end();
    return true;
  }
  if (request.method === "POST" && url.pathname === "/api/session/resolve") {
    let hints;
    try { hints = await readJson(request); }
    catch { sendJson(response, 400, { error: "invalid-json" }); return true; }
    dashboard.onView();
    const resolution = dashboard.analysis.resolve(hints);
    sendJson(response, resolution.status === "invalid" ? 400 : 200, resolution);
    return true;
  }
  if (request.method !== "GET") return false;
  if (url.pathname === "/api/quota/calibration") {
    dashboard.onView();
    sendJson(response, 200, {
      quotaAlgorithm: store.quotaAlgorithm,
      standard: dashboard.analysis.snapshot(false).calibration,
      experimental: dashboard.analysis.snapshot(true).calibration,
    });
    return true;
  }
  if (url.pathname === "/" || url.pathname === "/dashboard.js") {
    dashboard.onView();
    const html = url.pathname === "/";
    response.writeHead(200, {
      "content-type": html ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
      "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    }).end(html ? dashboardHtml : dashboardScript);
    return true;
  }
  if (url.pathname === "/api/sessions") {
    dashboard.onView();
    let { sessions, project } = await dashboard.analysis.listSessions({ cwd: url.searchParams.get("cwd") });
    if (url.searchParams.get("preview") === "1") {
      const titles = await dashboard.analysis.sessionTitles();
      sessions = sessions.map((session) => ({ ...session, title: titles.get(session.sessionId) ?? null }));
    }
    sendJson(response, 200, { sessions, project, quotaBarMode: store.quotaBarMode });
    return true;
  }
  if (url.pathname === "/api/session" && url.searchParams.has("id")) {
    dashboard.onView();
    void dashboard.refreshLimits?.();
    const session = dashboard.analysis.session(url.searchParams.get("id"), {
      recover: url.searchParams.get("recover") === "1",
      compareQuota: url.searchParams.get("compareQuota") === "1",
    });
    if (session && url.searchParams.get("preview") === "1") {
      const [titles, preview] = await Promise.all([
        dashboard.analysis.sessionTitles(), dashboard.analysis.sessionPreview(session.sessionId),
      ]);
      session.title = titles.get(session.sessionId) ?? previewText(preview?.first?.question, 80);
      session.preview = preview;
    }
    sendJson(response, session ? 200 : 404, session
      ? { ...session, quotaBarMode: store.quotaBarMode } : { error: "session-not-found" });
    return true;
  }
  if (url.pathname === "/api/limits") {
    dashboard.onView();
    const limits = await dashboard.limits();
    sendJson(response, 200, { limits, quotaWindows: limits?.quotaWindows ?? { primary: "unknown", secondary: "unknown" } });
    return true;
  }
  return false;
}

export function startHookServer({ port, store, dashboard, logger = console }) {
  const diagnostics = { savedTurns: 0, lastError: null };
  const server = http.createServer(async (request, response) => {
    const host = `127.0.0.1:${request.socket.localPort}`;
    if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== `http://${host}`)
      || (request.headers["sec-fetch-site"] === "cross-site" && (request.method !== "GET"
        || request.url !== "/" || request.headers["sec-fetch-mode"] !== "navigate"))) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ running: true, dashboard: !!dashboard, ...diagnostics, persistence: store.persistenceStatus?.() || null }));
      return;
    }
    if (dashboard) {
      try { if (await serveDashboard(request, response, dashboard, store)) return; }
      catch (error) {
        logger.warn?.(`Dashboard request failed: ${error.message}`);
        if (!response.headersSent) sendJson(response, 500, { error: "dashboard-request-failed" });
        return;
      }
    }
    if (request.method !== "POST" || request.url !== "/hook") {
      response.writeHead(404).end();
      return;
    }
    try {
      const event = await readJson(request);
      if (event.hook_event_name !== "Stop" || !event.transcript_path || !event.session_id || !event.turn_id) {
        response.writeHead(400, { "content-type": "application/json" }).end('{"saved":false,"error":"invalid-event"}');
        return;
      }
      const metrics = await parseWithRetry(event.transcript_path, event.turn_id);
      if (!metrics) {
        diagnostics.lastError = "transcript-unavailable";
        response.writeHead(422, { "content-type": "application/json" }).end('{"saved":false,"error":"transcript-unavailable"}');
        return;
      }
      store.recordTurn(event, metrics);
      diagnostics.savedTurns += 1;
      diagnostics.lastError = null;
      response.writeHead(200, { "content-type": "application/json" }).end('{"saved":true}');
    } catch (error) {
      diagnostics.lastError = error?.code || error?.name || "hook-error";
      logger.warn?.(`Hook event failed: ${error.message}`);
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" }).end('{"saved":false,"error":"hook-error"}');
    }
  });
  server.recordQueuedTurns = (count) => { diagnostics.savedTurns += count; };
  server.listen(port, "127.0.0.1");
  return server;
}

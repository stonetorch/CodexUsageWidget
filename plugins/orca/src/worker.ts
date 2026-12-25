import type { OrcaWorkerApi } from "orca/worker";
import { isQuotaBarMode, type Metrics, type QuotaBarMode, type SessionRow, type Snapshot } from "./protocol";
import { backendReachable, startBackend } from "./backend-start.mjs";

const BACKEND = "http://127.0.0.1:47839";
const PAGE_SIZE = 8;

type ListedSession = {
  sessionId: string;
  cwd: string | null;
  model?: string | null;
  updatedAt?: string | number | null;
  running?: boolean;
};
type Detail = Metrics & {
  sessionId: string;
  model?: string | null;
  title?: string | null;
  preview?: {
    firstQuestion?: string | null;
    latestAnswer?: string | null;
    first?: TurnPreview | null;
    last?: TurnPreview | null;
  } | null;
  activeTurn?: Metrics | null;
  turns: Metrics[];
  quotaWindows?: SessionRow["windows"];
  conversationQuotaEstimate?: SessionRow["conversationQuotaEstimate"];
};
type TurnPreview = { question?: string | null; answer?: string | null };

function previewText(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

class ApiError extends Error {}
class BackendUnavailable extends Error {}

async function get(endpoint: "/api/sessions" | "/api/session", query: Record<string, string>, signal: AbortSignal) {
  const url = new URL(endpoint, BACKEND);
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  }).catch(() => { throw new BackendUnavailable(); });
  if (!response.ok) throw new ApiError("HTTP " + response.status);
  return response.json().catch(() => { throw new ApiError("Invalid JSON"); });
}

function normalizedPath(value: string, windows: boolean): string {
  const path = windows ? value.replaceAll("\\", "/").toLowerCase() : value;
  const drive = windows ? path.match(/^[a-z]:\//)?.[0] : undefined;
  if (!drive && !path.startsWith("/")) return "";
  const segments: string[] = [];
  for (const segment of path.slice(drive?.length ?? 0).split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  const prefix = drive ?? (windows && path.startsWith("//") ? "//" : "/");
  return prefix + segments.join("/");
}

function inWorkspace(cwd: unknown, root: string): boolean {
  if (typeof cwd !== "string") return false;
  const windows = /^[a-z]:[\\/]|^[\\/]{2}[^\\/]+[\\/]/i.test(root);
  const base = normalizedPath(root, windows);
  const path = normalizedPath(cwd, windows);
  return !!base && (path === base || path.startsWith(base.endsWith("/") ? base : base + "/"));
}

async function readUsage(
  orca: OrcaWorkerApi, page: number, signal: AbortSignal, start: boolean, autoStart: boolean, quotaBarMode?: QuotaBarMode,
): Promise<Snapshot> {
  const context = await orca.host.call("workspace.readContext");
  if (!context) return { state: "no-workspace" };
  if (!context.workspaceId) return { state: "unmapped-workspace" };

  const { workspaces } = await orca.host.call("workspace.list");
  const workspace = workspaces.find(({ id }) => id === context.workspaceId);
  if (!workspace?.path) return { state: "unmapped-workspace" };
  if (workspace.hostId !== "local" && workspace.hostId !== null) return { state: "remote-workspace" };

  async function wake(automatic: boolean): Promise<Snapshot | undefined> {
    signal.throwIfAborted();
    const status = await startBackend({ automatic, signal });
    signal.throwIfAborted();
    if (status === "missing") return { state: "launcher-missing" };
    if (status === "failed") return { state: "startup-failed" };
  }

  if (start) {
    const failure = await wake(false);
    if (failure) return failure;
  }

  if (isQuotaBarMode(quotaBarMode)) {
    const response = await fetch(new URL("/api/quota/bar-mode", BACKEND), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quotaBarMode }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    }).catch(() => { throw new BackendUnavailable(); });
    if (!response.ok) throw new ApiError("HTTP " + response.status);
  }

  const list = () => get("/api/sessions", { cwd: workspace.path }, signal);
  let payload;
  try {
    payload = await list();
  } catch (error) {
    if (!(error instanceof BackendUnavailable) || start || !autoStart || quotaBarMode) throw error;
    const failure = await wake(true);
    if (failure) return failure;
    payload = await list();
  }
  backendReachable();
  const agents = await orca.host.call("agents.list", { workspaceId: workspace.id }).catch(() => ({ agents: [] }));
  if (!Array.isArray(payload?.sessions)) throw new ApiError("Expected a sessions list");

  const links = new Map(agents.agents.filter((agent) => agent.agent === "codex" && agent.sessionId)
    .map((agent) => [agent.sessionId, agent.title]));
  const sessions = new Map<string, ListedSession>();
  for (const entry of payload.sessions as ListedSession[]) {
    if (typeof entry?.sessionId === "string" && entry.sessionId && inWorkspace(entry.cwd, workspace.path)) {
      sessions.set(entry.sessionId, entry);
    }
  }
  const sorted = [...sessions.values()].sort((a, b) => Number(!!b.running) - Number(!!a.running)
    || Number(links.has(b.sessionId)) - Number(links.has(a.sessionId)));
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const index = Number.isSafeInteger(page) ? Math.min(pages - 1, Math.max(0, page)) : 0;
  const rows = await Promise.all(sorted.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE).map(async (session) => {
    let detail: Detail | null = null;
    try {
      const dto = await get("/api/session", { id: session.sessionId, recover: "1", preview: "1" }, signal);
      if (dto?.sessionId === session.sessionId && Array.isArray(dto.turns) && inWorkspace(dto.cwd, workspace.path)) {
        detail = dto;
      }
    } catch {
      // A missing or stale detail must not hide the rest of the workspace's sessions.
    }
    const turn = detail?.activeTurn ?? detail?.turns.at(-1);
    const preview = detail?.preview;
    return {
      id: session.sessionId,
      model: detail?.model ?? session.model ?? null,
      updatedAt: session.updatedAt ?? null,
      title: previewText(preview?.firstQuestion) ?? previewText(preview?.first?.question)
        ?? previewText(detail?.title) ?? previewText(links.get(session.sessionId)) ?? previewText(preview?.last?.question),
      reply: previewText(preview?.latestAnswer) ?? previewText(preview?.last?.answer) ?? previewText(preview?.first?.answer),
      linked: links.has(session.sessionId),
      running: detail ? !!detail.activeTurn : !!session.running,
      windows: detail?.quotaWindows ?? {},
      quotaEstimate: detail?.quotaEstimate ?? null,
      conversationQuotaEstimate: detail?.conversationQuotaEstimate ?? null,
      usageSummary: detail?.usageSummary ?? null,
      turn: turn ? { usageSummary: turn.usageSummary ?? null, quotaEstimate: turn.quotaEstimate ?? null } : null,
      failed: detail === null,
    };
  }));
  const mode = payload.quotaBarMode;
  return {
    state: "ready", name: workspace.name, page: index, pages, total: sorted.length, rows, project: payload.project,
    ...(isQuotaBarMode(mode) ? { quotaBarMode: mode } : {}),
  };
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle("usage.read", async (input, { signal }) => {
    try {
      return await readUsage(orca, input?.page, signal, input?.start === true, input?.autoStart === true, input?.quotaBarMode);
    } catch (error) {
      return { state: error instanceof BackendUnavailable ? "offline" : "api-error" };
    }
  });
}

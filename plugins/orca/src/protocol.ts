export type WindowName = "primary" | "secondary";
export type WindowState = "available" | "unlimited" | "unknown";
export const QUOTA_BAR_MODES = ["classic", "segmented", "horizontal"] as const;
export type QuotaBarMode = typeof QUOTA_BAR_MODES[number];

export function isQuotaBarMode(value: unknown): value is QuotaBarMode {
  return QUOTA_BAR_MODES.some((mode) => mode === value);
}
export type Estimate = { percent: number | null; source?: string; partialHistory?: boolean; excludesActive?: boolean };
export type Quota = Partial<Record<WindowName, Estimate>>;
export type Usage = {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  cacheHitRate?: number | null;
  referenceCost?: number | null;
  approximate?: boolean;
};
export type Metrics = { usageSummary?: Usage | null; quotaEstimate?: Quota | null };
export type QuotaMetrics = Metrics & { windows: Partial<Record<WindowName, WindowState>> };
export type SessionRow = Metrics & {
  id: string;
  model: string | null;
  updatedAt: string | number | null;
  title: string | null;
  reply: string | null;
  linked: boolean;
  running: boolean;
  windows: Partial<Record<WindowName, WindowState>>;
  turn: Metrics | null;
  conversationQuotaEstimate?: Quota | null;
  failed: boolean;
};
export type Snapshot =
  | { state: "no-workspace" | "unmapped-workspace" | "remote-workspace" | "offline" | "api-error" | "launcher-missing" | "startup-failed" }
  | { state: "ready"; name: string; page: number; pages: number; total: number; rows: SessionRow[]; quotaBarMode?: QuotaBarMode; project?: QuotaMetrics };

declare module "orca" {
  interface PluginRequests {
    "usage.read": { input: { page: number; start?: boolean; autoStart?: boolean; quotaBarMode?: QuotaBarMode }; output: Snapshot };
  }
}

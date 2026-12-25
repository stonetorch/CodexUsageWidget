import {
  atom, Badge, Box, Button, Heading, IconButton, List, ListItem, on, plugin, read, Row, set,
  Progress, Separator, Stack, Text, update, type PanelContext,
} from "orca";
import type { Metrics, QuotaBarMode, QuotaMetrics, SessionRow, Snapshot, Usage, WindowName } from "./protocol";

const nextBarMode = {
  horizontal: { mode: "classic", label: "切换到旧版进度条", icon: "activity" },
  classic: { mode: "segmented", label: "切换到分段进度条", icon: "layers" },
  segmented: { mode: "horizontal", label: "切换到横向五段进度条", icon: "layers" },
} as const;

const snapshot = atom<Snapshot | null>(null);
const refreshing = atom(false);
const starting = atom(false);
const modeError = atom(false);
const expandedSessions = atom<ReadonlySet<string>>(new Set());
const messages = {
  "no-workspace": "请在 Orca 中打开一个工作区。",
  "unmapped-workspace": "Orca 未提供可确认的工作区路径。",
  "remote-workspace": "此面板读取 Orca 所在机器的用量。当前工作区位于其他主机。",
  offline: "本地用量后端未运行。",
  "launcher-missing": "找不到启动器。请先运行一次 CodexUsageWidget.exe，或设置 CODEX_USAGE_WIDGET_EXE。",
  "startup-failed": "用量后端启动失败。请检查 launcher.log 后重试。",
  "api-error": "读取用量失败。请检查 Orca 工作区接口和当前后端版本。",
};
const fields: [keyof Usage, string][] = [
  ["totalTokens", "Token 合计"],
  ["inputTokens", "输入"],
  ["cachedInputTokens", "缓存命中"],
  ["cacheWriteInputTokens", "缓存写入"],
  ["outputTokens", "输出"],
  ["reasoningOutputTokens", "推理输出"],
];
const count = new Intl.NumberFormat("zh-CN");
const percent = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const timestamp = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const graphemes = new Intl.Segmenter("zh-CN");
let requestRefresh: (page?: number, clear?: boolean, start?: boolean, quotaBarMode?: QuotaBarMode) => Promise<void>;

function relativeTime(when: number, now: number): string {
  const minutes = Math.floor((now - when) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  return months < 12 ? `${months} 个月前` : `${Math.floor(months / 12)} 年前`;
}

function replyPreview(reply: string): string {
  // The SDK only supports single-line clipping. Budget roughly two lines at normal sidebar width.
  const text = reply.replace(/\s+/gu, " ").trim();
  let width = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    width += /^[\u0020-\u007e]$/u.test(segment) ? 1 : 2;
    if (width > 116) return text.slice(0, index).trimEnd() + "…";
  }
  return text;
}

export function setup(ctx: PanelContext): () => void {
  let generation = 0;
  let page = 0;
  let workspaceId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  requestRefresh = async (nextPage = page, clear = false, start = false, quotaBarMode) => {
    clearTimeout(timer);
    const request = ++generation;
    if (clear) {
      set(snapshot, null);
      set(expandedSessions, new Set());
    }
    if (clear || quotaBarMode) set(modeError, false);
    set(refreshing, true);
    set(starting, start);
    try {
      const result = await plugin.request("usage.read", {
        page: nextPage, ...(read(ctx.visible) ? { autoStart: true } : {}),
        ...(start ? { start } : {}), ...(quotaBarMode ? { quotaBarMode } : {}),
      });
      if (ctx.signal.aborted || request !== generation) return;
      if (quotaBarMode && result.state !== "ready") {
        set(modeError, true);
        return;
      }
      page = result.state === "ready" ? result.page : 0;
      set(snapshot, result);
    } catch {
      if (!ctx.signal.aborted && request === generation) {
        if (quotaBarMode) set(modeError, true);
        else set(snapshot, { state: "api-error" });
      }
    } finally {
      if (!ctx.signal.aborted && request === generation) {
        set(refreshing, false);
        set(starting, false);
        schedule();
      }
    }
  };

  function schedule() {
    timer = setTimeout(() => { if (read(ctx.visible)) void requestRefresh(); else schedule(); }, 15000);
  }

  ctx.subscriptions.push(on("workspace.changed", ({ context }) => {
    if (context?.workspaceId === workspaceId && generation) return;
    workspaceId = context?.workspaceId;
    void requestRefresh(0, true);
  }));
  if (!generation) void requestRefresh();
  return () => clearTimeout(timer);
}

function QuotaMeter({ window, row, metrics, scope, mode }: {
  window: WindowName; row: QuotaMetrics; metrics: Metrics; scope: string; mode: QuotaBarMode;
}) {
  const classic = mode === "classic";
  const label = window === "primary" ? "5h" : "1w";
  const state = row.windows[window];
  const estimate = metrics.quotaEstimate?.[window];
  const value = estimate?.percent;
  let status: string;
  let progress: number | undefined;
  if (state === "unlimited") {
    status = window === "primary" ? "无 5h 窗口" : "不限额";
  } else if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    status = state === "available" ? "待估算" : "窗口未知";
  } else {
    const lowerBound = estimate?.source === "observed-lower-bound" || estimate?.source === "estimated-lower-bound";
    const displayed = lowerBound && value < Number.MAX_SAFE_INTEGER / 100 ? Math.floor(value * 100) / 100 : value;
    status = `${lowerBound ? "≥" : "≈"}${percent.format(displayed)}%${estimate?.partialHistory ? "（已记录轮次）" : ""}`;
    progress = classic ? displayed : value;
  }
  const full = progress === undefined ? 0 : Math.floor(progress / 20);
  const remainder = progress === undefined ? 0 : progress % 20;
  const meterLabel = `${scope} ${label} ${status}`;
  const bars = mode !== "segmented" || full > 3 ? [] : Array.from({ length: full }, () => 100);
  const partial = Number((remainder * 5).toFixed(10));
  const rowCount = mode === "horizontal" ? Math.ceil((progress ?? 0) / 100) : 0;
  const visibleRows = Math.min(rowCount, 100);
  return (
    <Stack gap="xs">
      <Row justify="between" gap="sm">
        <Text size="xs">{label}</Text>
        <Text muted={progress === undefined} size="xs" weight="medium">{status}</Text>
      </Row>
      {progress === undefined ? null : classic ? (
        <Progress label={meterLabel} labelHidden value={Math.min(100, progress)} />
      ) : mode === "horizontal" ? (
        <>
          {Array.from({ length: visibleRows }, (_, row) => {
            const remaining = Math.min(100, progress - row * 100);
            const filledColumns = Math.ceil(remaining / 20);
            return (
              <Row key={row} gap="xs">
                {Array.from({ length: 5 }, (_, index) => (
                  <Box key={index} width="20%" shrink>
                    {index < filledColumns ? (
                      <Progress label={`${meterLabel} · 第 ${row * 5 + index + 1} 段`} labelHidden
                        value={Math.min(100, (remaining - index * 20) * 5)} />
                    ) : null}
                  </Box>
                ))}
              </Row>
            );
          })}
          {rowCount > visibleRows ? <Text size="xs">{`…另有 ${rowCount - visibleRows} 行`}</Text> : null}
        </>
      ) : (
        <>
          {full > 3 ? (
            <Row align="center" gap="xs">
              <Box width="80%"><Progress label={`${meterLabel} · ${full} 条满格`} labelHidden value={100} /></Box>
              <Text size="xs">{`×${full}`}</Text>
            </Row>
          ) : bars.map((value, index) => (
            <Progress key={index} label={`${meterLabel} · 第 ${index + 1} 条`} labelHidden value={value} />
          ))}
          {remainder > 0 || full === 0 ? <Progress label={meterLabel} labelHidden value={partial} /> : null}
        </>
      )}
    </Stack>
  );
}

function Quotas({ row, metrics, label, mode }: { row: QuotaMetrics; metrics: Metrics; label: string; mode: QuotaBarMode }) {
  return (
    <Stack gap="xs">
      <Text size="sm" weight="semibold">{label}</Text>
      <QuotaMeter window="primary" row={row} metrics={metrics} scope={label} mode={mode} />
      <QuotaMeter window="secondary" row={row} metrics={metrics} scope={label} mode={mode} />
    </Stack>
  );
}

function Tokens({ usage, label }: { usage?: Usage | null; label: string }) {
  const populated = fields.filter(([key]) => typeof usage?.[key] === "number");
  return (
    <Stack gap="xs">
      <Text size="sm">{label}{usage?.approximate ? "（近似值）" : ""}</Text>
      {populated.length ? populated.map(([key, name]) => (
        <Row key={key} justify="between" gap="sm">
          <Text muted size="xs">{name}</Text>
          <Text size="xs">{count.format(usage![key] as number)}</Text>
        </Row>
      )) : <Text muted size="xs">暂无 Token 数据</Text>}
    </Stack>
  );
}

function Session({ row, mode }: { row: SessionRow; mode: QuotaBarMode }) {
  const turnLabel = row.running ? "当前轮" : "上一轮";
  const totalScope = row.running && row.turn ? "（不含进行中的轮次）" : "";
  const conversation = row.conversationQuotaEstimate;
  const excluded = Object.values(conversation ?? {}).some((item) => item?.excludesActive);
  const quotaScope = conversation ? (excluded ? "（部分额度未计本轮）" : "") : totalScope;
  const when = row.updatedAt == null ? NaN : new Date(row.updatedAt).getTime();
  const metadata = ["Codex", Number.isFinite(when) ? relativeTime(when, Date.now()) : null, row.model]
    .filter(Boolean).join(" · ");
  const reply = row.reply ? replyPreview(row.reply) : "";
  const expanded = read(expandedSessions).has(row.id);
  const title = row.title || "未命名会话";
  return (
    <ListItem onPress={() => update(expandedSessions, (previous) => {
      const next = new Set(previous);
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      return next;
    })}>
      <Stack gap="sm">
        <Separator />
        <Stack gap="xs">
          <Row justify="between" align="center" gap="sm">
            <Text size="md" weight="semibold" truncate>{title}</Text>
            <Text size="sm">{expanded ? "↑" : "↓"}</Text>
          </Row>
          {reply ? (
            <Text muted size="xs"><Text size="xs" weight="medium">智能体：</Text>{reply}</Text>
          ) : null}
          <Row gap="xs" align="center">
            {row.running ? <Text size="xs" tone="warning">◯</Text> : null}
            <Text muted size="xs" truncate>{metadata}</Text>
          </Row>
        </Stack>
        {row.failed ? <Text muted size="xs">会话用量暂不可用</Text> : (
          <>
            <Quotas row={row} metrics={{ quotaEstimate: conversation ?? row.quotaEstimate }} label={`会话合计${quotaScope}`} mode={mode} />
            {row.turn ? <Quotas row={row} metrics={row.turn} label={turnLabel} mode={mode} /> :
              <Text muted size="xs">{turnLabel}暂无数据</Text>}
          </>
        )}
        {expanded ? (
          <Stack gap="sm">
            {row.linked ? <Text muted size="xs">Orca 已关联</Text> : null}
            {Number.isFinite(when) ? <Text muted size="xs">更新时间 {timestamp.format(when)}</Text> : null}
            <Text muted size="xs">会话 ID {row.id}</Text>
            {!row.failed ? <Tokens usage={row.usageSummary} label={`会话用量${totalScope}`} /> : null}
            {row.turn ? <Tokens usage={row.turn.usageSummary} label={turnLabel} /> : null}
          </Stack>
        ) : null}
      </Stack>
    </ListItem>
  );
}

export default function Panel() {
  const result = read(snapshot);
  const busy = read(refreshing);
  const mode = result?.state === "ready" ? result.quotaBarMode : undefined;
  const nextMode = mode && nextBarMode[mode];
  const canStart = result?.state === "offline" || result?.state === "launcher-missing" || result?.state === "startup-failed";
  return (
    <Stack gap="md">
      <Row justify="between" gap="sm">
        <Heading>Codex 用量</Heading>
        <Row gap="xs">
          {nextMode ? (
            <IconButton icon={nextMode.icon} size="xs" disabled={busy}
              label={nextMode.label}
              onPress={() => requestRefresh(undefined, false, false, nextMode.mode)} />
          ) : null}
          <IconButton icon="refresh" label="刷新" disabled={busy} onPress={() => requestRefresh()} />
        </Row>
      </Row>
      {read(modeError) ? <Text tone="warning" size="xs">切换进度条显示失败</Text> : null}
      {!result ? <Text muted>正在读取工作区用量…</Text> : result.state !== "ready" ? (
        <Stack gap="sm">
          <Text muted>{messages[result.state]}</Text>
          {canStart ? <Button disabled={busy} onPress={() => requestRefresh(0, false, true)}>
            {read(starting) ? "正在启动…" : "启动用量后端"}
          </Button> : null}
        </Stack>
      ) : (
        <Stack gap="md">
          <Stack gap="xs">
            <Row justify="between" align="center" gap="sm">
              <Text size="sm" weight="semibold" truncate>{result.name}</Text>
              <Badge>{result.total} 个会话</Badge>
            </Row>
            {result.project ? (
              <>
                <QuotaMeter window="primary" row={result.project} metrics={result.project} scope={result.name} mode={mode ?? "segmented"} />
                <QuotaMeter window="secondary" row={result.project} metrics={result.project} scope={result.name} mode={mode ?? "segmented"} />
              </>
            ) : null}
          </Stack>
          {!result.total ? <Text muted>此工作区暂无用量记录。</Text> : null}
          {result.rows.length ? (
            <List label="Codex 会话">
              {result.rows.map((row) => <Session key={row.id} row={row} mode={mode ?? "segmented"} />)}
            </List>
          ) : null}
          {result.pages > 1 ? (
            <Row justify="between" gap="sm">
              <Button disabled={busy || result.page === 0} onPress={() => requestRefresh(result.page - 1)}>上一页</Button>
              <Text muted size="xs">{result.page + 1} / {result.pages}</Text>
              <Button disabled={busy || result.page + 1 === result.pages} onPress={() => requestRefresh(result.page + 1)}>下一页</Button>
            </Row>
          ) : null}
        </Stack>
      )}
    </Stack>
  );
}

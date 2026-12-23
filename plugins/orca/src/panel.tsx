import {
  atom, Badge, Button, Card, Collapsible, Heading, IconButton, on, plugin, read, Row, set,
  Progress, Stack, Text, type PanelContext,
} from "orca";
import type { Metrics, SessionRow, Snapshot, Usage, WindowName } from "./protocol";

const snapshot = atom<Snapshot | null>(null);
const refreshing = atom(false);
const messages = {
  "no-workspace": "请在 Orca 中打开一个工作区。",
  "unmapped-workspace": "Orca 未提供可确认的工作区路径。",
  "remote-workspace": "此面板读取 Orca 所在机器的用量。当前工作区位于其他主机。",
  offline: "无法连接本地用量后端。请启动后端并刷新。",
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
let requestRefresh: (page?: number, clear?: boolean) => Promise<void>;

export function setup(ctx: PanelContext): () => void {
  let generation = 0;
  let page = 0;
  let workspaceId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  requestRefresh = async (nextPage = page, clear = false) => {
    clearTimeout(timer);
    const request = ++generation;
    if (clear) set(snapshot, null);
    set(refreshing, true);
    try {
      const result = await plugin.request("usage.read", { page: nextPage });
      if (ctx.signal.aborted || request !== generation) return;
      page = result.state === "ready" ? result.page : 0;
      set(snapshot, result);
    } catch {
      if (!ctx.signal.aborted && request === generation) set(snapshot, { state: "api-error" });
    } finally {
      if (!ctx.signal.aborted && request === generation) {
        set(refreshing, false);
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

function QuotaMeter({ window, row, metrics, scope }: {
  window: WindowName; row: SessionRow; metrics: Metrics; scope: string;
}) {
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
    progress = Math.min(100, displayed);
  }
  return (
    <Stack gap="xs">
      <Row justify="between" gap="sm">
        <Text size="xs">{label}</Text>
        <Text muted={progress === undefined} size="xs" weight="medium">{status}</Text>
      </Row>
      {progress === undefined ? null : <Progress label={`${scope} ${label} ${status}`} labelHidden value={progress} />}
    </Stack>
  );
}

function Quotas({ row, metrics, label }: { row: SessionRow; metrics: Metrics; label: string }) {
  return (
    <Stack gap="xs">
      <Text size="sm" weight="semibold">{label}</Text>
      <QuotaMeter window="primary" row={row} metrics={metrics} scope={label} />
      <QuotaMeter window="secondary" row={row} metrics={metrics} scope={label} />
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

function Session({ row }: { row: SessionRow }) {
  const turnLabel = row.running ? "当前轮" : "上一轮";
  const totalScope = row.running && row.turn ? "（不含进行中的轮次）" : "";
  const conversation = row.conversationQuotaEstimate;
  const excluded = Object.values(conversation ?? {}).some((item) => item?.excludesActive);
  const quotaScope = conversation ? (excluded ? "（部分额度未计本轮）" : "") : totalScope;
  const when = row.updatedAt == null ? NaN : new Date(row.updatedAt).getTime();
  const metadata = [row.model, Number.isFinite(when) ? timestamp.format(when) : null].filter(Boolean).join(" · ");
  return (
    <Card>
      <Stack gap="sm">
        <Row justify="between" gap="sm">
          <Text size="sm" truncate>{row.title || row.id}</Text>
          {row.running ? <Badge tone="accent">运行中</Badge> : null}
        </Row>
        {row.failed ? <Text muted size="xs">会话用量暂不可用</Text> : (
          <>
            <Quotas row={row} metrics={{ quotaEstimate: conversation ?? row.quotaEstimate }} label={`会话合计${quotaScope}`} />
            {row.turn ? <Quotas row={row} metrics={row.turn} label={turnLabel} /> :
              <Text muted size="xs">{turnLabel}暂无数据</Text>}
          </>
        )}
        <Collapsible title="用量详情">
          <Stack gap="sm">
            {row.linked ? <Text muted size="xs">Orca 已关联</Text> : null}
            {metadata ? <Text muted size="xs">{metadata}</Text> : null}
            {row.title ? <Text muted size="xs">会话 ID {row.id}</Text> : null}
            {!row.failed ? <Tokens usage={row.usageSummary} label={`会话用量${totalScope}`} /> : null}
            {row.turn ? <Tokens usage={row.turn.usageSummary} label={turnLabel} /> : null}
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  );
}

export default function Panel() {
  const result = read(snapshot);
  const busy = read(refreshing);
  return (
    <Stack gap="md">
      <Row justify="between" gap="sm">
        <Heading>Codex 用量</Heading>
        <IconButton icon="refresh" label="刷新" disabled={busy} onPress={() => requestRefresh()} />
      </Row>
      {!result ? <Text muted>正在读取工作区用量…</Text> : result.state !== "ready" ? (
        <Text muted>{messages[result.state]}</Text>
      ) : (
        <Stack gap="md">
          <Text muted>{result.name} · {result.total} 个会话</Text>
          {!result.total ? <Text muted>此工作区暂无用量记录。</Text> : null}
          {result.rows.map((row) => <Session key={row.id} row={row} />)}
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

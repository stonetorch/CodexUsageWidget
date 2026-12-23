import type { Snapshot } from "./protocol";

export const example = {
  state: "ready",
  name: "示例工作区",
  total: 3,
  page: 0,
  pages: 1,
  quotaBarMode: "horizontal",
  rows: [
    {
      id: "active", title: "为侧栏编写测试", reply: "已验证会话摘要和配额。", model: "gpt-6.1-sol",
      updatedAt: new Date(Date.now() - 135 * 60_000).toISOString(), linked: true,
      running: true, failed: false, windows: { primary: "unlimited", secondary: "available" },
      usageSummary: { totalTokens: 2000, cachedInputTokens: 1000 },
      quotaEstimate: { primary: { percent: 35 }, secondary: { percent: 2.75 } },
      turn: {
        quotaEstimate: { secondary: { percent: 0.509, source: "observed-lower-bound" } },
        usageSummary: { totalTokens: 300 },
      },
    },
    {
      id: "history", title: "检查历史会话",
      reply: "已对照会话日志确认标题和模型。已核对当前轮次的额度估算，并验证历史摘要在侧栏缩窄时依然可读。".repeat(3)
        + "超出摘要范围的后续内容。",
      model: null, updatedAt: null, linked: false, running: false,
      failed: false, windows: { primary: "unknown", secondary: "available" },
      turn: { quotaEstimate: { primary: { percent: 3.4, partialHistory: true }, secondary: { percent: 0 } } },
      conversationQuotaEstimate: { secondary: { percent: 128.4 } },
    },
    {
      id: "pending", title: null, reply: null, model: null, updatedAt: null, linked: false,
      running: false, failed: false, windows: { secondary: "available" }, turn: null,
    },
  ],
} satisfies Snapshot;

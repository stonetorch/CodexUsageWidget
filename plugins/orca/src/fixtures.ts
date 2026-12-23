import type { Snapshot } from "./protocol";

export const example = {
  state: "ready",
  name: "示例工作区",
  total: 3,
  page: 0,
  pages: 1,
  rows: [
    {
      id: "active", title: "编写测试", model: "gpt-6.1-sol", updatedAt: null, linked: true,
      running: true, failed: false, windows: { primary: "unlimited", secondary: "available" },
      usageSummary: { totalTokens: 2000, cachedInputTokens: 1000 },
      quotaEstimate: { primary: { percent: 35 }, secondary: { percent: 2.75 } },
      turn: {
        quotaEstimate: { secondary: { percent: 0.509, source: "observed-lower-bound" } },
        usageSummary: { totalTokens: 300 },
      },
    },
    {
      id: "history", title: null, model: null, updatedAt: null, linked: false, running: false,
      failed: false, windows: { primary: "unknown", secondary: "available" },
      turn: { quotaEstimate: { primary: { percent: 3.4, partialHistory: true }, secondary: { percent: 0 } } },
      conversationQuotaEstimate: { secondary: { percent: 128.4 } },
    },
    {
      id: "pending", title: null, model: null, updatedAt: null, linked: false,
      running: false, failed: false, windows: { secondary: "available" }, turn: null,
    },
  ],
} satisfies Snapshot;

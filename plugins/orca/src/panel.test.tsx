import { assert, mockHost, mount, test } from "orca/testing";
import type { QuotaBarMode } from "./protocol";
import { example } from "./fixtures";
import * as panel from "./panel";

test("starts the backend only when the offline button is pressed", async () => {
  const requests: boolean[] = [];
  const host = mockHost({ requests: { "usage.read": (input: { start?: boolean }) => {
    requests.push(input.start === true);
    return input.start ? example : { state: "offline" };
  } } });
  const view = await mount(panel, { host });
  try {
    assert.deepEqual(requests, [false]);
    await view.press({ type: "Button", text: "启动用量后端" });
    assert.deepEqual(requests, [false, true]);
    assert.ok(view.find({ type: "Text", text: "示例工作区" }));
  } finally {
    await view.unmount();
  }
});

test("shows quota bounds, history with an unknown window, and the active turn's separate scope", async () => {
  const host = mockHost({ capabilities: ["workspace:read"], requests: { "usage.read": () => ({ ...example, quotaBarMode: "segmented" }) } });
  const view = await mount(panel, { host });
  try {
    const tree = JSON.stringify(view.tree());
    const updatedAt = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" })
      .format(new Date(example.rows[0].updatedAt!));
    for (const text of [
      "为侧栏编写测试", "已验证会话摘要和配额。", "Codex · 2 小时前 · gpt-6.1-sol", "未命名会话",
      "会话合计（不含进行中的轮次）", '"会话合计"', "当前轮", "上一轮",
      "无 5h 窗口", "窗口未知", "待估算", "≈2.75%", "≥0.5%", "≈3.4%（已记录轮次）",
    ]) {
      assert.ok(tree.includes(text), text);
    }
    assert.ok(tree.includes("已对照会话日志确认标题和模型"));
    assert.ok(tree.includes("…"));
    assert.ok(!tree.includes("超出摘要范围"));
    assert.equal(view.find({ type: "Text", text: "为侧栏编写测试" })?.props.truncate, true);
    assert.equal(view.find({ type: "Text", text: "为侧栏编写测试" })?.props.weight, "semibold");
    assert.equal(view.findAll({ type: "Separator" }).length, example.rows.length);
    const running = view.findAll({ type: "Text", text: "◯" });
    assert.equal(running.length, 1);
    assert.equal(running[0].props.tone, "warning");
    assert.equal(view.find({ type: "Text", text: "智能体：" })?.props.weight, "medium");
    assert.ok(!tree.includes("35%"));
    assert.ok(!tree.includes("0.51%"));
    assert.ok(!tree.includes("≈0.5%"));
    assert.deepEqual(view.findAll({ type: "Progress" }).map(({ props }) => props.value), [13.75, 2.545, 100, 42, 17, 0]);
    assert.ok(view.find({ type: "Progress", label: "会话合计 1w ≈128.4% · 6 条满格" }));
    assert.equal(view.find({ type: "Box" })?.props.width, "80%");
    assert.ok(view.find({ type: "Text", text: "×6" }));
    assert.equal(view.find({ type: "Text", text: "Orca 已关联" }), null);
    assert.equal(view.find({ type: "Text", text: "会话 ID active" }), null);
    assert.equal(view.find({ type: "Text", text: "Token 合计" }), null);
    const card = { type: "ListItem", text: /为侧栏编写测试/ };
    assert.match(view.find(card)?.text ?? "", /↓/);
    await view.press(card);
    assert.match(view.find(card)?.text ?? "", /↑/);
    assert.ok(view.find({ type: "Text", text: "Orca 已关联" }));
    assert.ok(view.find({ type: "Text", text: "会话 ID active" }));
    assert.ok(view.find({ type: "Text", text: `更新时间 ${updatedAt}` }));
    assert.ok(view.find({ type: "Text", text: "Token 合计" }));
    assert.equal(view.find({ type: "Text", text: "会话 ID history" }), null);
    await view.press(card);
    assert.match(view.find(card)?.text ?? "", /↓/);
    assert.equal(view.find({ type: "Text", text: "Token 合计" }), null);
    assert.deepEqual(view.errors, []);
    assert.deepEqual(view.refusals, []);
  } finally {
    await view.unmount();
  }
});

test("switches all session meters from the sidebar header and uses the mode returned by the backend", async () => {
  const host = mockHost({ requests: { "usage.read": (input: { quotaBarMode?: QuotaBarMode }) => ({
    ...example, quotaBarMode: input.quotaBarMode ?? "horizontal",
    project: {
      windows: { primary: "available", secondary: "available" },
      quotaEstimate: { primary: { percent: 10 }, secondary: { percent: 15 } },
    },
  }) } });
  const view = await mount(panel, { host });
  try {
    const progress = () => view.findAll({ type: "Progress" }).map(({ props }) => Number(Number(props.value).toFixed(10)));
    const horizontal = [
      50, 75,
      13.75,
      2.545,
      100, 100, 100, 100, 100,
      100, 42,
      17,
    ];
    assert.deepEqual(progress(), horizontal);
    const tree = JSON.stringify(view.tree());
    assert.ok(view.find({ type: "Badge", text: "3 个会话" }));
    assert.ok(tree.indexOf('"Badge"') < tree.indexOf("示例工作区 5h ≈10%"));
    assert.ok(view.find({ type: "Progress", label: "示例工作区 5h ≈10% · 第 1 段" }));
    assert.ok(view.find({ type: "Progress", label: "示例工作区 1w ≈15% · 第 1 段" }));
    const columns = view.findAll({ type: "Box" });
    assert.equal(columns.length, 35);
    assert.ok(columns.every(({ props }) => props.width === "20%" && props.shrink === true));
    await view.press({ type: "IconButton", label: "切换到旧版进度条" });
    assert.deepEqual(view.findAll({ type: "Progress" }).map(({ props }) => props.value), [10, 15, 2.75, 0.5, 100, 3.4, 0]);
    assert.equal(view.find({ type: "Text", text: "×6" }), null);
    await view.press({ type: "IconButton", label: "切换到分段进度条" });
    assert.ok(view.find({ type: "Text", text: "×6" }));
    await view.press({ type: "IconButton", label: "切换到横向五段进度条" });
    assert.deepEqual(progress(), horizontal);
  } finally {
    await view.unmount();
  }
});

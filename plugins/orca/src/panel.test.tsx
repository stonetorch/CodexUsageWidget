import { assert, mockHost, mount, test } from "orca/testing";
import { example } from "./fixtures";
import * as panel from "./panel";

test("shows quotas on the first level, including the absent 5h window", async () => {
  const host = mockHost({ capabilities: ["workspace:read"], requests: { "usage.read": () => example } });
  const view = await mount(panel, { host });
  try {
    const tree = JSON.stringify(view.tree());
    for (const text of ["会话合计", "正在运行", "上一轮", "无 5h 窗口", "窗口未知", "≈2.75%", "≈0.5%", "用量详情"]) {
      assert.ok(tree.includes(text), text);
    }
    assert.ok(!tree.includes("35%"));
    assert.deepEqual(view.errors, []);
    assert.deepEqual(view.refusals, []);
  } finally {
    await view.unmount();
  }
});

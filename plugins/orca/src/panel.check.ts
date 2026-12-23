import { defineCheck } from "orca/testing";
import { example } from "./fixtures";

export default defineCheck({
  ready: { requests: { "usage.read": () => example } },
  offline: { requests: { "usage.read": () => ({ state: "offline" }) } },
  empty: { requests: { "usage.read": () => ({ ...example, total: 0, rows: [] }) } },
});

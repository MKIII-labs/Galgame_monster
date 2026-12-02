/**
 * Guardian 的非模型分支：reviewer 配置、危险操作排除、无人值守拒绝。
 * 动态导入：避免在 core.test.ts 设置 GM_DATA_DIR 之前冻结数据目录。
 */
import { expect, test } from "bun:test";

async function loadGuardian() {
  return import("../../apps/server/src/domain/agent/guardian.ts");
}

const BASE = {
  name: "write_file",
  args: { path: "a.txt" },
  reason: "会覆盖已有文件",
  sandbox: "/tmp",
  mode: "ai",
};

test("guardian: reviewer=user 直接交回用户", async () => {
  const { reviewAsk } = await loadGuardian();
  const r = await reviewAsk({ ...BASE, cfg: { approval_reviewer: "user" } });
  expect([r.decision, r.source]).toEqual(["ask", "user"]);
});

test("guardian: reviewer=always_deny 直接拒绝", async () => {
  const { reviewAsk } = await loadGuardian();
  const r = await reviewAsk({ ...BASE, cfg: { approval_reviewer: "always_deny" } });
  expect([r.decision, r.source]).toEqual(["deny", "reviewer"]);
});

test("guardian: 危险命令不进 Guardian", async () => {
  const { reviewAsk } = await loadGuardian();
  const r = await reviewAsk({
    ...BASE,
    name: "run_command",
    args: { argv: ["pip", "install", "x"] },
    reason: "安装 / 联网 / 改仓库历史类命令，需人工确认",
    cfg: { approval_reviewer: "llm" },
  });
  expect([r.decision, r.source]).toEqual(["ask", "user"]);
});

test("guardian: 未配置轻量模型回退人工", async () => {
  const { reviewAsk } = await loadGuardian();
  const r = await reviewAsk({
    ...BASE,
    cfg: { approval_reviewer: "llm", light_model: "" },
  });
  expect([r.decision, r.source]).toEqual(["ask", "guardian_fallback"]);
});

test("guardian: 无人值守直接拒绝", async () => {
  const { reviewAsk } = await loadGuardian();
  const r = await reviewAsk({ ...BASE, cfg: { approval_reviewer: "llm" }, interactive: false });
  expect([r.decision, r.source]).toEqual(["deny", "guardian_fallback"]);
});

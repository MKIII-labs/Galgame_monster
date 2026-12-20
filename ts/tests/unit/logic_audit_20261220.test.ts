/**
 * 2026-12-20 核心链路逻辑审计回归。
 * 覆盖：Anthropic usage 合并 / 计划锁定判据 / shell 白名单绕过 / 命令换行绕过 /
 * 写入工具字面替换 / 验收作用域同步 / 压缩边界工具对对齐。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeUsageInfo, usageOf } from "../../apps/server/src/domain/llm/providers.ts";
import { normalizePlan } from "../../apps/server/src/domain/agent/plan.ts";
import {
  judgeShell, judgeToolRule, rememberApprovalRule,
} from "../../apps/server/src/domain/agent/approvals.ts";
import { cmdArgv, cmdPlan, dangerousGit } from "../../apps/server/src/domain/agent/exec.ts";
import { runWriteTool } from "../../apps/server/src/domain/agent/writeTools.ts";
import {
  acceptanceCriteria, syncAcceptanceScope,
} from "../../apps/server/src/domain/agent/acceptance.ts";
import { TOOL_MSG_PREFIX, keepFromByTokens } from "../../apps/server/src/domain/context.ts";

const roots: string[] = [];
function tmpRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gm-logic-audit-"));
  roots.push(d);
  return d;
}
afterAll(() => {
  for (const d of roots) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test("providers: Anthropic message_start + message_delta usage 合并，prompt/cache 不丢", () => {
  const start = { input_tokens: 9, cache_read_input_tokens: 5, output_tokens: 0 };
  const delta = { output_tokens: 3 };
  const merged = mergeUsageInfo(mergeUsageInfo({}, start), delta);
  expect(merged).toEqual({
    prompt_tokens: 14,
    completion_tokens: 3,
    total_tokens: 17,
    prompt_tokens_details: { cached_tokens: 5 },
  });
  // 只有 output 的分片不能把 prompt 覆盖成 0
  expect(usageOf({ output_tokens: 3 }).prompt_tokens).toBe(0);
  expect(mergeUsageInfo(merged, delta).prompt_tokens).toBe(14);
});

test("plan: update_plan 整份重写不能删除已锁定的完成判据", () => {
  const base = {
    revision: 1,
    done_when: ["c1", "c2"],
    done_when_locked: ["c1"],
    milestones: [],
    steps: [{ id: "S1", text: "做事", status: "doing" }],
  };
  const [p1, e1] = normalizePlan({ steps: ["新步骤"], done_when: ["c2"] }, base);
  expect(p1).toBeNull();
  expect(e1).toContain("不能删除用户已确认的完成判据");

  const [p2, e2] = normalizePlan({ steps: ["新步骤"], done_when: ["c1", "c3"] }, base);
  expect(e2).toBe("");
  expect(p2?.["done_when"]).toEqual(["c1", "c3"]);
  expect(p2?.["done_when_locked"]).toEqual(["c1"]);
});

test("approvals: 白名单不会被双引号内 $(...) 绕过，自定义白名单同样过护栏", () => {
  const root = tmpRoot();
  const quoted = judgeShell("ai", {
    args: { action: "run", command: 'git status "$(Remove-Item -Force x)"' },
    autonomy: "whitelist", sandbox: root,
  });
  expect(quoted[0]).toBe("ask");

  const custom = judgeShell("ai", {
    args: { action: "run", command: "git status $(Remove-Item -Force x)" },
    autonomy: "whitelist", allow: ["git status*"], sandbox: root,
  });
  expect(custom[0]).toBe("ask");

  const ok = judgeShell("ai", {
    args: { action: "run", command: "git status" },
    autonomy: "whitelist", sandbox: root,
  });
  expect(ok[0]).toBe("allow");
});

test("approvals: move_file 的「始终允许」按 to 记录且只命中同目标调用", () => {
  const root = tmpRoot();
  const [ok] = rememberApprovalRule(root, "move_file", { from: "a.txt", to: "b.txt" });
  expect(ok).toBe(true);
  expect(judgeToolRule(root, "move_file", { from: "c.txt", to: "b.txt" })[0]).toBe("allow");
  expect(judgeToolRule(root, "move_file", { from: "c.txt", to: "a.txt" })[0]).not.toBe("allow");
});

test("exec: 换行不能用来绕过 strict/standard/trusted 的命令校验与高危 git 分级", () => {
  const root = tmpRoot();
  const [a1, e1] = cmdArgv({ cmd: "python a.py\nrm -rf x" }, root);
  expect(a1).toBeNull();
  expect(e1).toContain("换行");

  const [p1, e2] = cmdPlan({ cmd: "git status\ngit push --force" }, root, "standard");
  expect(p1).toBeNull();
  expect(e2).toContain("换行");

  const [p2] = cmdPlan({ cmd: "git status" }, root, "standard");
  expect(p2).not.toBeNull();
  expect(dangerousGit({ shell: true, argv: null, cmd: "git status\ngit push --force", segments: [] }))
    .toBe(true);
  expect(dangerousGit({ shell: true, argv: null, cmd: "git status", segments: [] })).toBe(false);

  const [a2, e3] = cmdArgv({ cmd: "python ../outside.py" }, root);
  expect(a2).toBeNull();
  expect(e3).toContain("只能执行沙箱内的脚本");
});

test("writeTools: edit_file / multi_edit 把 new 中的 $& / $$ 按字面写入", () => {
  const root = tmpRoot();
  writeFileSync(join(root, "a.js"), "const x = foo;\nconst y = foo;\n", "utf8");
  const r1 = runWriteTool(root, "edit_file", {
    path: "a.js", old: "const x = foo;", new: 'const x = el.$$("div") + "$&";',
  });
  expect(r1).not.toBeNull();
  expect(readFileSync(join(root, "a.js"), "utf8"))
    .toBe('const x = el.$$("div") + "$&";\nconst y = foo;\n');

  const r2 = runWriteTool(root, "multi_edit", {
    path: "a.js",
    edits: [{ old: "const y = foo;", new: "const y = $$ + $& + $';" }],
  });
  expect(r2).not.toBeNull();
  expect(readFileSync(join(root, "a.js"), "utf8"))
    .toBe('const x = el.$$("div") + "$&";\nconst y = $$ + $& + $\';\n');
});

test("acceptance: 计划目标变更后验收项重新绑定作用域，不再静默消失", () => {
  const s: Record<string, unknown> = {
    acceptance: { scope: "old goal", criteria: [{ id: "a1", text: "检查", status: "pending" }] },
  };
  expect(acceptanceCriteria(s, "new goal")).toEqual([]);
  expect(syncAcceptanceScope(s, "new goal")).toBe(true);
  expect(syncAcceptanceScope(s, "new goal")).toBe(false);
  expect(acceptanceCriteria(s, "new goal").map((c) => c["id"])).toEqual(["a1"]);
});

test("context: keepFromByTokens 的发起 assistant 恰在 cut 时不再拆散工具调用/结果", () => {
  const toolMsg = { role: "user", content: TOOL_MSG_PREFIX + "result" };
  const msgs: Array<Record<string, unknown>> = [
    { role: "assistant", content: "调用工具", tool_calls: [{ id: "1" }] },
  ];
  for (let i = 0; i < 10; i += 1) msgs.push({ ...toolMsg, content: TOOL_MSG_PREFIX + `result ${i}` });
  const keepFrom = keepFromByTokens(msgs, 0, 10, 0.05, 1);
  expect(keepFrom).toBe(0);
});

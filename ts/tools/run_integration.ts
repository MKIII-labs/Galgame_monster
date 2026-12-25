/**
 * 集成脚本批量运行器。
 *
 * - 默认跑全部 `tests/integration/*.ts`；`--smoke` 只跑「纯本地、无模型 / 无外网」的冒烟子集（CI 用）。
 * - 每个脚本单独超时，失败后重跑一次（串行整轮偶发端口 / 资源竞争，单跑通常通过）。
 * - 任何脚本最终失败时以非 0 退出，并打印该脚本最后 40 行输出。
 *
 * 用法（ts/ 目录）：
 *   bun run tools/run_integration.ts --smoke
 *   bun run tools/run_integration.ts
 *   bun run tools/run_integration.ts tasks-api notes-anno
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

/** CI 冒烟子集：只依赖本地临时目录与内置 SQLite，不调模型、不联网、不需要外部工具。 */
const SMOKE = new Set([
  "activity-api",
  "activity-persistence",
  "agenda-api",
  "anno-api",
  "ask-flow",
  "ask-recover-flow",
  "backup-api",
  "calendar-api",
  "changes-api",
  "context-api",
  "review-api",
  "events-flow",
  "gateway-routing",
  "git-write",
  "ide-complete",
  "ide-review",
  "ide-tools",
  "kb-api",
  "knowledge-search-api",
  "lsp-stub",
  "memory-api",
  "misc-api",
  "notes-anno",
  "notes-history",
  "sandbox-api",
  "sandbox-pick-api",
  "session-export",
  "settings-api",
  "settings-atomic",
  "share-api",
  "storage-api",
  "tasks-api",
  "thread-flow",
  "tool-groups",
  "write-flow",
  "work-api",
  "work-tasks",
  "workflow-api",
]);

const args = process.argv.slice(2);
const smoke = args.includes("--smoke");
const timeoutArg = args.find((a) => a.startsWith("--timeout="));
const timeoutSec = timeoutArg ? Number(timeoutArg.slice("--timeout=".length)) : 180;
const picked = args.filter((a) => !a.startsWith("--"));
const tsDir = join(import.meta.dir, "..");
const intDir = join(tsDir, "tests", "integration");

let names = readdirSync(intDir).filter((n) => n.endsWith(".ts")).sort();
if (picked.length) {
  const want = new Set(picked.map((p) => (p.endsWith(".ts") ? p : p + ".ts")));
  names = names.filter((n) => want.has(n));
} else if (smoke) {
  names = names.filter((n) => SMOKE.has(n.replace(/\.ts$/, "")));
}
if (!names.length) {
  console.error("没有匹配的集成脚本");
  process.exit(1);
}

async function runOnce(name: string): Promise<boolean> {
  const proc = Bun.spawn(["bun", "run", join(intDir, name)], {
    cwd: tsDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }, Math.max(10, timeoutSec) * 1000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) {
    console.log(`\n--- ${name} 输出（exit ${code}）---`);
    console.log((out + err).split(/\r?\n/).slice(-40).join("\n"));
  }
  return code === 0;
}

const failed: string[] = [];
for (const [i, name] of names.entries()) {
  process.stdout.write(`[${i + 1}/${names.length}] ${name} ... `);
  let ok = await runOnce(name);
  if (!ok) {
    process.stdout.write("重试 ... ");
    ok = await runOnce(name);
  }
  console.log(ok ? "ok" : "FAIL");
  if (!ok) failed.push(name);
}

console.log(`\n${names.length - failed.length}/${names.length} 通过`);
if (failed.length) {
  console.log("失败：" + failed.join(", "));
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const name of failed) {
      console.log(`::error title=集成冒烟 ${name}::${name} 未通过（同一步骤日志里有完整输出）`);
    }
  }
  process.exit(1);
}

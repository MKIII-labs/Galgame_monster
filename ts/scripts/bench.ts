/**
 * 基准评测 CLI（对齐 3.5.2 的 scripts/bench.py）：
 *
 *   bun run scripts/bench.ts dry-run
 *   bun run scripts/bench.ts run --base-url http://127.0.0.1:8080 --token <TOKEN>
 *   bun run scripts/bench.ts run --only bug_fix --repeat 1 --out eval/runs/smoke
 *
 * run 模式要求应用已在运行，并且模型 / 密钥已配置。每道题会：
 * 复制夹具到临时沙箱 → 新建会话（带 sandbox + agent_enabled）→ 发 prompt →
 * 等流结束 → 拉会话消息统计工具调用 → 按 expect 检查产物。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkSandbox, loadTasks, repoRoot, validateTasks,
} from "../apps/server/src/domain/bench.ts";

type Dict = Record<string, unknown>;

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const cmd = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "dry-run";
const only = arg("--only", "");
const repeat = Math.max(1, Number(arg("--repeat", "1")) || 1);
const baseUrl = (arg("--base-url") || process.env["GM_BASE_URL"] || "").replace(/\/+$/, "");
const token = arg("--token") || process.env["GM_TOKEN"] || "";
const outDir = resolve(repoRoot(), arg("--out", "eval/runs/" + new Date().toISOString().slice(0, 10)));

function headers(): Dict {
  const h: Dict = { "Content-Type": "application/json" };
  if (token) h["X-Auth-Token"] = token;
  return h;
}

async function post(path: string, body: Dict, timeoutMs = 30000): Promise<Dict> {
  const res = await fetch(baseUrl + path, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as Dict;
  } catch {
    return { ok: false, error: text.slice(0, 300) };
  }
}

function toolNames(messages: unknown[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const row = m as Dict;
    const tools = row["tools"];
    if (Array.isArray(tools)) {
      for (const t of tools) {
        if (t && typeof t === "object" && !Array.isArray(t)) {
          const name = String((t as Dict)["tool"] ?? "").trim();
          if (name) out.push(name);
        }
      }
    }
  }
  return out;
}

async function runOne(task: ReturnType<typeof loadTasks>[number], idx: number): Promise<Dict> {
  const work = mkdtempSync(join(tmpdir(), "gm-bench-"));
  const sandbox = join(work, "sandbox");
  cpSync(task.fixture, sandbox, { recursive: true });
  const started = Date.now();
  try {
    const created = await post("/api/session/new", {
      title: `bench-${task.id}-${idx}`,
      sandbox,
      agent_enabled: true,
    });
    const sessions = Array.isArray(created["sessions"]) ? created["sessions"] : [];
    const sid = String((sessions[0] as Dict)?.["id"] ?? "");
    if (!created["ok"] || !sid) {
      return { id: task.id, run: idx, ok: false, error: "新建会话失败：" + String(created["error"] ?? "") };
    }
    const res = await fetch(baseUrl + "/api/chat", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ session_id: sid, content: task.prompt }),
      signal: AbortSignal.timeout(task.timeout * 1000),
    });
    const raw = await res.text();
    const done = raw.split(/\r?\n/).some((line) => line.includes('"type":"done"'));
    const msgs = await post("/api/session/messages", { session_id: sid, limit: 200 }, 30000);
    const calls = toolNames(Array.isArray(msgs["messages"]) ? msgs["messages"] as unknown[] : []);
    const checked = checkSandbox(task, sandbox, calls);
    return {
      id: task.id, run: idx, ok: checked.ok && done,
      ms: Date.now() - started, tools: calls,
      checks: checked.checks,
      ...(done ? {} : { error: "流未正常结束" }),
    };
  } catch (e) {
    return { id: task.id, run: idx, ok: false, ms: Date.now() - started, error: (e as Error).message };
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

async function main(): Promise<void> {
  const tasks = loadTasks();
  if (cmd === "dry-run") {
    const errs = validateTasks(tasks);
    for (const t of tasks) {
      console.log(`- ${t.id.padEnd(18)} ${t.kind.padEnd(6)} fixture=${existsSync(t.fixture) ? "ok" : "MISSING"}`);
    }
    if (errs.length) {
      console.log("\nFAIL: " + errs.join("；"));
      process.exit(1);
    }
    console.log(`\nPASS: ${tasks.length} 个任务可运行（bench + coding）`);
    return;
  }
  if (cmd !== "run") {
    console.log("用法：bun run scripts/bench.ts dry-run | run --base-url <URL> [--token T] [--only id] [--repeat N] [--out dir]");
    process.exit(2);
  }
  if (!baseUrl) {
    console.log("run 模式需要 --base-url（或 GM_BASE_URL），例如 http://127.0.0.1:8080");
    process.exit(2);
  }
  const picked = only ? tasks.filter((t) => t.id === only) : tasks;
  if (!picked.length) {
    console.log("没有匹配的任务：" + only);
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  const rows: Dict[] = [];
  for (const task of picked) {
    for (let i = 1; i <= repeat; i += 1) {
      const row = await runOne(task, i);
      rows.push(row);
      console.log(`${row["ok"] ? "✓" : "✗"} ${task.id} #${i}  ${row["ms"] ?? 0}ms`
        + (row["error"] ? "  " + String(row["error"]) : ""));
    }
  }
  writeFileSync(join(outDir, "result.json"), JSON.stringify({ at: new Date().toISOString(), rows }, null, 2), "utf8");
  const pass = rows.filter((r) => r["ok"]).length;
  console.log(`\n${pass}/${rows.length} 通过，结果写入 ${join(outDir, "result.json")}`);
  process.exit(pass === rows.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});

/**
 * 工作台（模板 / 专注 / 统计 / 快速添加）验证。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/work-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "work-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-work-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ chat_context_limit: 128000 }), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function fmt(ts: unknown): string {
  const d = new Date(Number(ts) * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 模板 ----
  const empty = await post(base, "/api/work/templates", { op: "list" });
  check("模板初始为空", empty["ok"] === true
    && ((empty["templates"] as unknown[]) ?? []).length === 0, JSON.stringify(empty));

  const saved = await post(base, "/api/work/templates", {
    op: "save", name: "周会", title: "开周会",
    steps: ["甲", { title: "丙", tool: "calendar.list", args: { a: 1 } }, "  "],
    tags: ["工作", "固定"], priority: 9, estimate_min: 30,
  });
  const tpl = (saved["template"] ?? {}) as Dict;
  const tid = String(tpl["id"] ?? "");
  const steps = (tpl["steps"] as Dict[]) ?? [];
  check("保存模板", saved["ok"] === true && tid.startsWith("t_")
    && tpl["name"] === "周会" && tpl["title"] === "开周会"
    && tpl["tags"] === "工作,固定" && tpl["priority"] === 3
    && tpl["estimate_min"] === 30 && steps.length === 2
    && steps[0]?.["title"] === "甲"
    && steps[1]?.["tool"] === "calendar.list"
    && JSON.stringify(steps[1]?.["args"]) === JSON.stringify({ a: 1 }),
    JSON.stringify(tpl));

  const updated = await post(base, "/api/work/templates", {
    op: "save", id: tid, name: "周会2", title: "开周会2", steps: [],
  });
  check("更新模板", updated["ok"] === true
    && (updated["template"] as Dict)?.["id"] === tid
    && (updated["template"] as Dict)?.["name"] === "周会2"
    && ((updated["template"] as Dict)?.["steps"] as Dict[])[0]?.["title"] === "执行任务",
    JSON.stringify(updated));

  const badTpl = await post(base, "/api/work/templates", {
    op: "save", name: " ", title: "x",
  });
  check("模板缺名称 400", badTpl["__status"] === 400
    && badTpl["error"] === "模板名称与任务标题不能为空", JSON.stringify(badTpl));

  const delTpl = await post(base, "/api/work/templates", { op: "delete", id: tid });
  check("删除模板", delTpl["ok"] === true, JSON.stringify(delTpl));
  const delTpl2 = await post(base, "/api/work/templates", { op: "delete", id: tid });
  check("重复删除模板", delTpl2["ok"] === false, JSON.stringify(delTpl2));
  const tplBadOp = await post(base, "/api/work/templates", { op: "nope" });
  check("模板未知操作 400", tplBadOp["__status"] === 400, JSON.stringify(tplBadOp));

  // ---- 专注 ----
  const now = Date.now() / 1000;
  const focus1 = await post(base, "/api/work/focus", {
    op: "add", title: "写周报", start_at: now - 1500, end_at: now, minutes: 0,
  });
  const f1 = (focus1["session"] ?? {}) as Dict;
  check("记录专注（自动算时长）", focus1["ok"] === true && f1["minutes"] === 25
    && f1["kind"] === "focus" && String(f1["id"]).startsWith("f_"), JSON.stringify(f1));

  const focus2 = await post(base, "/api/work/focus", {
    op: "add", title: "休息", minutes: 30, kind: "break",
  });
  check("记录休息", focus2["ok"] === true
    && (focus2["session"] as Dict)?.["kind"] === "break"
    && (focus2["session"] as Dict)?.["minutes"] === 30, JSON.stringify(focus2));

  const focusBad = await post(base, "/api/work/focus", {
    op: "add", start_at: now, end_at: now, minutes: 0,
  });
  check("零时长 400", focusBad["__status"] === 400
    && focusBad["error"] === "专注时长必须大于 0 分钟", JSON.stringify(focusBad));

  const focusList = await post(base, "/api/work/focus", { op: "list" });
  const sessions = (focusList["sessions"] as Dict[]) ?? [];
  check("专注列表", focusList["ok"] === true && sessions.length === 2
    && Number(sessions[0]?.["start_at"]) >= Number(sessions[1]?.["start_at"]),
    JSON.stringify(sessions.map((s) => s["title"])));

  const focusBadOp = await post(base, "/api/work/focus", { op: "nope" });
  check("专注未知操作 400", focusBadOp["__status"] === 400, JSON.stringify(focusBadOp));

  // ---- 统计 ----
  const stats = await post(base, "/api/work/stats", { days: 7 });
  const st = (stats["stats"] ?? {}) as Dict;
  check("周报统计", stats["ok"] === true && st["days"] === 7
    && ((st["done_by_day"] as unknown[]) ?? []).length === 7
    && ((st["created_by_day"] as unknown[]) ?? []).length === 7
    && ((st["focus_by_day"] as unknown[]) ?? []).length === 7
    && st["focus_minutes"] === 25 && st["focus_sessions"] === 1
    && st["overdue"] === 0 && JSON.stringify(st["status_count"]) === "{}",
    JSON.stringify({ days: st["days"], fm: st["focus_minutes"], fs: st["focus_sessions"] }));

  // ---- 快速添加 ----
  const quick = await post(base, "/api/work/quick_add", { text: "明天 10 点 开会" });
  const ev = (quick["event"] ?? {}) as Dict;
  const tomorrow = new Date(Date.now() + 86400 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const want = `${tomorrow.getFullYear()}-${p(tomorrow.getMonth() + 1)}-${p(tomorrow.getDate())} 10:00`;
  check("快速添加日程", quick["ok"] === true && ev["title"] === "开会"
    && fmt(ev["start_at"]) === want && Number(ev["remind_before"]) === 600,
    JSON.stringify({ got: fmt(ev["start_at"]), want }));

  const quickBad = await post(base, "/api/work/quick_add", { text: "随便说说" });
  check("快速添加识别失败 400", quickBad["__status"] === 400
    && String(quickBad["error"]).startsWith("没识别出时间"), JSON.stringify(quickBad));

  if (failures.length) {
    console.log("FAIL work-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   work-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});

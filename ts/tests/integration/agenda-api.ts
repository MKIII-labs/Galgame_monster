/**
 * 统一议程只读 API 验证（P3-1 第一阶段）：日历事件 / 任务截止 / 独立提醒合并、去重与兜底。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/agenda-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "agenda-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-agenda-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
  reminders_enabled: false,
  reminder_system_enabled: false,
}), "utf8");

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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const now = Date.now() / 1000;
  const baseAt = Math.ceil((now + 3600) / 60) * 60;

  // 1) 普通日历事件
  const ev = await post(base, "/api/calendar/events", {
    op: "create", title: "例会", start_at: baseAt, end_at: baseAt + 3600,
  });
  check("创建日历事件", ev["ok"] === true, JSON.stringify(ev).slice(0, 200));

  // 2) 有截止时间的任务（应同步成 source=task 的截止日程）
  const t1 = await post(base, "/api/work/tasks", {
    op: "create", title: "写报告", due_at: baseAt + 7200, session_id: "s_agenda",
  });
  const task1 = (t1["task"] ?? {}) as Dict;
  check("创建任务并同步截止日程", t1["ok"] === true && Boolean(task1["id"])
    && Boolean((task1["meta"] as Dict | undefined)?.["event_id"]), JSON.stringify(t1).slice(0, 300));

  // 3) 独立提醒（tasks.json）
  const rem = await post(base, "/api/tasks", {
    op: "add", session_id: "s_agenda", at: baseAt + 10800, text: "交电费",
  });
  check("创建独立提醒", rem["ok"] === true && Boolean(rem["task"]), JSON.stringify(rem).slice(0, 200));

  // 4) 旧提醒（会镜像成 legacy_reminder 事件，同时从 tasks.json 移除）
  const legacy = await post(base, "/api/tasks", {
    op: "add_reminder", session_id: "s_agenda", at: baseAt + 14400, text: "旧提醒镜像",
  });
  check("创建旧提醒镜像事件", legacy["ok"] === true && Boolean(legacy["event"]),
    JSON.stringify(legacy).slice(0, 200));

  // 5) 有截止时间但截止日程被删掉的任务（应由 taskEngine 兜底补进议程）
  const t2 = await post(base, "/api/work/tasks", {
    op: "create", title: "缺日程任务", due_at: baseAt + 18000, session_id: "s_agenda",
  });
  const task2 = (t2["task"] ?? {}) as Dict;
  const ev2 = String(((task2["meta"] as Dict | undefined)?.["event_id"]) ?? "");
  if (ev2) {
    await post(base, "/api/calendar/events", { op: "delete", id: ev2 });
  }

  const agenda = await post(base, "/api/agenda", {
    start_at: baseAt - 3600, end_at: baseAt + 86400,
  });
  const items = (agenda["items"] as Dict[]) ?? [];
  const counts = (agenda["counts"] as Dict) ?? {};
  check("议程汇总", agenda["ok"] === true && items.length === 5
    && counts["event"] === 1 && counts["reminder"] === 2 && counts["task_due"] === 2
    && agenda["total"] === 5,
    JSON.stringify({ counts, total: agenda["total"], types: items.map((x) => x["type"]) }));

  const byTitle = (title: string): Dict[] => items.filter((x) => String(x["title"]).includes(title));
  check("事件/任务截止/提醒按时间排序", items.length === 5
    && items.every((x, i) => i === 0
      || Number(items[i - 1]["occurrence_at"]) <= Number(x["occurrence_at"])),
    JSON.stringify(items.map((x) => [x["type"], x["occurrence_at"]])));

  const taskItem = byTitle("写报告");
  check("任务截止日程归类为 task_due 且不重复",
    taskItem.length === 1 && taskItem[0]["type"] === "task_due"
    && taskItem[0]["source"] === "task" && taskItem[0]["source_id"] === task1["id"],
    JSON.stringify(taskItem));

  const standalone = byTitle("交电费");
  check("独立提醒归类为 reminder", standalone.length === 1
    && standalone[0]["type"] === "reminder" && standalone[0]["source"] === "reminder"
    && standalone[0]["source_id"] === (rem["task"] as Dict)?.["id"],
    JSON.stringify(standalone));

  const legacyItem = byTitle("旧提醒镜像");
  check("旧提醒镜像不重复且来源保留", legacyItem.length === 1
    && legacyItem[0]["type"] === "reminder"
    && legacyItem[0]["source"] === "legacy_reminder",
    JSON.stringify(legacyItem));

  const fallback = byTitle("缺日程任务");
  check("缺失截止日程的任务由 taskEngine 兜底",
    fallback.length === 1 && fallback[0]["type"] === "task_due"
    && fallback[0]["source"] === "task" && fallback[0]["source_id"] === task2["id"]
    && fallback[0]["readonly"] === true, JSON.stringify(fallback));

  const badRange = await post(base, "/api/agenda", {
    start_at: baseAt + 7200, end_at: baseAt,
  });
  check("非法时间范围返回 400", badRange["ok"] === false && badRange["__status"] === 400,
    JSON.stringify(badRange));

  const tooWide = await post(base, "/api/agenda", {
    start_at: baseAt, end_at: baseAt + 400 * 86400,
  });
  check("超长范围返回 400", tooWide["ok"] === false && tooWide["__status"] === 400,
    JSON.stringify(tooWide));

  if (failures.length) {
    console.log("FAIL agenda-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   agenda-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try { proc.kill(); } catch { /* ignore */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});

/**
 * 提醒任务接口验证（TS 单侧）：列表 / 新增校验 / 启停 / 删除。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/tasks-api.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "tasks-token";
const SID = "s_tasks";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-tasks-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  reminders_enabled: true,
  reminder_inapp_enabled: true,
  reminder_system_enabled: false,
}, null, 2));
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: SID, order: [SID], deleted: [], saved_at: 1,
}));
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), JSON.stringify({
  saved_at: 1,
  session: {
    id: SID, title: "提醒", updated_at: 1, messages: [],
    use_memory: false, use_profile: false, scene: "general",
    sandbox: tmpRoot, agent_enabled: false, approval_mode: "full",
  },
}));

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

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function localStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    + ` ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const list0 = await post(base, "/api/tasks", { op: "list" });
  check("初始任务列表", list0["ok"] === true
    && (list0["tasks"] as Dict[]).length === 0
    && typeof list0["system_notify"] === "boolean", JSON.stringify(list0));

  const noSid = await post(base, "/api/tasks", { op: "add", at: "2026-12-01 10:00" });
  check("缺少 session_id", noSid["__status"] === 400
    && noSid["error"] === "缺少 session_id", JSON.stringify(noSid));

  const badKind = await post(base, "/api/tasks", {
    op: "add", session_id: SID, kind: "chat", at: "2026-12-01 10:00",
  });
  check("未知任务类型", badKind["__status"] === 400
    && badKind["error"] === "未知任务类型", JSON.stringify(badKind));

  const badTime = await post(base, "/api/tasks", {
    op: "add", session_id: SID, at: "明天",
  });
  check("时间格式无法识别", badTime["__status"] === 400
    && badTime["error"] === "时间格式无法识别", JSON.stringify(badTime));

  // 注意：Python 只拒绝「epoch <= 0」的时间；2020 年的过去时间仍可添加，
  // 由调度器在触发时按 STALE_AFTER 作废。
  const past = await post(base, "/api/tasks", {
    op: "add", session_id: SID, at: "1960-01-01 00:00",
  });
  check("时间已过去", past["__status"] === 400
    && past["error"] === "时间已过去", JSON.stringify(past));
  const pastPositive = await post(base, "/api/tasks", {
    op: "add", session_id: SID, at: "2020-01-01 00:00",
  });
  check("1970 后的过去时间也拒绝", pastPositive["__status"] === 400
    && pastPositive["error"] === "时间已过去", JSON.stringify(pastPositive));

  const at = localStamp(new Date(Date.now() + 3600_000));
  const added = await post(base, "/api/tasks", {
    op: "add", session_id: SID, at, text: "喝水",
  });
  const task = (added["task"] as Dict) ?? {};
  check("新增提醒", added["ok"] === true && String(task["id"]).startsWith("t_")
    && task["title"] === "提醒：喝水" && task["enabled"] === true
    && task["kind"] === "reminder" && Number(task["created_at"]) > 0,
  JSON.stringify(added).slice(0, 300));

  const list1 = await post(base, "/api/tasks", { op: "list" });
  check("列表包含新任务", (list1["tasks"] as Dict[]).length === 1, JSON.stringify(list1));

  const stored = JSON.parse(readFileSync(resolve(dataDir, "tasks.json"), "utf8")) as {
    items: Dict[];
  };
  check("落盘 tasks.json", stored.items.length === 1
    && stored.items[0]["id"] === task["id"], JSON.stringify(stored));

  const off = await post(base, "/api/tasks", {
    op: "toggle", id: task["id"], enabled: false,
  });
  check("关闭提醒", off["ok"] === true && (off["task"] as Dict)?.["enabled"] === false,
    JSON.stringify(off));
  const on = await post(base, "/api/tasks", {
    op: "toggle", id: task["id"], enabled: true,
  });
  check("重新开启", on["ok"] === true && (on["task"] as Dict)?.["enabled"] === true,
    JSON.stringify(on));

  const toggleMissing = await post(base, "/api/tasks", {
    op: "toggle", id: "t_nope", enabled: true,
  });
  check("切换不存在的任务", toggleMissing["ok"] === false
    && toggleMissing["task"] === null, JSON.stringify(toggleMissing));

  const removed = await post(base, "/api/tasks", { op: "delete", id: task["id"] });
  check("删除提醒", removed["ok"] === true, JSON.stringify(removed));
  const removedAgain = await post(base, "/api/tasks", { op: "delete", id: task["id"] });
  check("重复删除返回 false", removedAgain["ok"] === false, JSON.stringify(removedAgain));

  // 设置页「添加提醒」：注册系统任务 + 并入工作台日程，且不重复留在 tasks.json
  const reminderAt = localStamp(new Date(Date.now() + 7200_000));
  const legacy = await post(base, "/api/tasks", {
    op: "add_reminder", session_id: SID, at: reminderAt, text: "开会",
  });
  const legacyEvent = (legacy["event"] as Dict) ?? {};
  check("新增提醒并入日程", legacy["ok"] === true
    && String(legacy["task_id"]).startsWith("t_")
    && legacyEvent["source"] === "legacy_reminder"
    && legacyEvent["source_id"] === legacy["task_id"], JSON.stringify(legacy).slice(0, 300));
  const listAfterLegacy = await post(base, "/api/tasks", { op: "list" });
  check("并库后不在任务列表", (listAfterLegacy["tasks"] as Dict[]).length === 0,
    JSON.stringify(listAfterLegacy));

  const unknown = await post(base, "/api/tasks", { op: "nope" });
  check("未知操作 400", unknown["__status"] === 400
    && unknown["error"] === "未知操作", JSON.stringify(unknown));

  if (failures.length) {
    console.log("FAIL tasks-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   tasks-api");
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

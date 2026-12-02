/**
 * 工作流接口验证（TS 单侧）：CRUD / 手动运行 / 能力动作 / 建任务 / 事件触发 / 定时 next_run。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/workflow-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "workflow-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-workflow-api-"));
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

async function waitRun(
  base: string,
  wid: string,
  pred: (runs: Dict[]) => boolean,
  timeoutMs = 10_000,
): Promise<Dict[]> {
  const deadline = Date.now() + timeoutMs;
  let last: Dict[] = [];
  while (Date.now() < deadline) {
    const res = await post(base, "/api/work/workflows", { op: "runs", id: wid, limit: 20 });
    last = (res["runs"] as Dict[]) ?? [];
    if (pred(last)) return last;
    await Bun.sleep(60);
  }
  return last;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const empty = await post(base, "/api/work/workflows", { op: "list" });
  check("初始为空", empty["ok"] === true
    && ((empty["workflows"] as unknown[]) ?? []).length === 0
    && JSON.stringify(empty["events"]) === JSON.stringify(["task.done", "calendar.due"]),
    JSON.stringify(empty));

  // ---- 校验 ----
  const noName = await post(base, "/api/work/workflows", {
    op: "create", name: " ", actions: [{ type: "notify" }],
  });
  check("缺名称 400", noName["__status"] === 400
    && noName["error"] === "工作流名称不能为空", JSON.stringify(noName));

  const noActions = await post(base, "/api/work/workflows", { op: "create", name: "空动作" });
  check("没有动作 400", noActions["__status"] === 400
    && noActions["error"] === "至少添加一个动作", JSON.stringify(noActions));

  const badAction = await post(base, "/api/work/workflows", {
    op: "create", name: "坏动作", actions: [{ type: "nope" }],
  });
  check("不支持的动作 400", badAction["__status"] === 400
    && badAction["error"] === "不支持的动作：nope", JSON.stringify(badAction));

  const badTrigger = await post(base, "/api/work/workflows", {
    op: "create", name: "坏触发", trigger_type: "cron", actions: [{ type: "notify" }],
  });
  check("不支持触发方式 400", badTrigger["__status"] === 400
    && badTrigger["error"] === "不支持的触发方式：cron", JSON.stringify(badTrigger));

  const badTime = await post(base, "/api/work/workflows", {
    op: "create", name: "坏时间", trigger_type: "time", trigger_at: "25:00",
    actions: [{ type: "notify" }],
  });
  check("定时格式 400", badTime["__status"] === 400
    && badTime["error"] === "定时触发需要 HH:MM 形式的时间", JSON.stringify(badTime));

  // ---- 创建 / 手动运行 ----
  const made = await post(base, "/api/work/workflows", {
    op: "create", name: "每日提醒",
    actions: [{ type: "notify", args: { title: "{{weekday}} 提醒", text: "记得写{{date}}的日报" } }],
  });
  const wf = (made["workflow"] ?? {}) as Dict;
  const wid = String(wf["id"] ?? "");
  check("创建工作流", made["ok"] === true && wid.startsWith("w_")
    && wf["trigger_type"] === "manual" && wf["enabled"] === true
    && Number(wf["next_run"]) === 0
    && ((wf["actions"] as Dict[]) ?? [])[0]?.["type"] === "notify", JSON.stringify(wf));

  const got = await post(base, "/api/work/workflows", { op: "get", id: wid });
  check("读取工作流", got["ok"] === true && (got["workflow"] as Dict)?.["name"] === "每日提醒",
    JSON.stringify(got));
  const gotMiss = await post(base, "/api/work/workflows", { op: "get", id: "w_nope" });
  check("读取不存在", gotMiss["ok"] === false && gotMiss["error"] === "找不到工作流",
    JSON.stringify(gotMiss));

  const ran = await post(base, "/api/work/workflows", { op: "run", id: wid });
  check("手动运行", ran["ok"] === true && String(ran["run_id"]).startsWith("r_"),
    JSON.stringify(ran));
  const runs = await waitRun(base, wid, (rows) => rows.length === 1 && rows[0]?.["status"] === "done");
  check("运行完成", runs.length === 1 && runs[0]?.["status"] === "done"
    && String(runs[0]?.["detail"]).startsWith("notify：")
    && Number(runs[0]?.["finished_at"]) > 0, JSON.stringify(runs));

  const runMiss = await post(base, "/api/work/workflows", { op: "run", id: "w_nope" });
  check("运行不存在", runMiss["ok"] === false && runMiss["run_id"] === "",
    JSON.stringify(runMiss));

  // ---- 能力动作 ----
  const capWf = await post(base, "/api/work/workflows", {
    op: "create", name: "查日程",
    actions: [{ type: "capability", args: { id: "calendar.list", args: {} } }],
  });
  const capId = String((capWf["workflow"] as Dict)?.["id"] ?? "");
  await post(base, "/api/work/workflows", { op: "run", id: capId });
  const capRuns = await waitRun(base, capId, (rows) => rows.length === 1 && rows[0]?.["status"] === "done");
  check("能力动作", capRuns[0]?.["status"] === "done"
    && String(capRuns[0]?.["detail"]).startsWith("capability[calendar.list]"),
    JSON.stringify(capRuns));

  // ---- 建任务动作 ----
  const taskWf = await post(base, "/api/work/workflows", {
    op: "create", name: "自动建任务",
    actions: [{ type: "task.create", args: { title: "工作流任务", steps: ["第一步"] } }],
  });
  const taskWfId = String((taskWf["workflow"] as Dict)?.["id"] ?? "");
  await post(base, "/api/work/workflows", { op: "run", id: taskWfId });
  const taskRuns = await waitRun(base, taskWfId, (rows) => rows.length === 1 && rows[0]?.["status"] === "done");
  const taskList = await post(base, "/api/work/tasks", { op: "list" });
  const madeTasks = ((taskList["tasks"] as Dict[]) ?? []).filter((t) => t["title"] === "工作流任务");
  check("建任务动作", taskRuns[0]?.["status"] === "done" && madeTasks.length === 1
    && ((madeTasks[0]?.["steps"] as Dict[]) ?? [])[0]?.["title"] === "第一步",
    JSON.stringify({ runs: taskRuns, tasks: madeTasks.map((t) => t["title"]) }));

  // ---- 定时 / 开关 / 更新 ----
  const timed = await post(base, "/api/work/workflows", {
    op: "create", name: "晚间总结", trigger_type: "time", trigger_at: "23:59",
    actions: [{ type: "notify" }],
  });
  const timedWf = (timed["workflow"] ?? {}) as Dict;
  const timedId = String(timedWf["id"] ?? "");
  check("定时任务 next_run", timed["ok"] === true
    && Number(timedWf["next_run"]) > Date.now() / 1000, JSON.stringify(timedWf));

  const toggled = await post(base, "/api/work/workflows", {
    op: "toggle", id: timedId, enabled: false,
  });
  check("停用后清空 next_run", toggled["ok"] === true
    && (toggled["workflow"] as Dict)?.["enabled"] === false
    && Number((toggled["workflow"] as Dict)?.["next_run"]) === 0, JSON.stringify(toggled));

  const updated = await post(base, "/api/work/workflows", {
    op: "update", id: timedId, name: "晚间总结（改）", enabled: true,
  });
  check("更新工作流", updated["ok"] === true
    && (updated["workflow"] as Dict)?.["name"] === "晚间总结（改）"
    && (updated["workflow"] as Dict)?.["enabled"] === true
    && Number((updated["workflow"] as Dict)?.["next_run"]) > 0, JSON.stringify(updated));

  const updBad = await post(base, "/api/work/workflows", {
    op: "update", id: timedId, actions: [],
  });
  check("更新为空动作 400", updBad["__status"] === 400
    && updBad["error"] === "至少添加一个动作", JSON.stringify(updBad));
  const updMiss = await post(base, "/api/work/workflows", {
    op: "update", id: "w_nope", name: "x",
  });
  check("更新不存在", updMiss["ok"] === false && updMiss["error"] === "找不到工作流",
    JSON.stringify(updMiss));
  const updNoId = await post(base, "/api/work/workflows", { op: "update", name: "x" });
  check("更新缺 id 400", updNoId["__status"] === 400, JSON.stringify(updNoId));

  // ---- 事件触发：任务完成 ----
  const evWf = await post(base, "/api/work/workflows", {
    op: "create", name: "任务完成通知", trigger_type: "event", trigger_event: "task.done",
    actions: [{ type: "notify", args: { title: "完成", text: "{{event.title}} {{event.status}}" } }],
  });
  const evId = String((evWf["workflow"] as Dict)?.["id"] ?? "");
  check("事件触发规范化", evWf["ok"] === true
    && (evWf["workflow"] as Dict)?.["trigger_event"] === "task.done", JSON.stringify(evWf));

  const task = await post(base, "/api/work/tasks", {
    op: "create", title: "触发事件的任务", steps: ["手动"],
  });
  const taskId = String((task["task"] as Dict)?.["id"] ?? "");
  await post(base, "/api/work/tasks", { op: "start", id: taskId });
  let detail: Dict = {};
  for (let i = 0; i < 100; i += 1) {
    detail = await post(base, "/api/work/tasks", { op: "get", id: taskId });
    if ((detail["task"] as Dict)?.["status"] === "paused") break;
    await Bun.sleep(50);
  }
  const stepId = String((((detail["task"] as Dict)?.["steps"] as Dict[]) ?? [])[0]?.["id"] ?? "");
  const completed = await post(base, "/api/work/tasks", {
    op: "complete_step", id: taskId, step_id: stepId,
  });
  check("手动完成任务", (completed["task"] as Dict)?.["status"] === "done",
    JSON.stringify(completed));
  const evRuns = await waitRun(base, evId, (rows) => rows.length === 1 && rows[0]?.["status"] === "done");
  check("事件触发工作流", evRuns.length === 1
    && String(evRuns[0]?.["detail"]).startsWith("notify：完成"), JSON.stringify(evRuns));

  // ---- 运行历史 / 删除 ----
  const allRuns = await post(base, "/api/work/workflows", { op: "runs", limit: 3 });
  check("运行历史限制", allRuns["ok"] === true
    && ((allRuns["runs"] as unknown[]) ?? []).length === 3, JSON.stringify(allRuns));

  const del = await post(base, "/api/work/workflows", { op: "delete", id: wid });
  check("删除工作流", del["ok"] === true, JSON.stringify(del));
  const delAgain = await post(base, "/api/work/workflows", { op: "delete", id: wid });
  check("重复删除", delAgain["ok"] === false, JSON.stringify(delAgain));
  const runsAfter = await post(base, "/api/work/workflows", { op: "runs", id: wid });
  check("删除后清运行记录", ((runsAfter["runs"] as unknown[]) ?? []).length === 0,
    JSON.stringify(runsAfter));

  const unknown = await post(base, "/api/work/workflows", { op: "nope" });
  check("未知操作 400", unknown["__status"] === 400, JSON.stringify(unknown));

  if (failures.length) {
    console.log("FAIL workflow-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   workflow-api");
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

/**
 * 工作台任务接口验证（TS 单侧）：任务 CRUD / 步骤 / 执行 / 依赖 / 重复 / 产物 / 能力 / AI 兜底。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/work-tasks.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "work-tasks-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-work-tasks-"));
const dataDir = resolve(tmpRoot, "data");
const sandbox = resolve(tmpRoot, "sandbox");
mkdirSync(dataDir, { recursive: true });
mkdirSync(sandbox, { recursive: true });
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

function taskOf(res: Dict): Dict {
  return (res["task"] ?? {}) as Dict;
}

function stepsOf(task: Dict): Dict[] {
  return (task["steps"] as Dict[]) ?? [];
}

async function waitTask(
  base: string,
  id: string,
  pred: (t: Dict) => boolean,
  timeoutMs = 10_000,
): Promise<Dict> {
  const deadline = Date.now() + timeoutMs;
  let last: Dict = {};
  while (Date.now() < deadline) {
    const res = await post(base, "/api/work/tasks", { op: "get", id });
    last = taskOf(res);
    if (res["ok"] && pred(last)) return last;
    await Bun.sleep(60);
  }
  return last;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const newSession = await post(base, "/api/session/new", { title: "任务测试", sandbox });
  const sessions = (newSession["sessions"] ?? {}) as Dict;
  const sid = String(sessions["current"] ?? "");
  check("创建带沙箱的会话", newSession["ok"] === true && sid.length > 0,
    JSON.stringify(newSession));

  // ---- 能力清单 ----
  const caps = await post(base, "/api/work/caps", {});
  const items = (caps["items"] as Dict[]) ?? [];
  const byId = new Map(items.map((x) => [String(x["id"]), x]));
  check("能力清单", caps["ok"] === true && items.length >= 30
    && byId.get("calendar.create")?.["perm"] === "write"
    && byId.get("task.create")?.["perm"] === "write"
    && byId.get("write_file")?.["perm"] === "write"
    && byId.get("search.web") !== undefined
    && byId.get("stock.list") !== undefined
    && byId.get("memory.search")?.["perm"] === "read",
    JSON.stringify({ n: items.length, ids: [...byId.keys()] }));

  // ---- 创建 ----
  const due = "2030-03-01 09:00";
  const created = await post(base, "/api/work/tasks", {
    op: "create",
    title: "  写周报  ",
    session_id: sid,
    steps: ["收集数据", { title: "写文件", tool: "write_file", args: { path: "out.txt", content: "hello" }, confirmed: true }],
    due_at: due,
    priority: 9,
    tags: ["工作", " 周报"],
    estimate_min: 30,
  });
  const t1 = taskOf(created);
  const t1id = String(t1["id"] ?? "");
  const st1 = stepsOf(t1);
  check("创建任务", created["ok"] === true && t1id.startsWith("k_")
    && t1["title"] === "写周报" && t1["status"] === "pending"
    && t1["priority"] === 3 && t1["tags"] === "工作,周报"
    && t1["estimate_min"] === 30
    && fmt(t1["due_at"]) === due
    && (t1["meta"] as Dict)?.["remind_before"] === 600
    && st1.length === 2 && st1[0]?.["title"] === "收集数据"
    && st1[1]?.["tool"] === "write_file" && st1[1]?.["confirmed"] === true
    && JSON.stringify(t1["progress"]) === JSON.stringify({ total: 2, done: 0, percent: 0 }),
    JSON.stringify(t1));

  const noTitle = await post(base, "/api/work/tasks", { op: "create", title: "  " });
  check("标题为空 400", noTitle["__status"] === 400
    && noTitle["error"] === "任务标题不能为空", JSON.stringify(noTitle));
  const badDue = await post(base, "/api/work/tasks", {
    op: "create", title: "x", due_at: "明天",
  });
  check("截止时间无法识别 400", badDue["__status"] === 400
    && badDue["error"] === "截止时间无法识别", JSON.stringify(badDue));

  // ---- 列表 / 查询 / 详情 ----
  const listed = await post(base, "/api/work/tasks", { op: "list" });
  check("任务列表", listed["ok"] === true && listed["total"] === 1
    && ((listed["tasks"] as Dict[]) ?? []).length === 1, JSON.stringify(listed));

  const searched = await post(base, "/api/work/tasks", { op: "list", query: "周报" });
  check("搜索命中", searched["total"] === 1, JSON.stringify(searched));
  const searched2 = await post(base, "/api/work/tasks", { op: "list", query: "不存在" });
  check("搜索未命中", searched2["total"] === 0, JSON.stringify(searched2));
  const byTag = await post(base, "/api/work/tasks", { op: "list", tag: "工作" });
  check("标签过滤", byTag["total"] === 1, JSON.stringify(byTag));

  const got = await post(base, "/api/work/tasks", { op: "get", id: t1id });
  check("任务详情", got["ok"] === true && taskOf(got)["id"] === t1id, JSON.stringify(got));
  const miss = await post(base, "/api/work/tasks", { op: "get", id: "k_nope" });
  check("任务不存在", miss["ok"] === false && miss["error"] === "找不到任务",
    JSON.stringify(miss));

  // ---- 更新 ----
  const upd = await post(base, "/api/work/tasks", {
    op: "update", id: t1id, title: "写周报（改）", priority: 1, due_at: "",
  });
  const ut = taskOf(upd);
  check("更新任务", upd["ok"] === true && ut["title"] === "写周报（改）"
    && ut["priority"] === 1 && Number(ut["due_at"]) === 0, JSON.stringify(ut));
  const updMiss = await post(base, "/api/work/tasks", { op: "update", id: "k_nope", title: "x" });
  check("更新不存在", updMiss["ok"] === false, JSON.stringify(updMiss));

  // ---- 步骤编辑 ----
  const added = await post(base, "/api/work/tasks", {
    op: "add_step", id: t1id, title: "检查", tool: "read_file",
    args: '{"path":"out.txt"}', position: 1,
  });
  let steps = stepsOf(taskOf(added));
  check("插入步骤", added["ok"] === true && steps.length === 3
    && steps[1]?.["title"] === "检查" && steps[1]?.["tool"] === "read_file",
    JSON.stringify(steps.map((s) => s["title"])));

  const stepId = String(steps[1]?.["id"] ?? "");
  const updStep = await post(base, "/api/work/tasks", {
    op: "update_step", id: t1id, step_id: stepId, title: "检查结果",
  });
  check("改步骤标题", stepsOf(taskOf(updStep))[1]?.["title"] === "检查结果",
    JSON.stringify(stepsOf(taskOf(updStep))[1]));

  const moved = await post(base, "/api/work/tasks", {
    op: "move_step", id: t1id, step_id: stepId, delta: -1,
  });
  check("上移步骤", stepsOf(taskOf(moved))[0]?.["id"] === stepId,
    JSON.stringify(stepsOf(taskOf(moved)).map((s) => s["title"])));

  const delStep = await post(base, "/api/work/tasks", {
    op: "delete_step", id: t1id, step_id: stepId,
  });
  check("删除步骤", delStep["ok"] === true && stepsOf(taskOf(delStep)).length === 2,
    JSON.stringify(delStep));

  const badTool = await post(base, "/api/work/tasks", {
    op: "add_step", id: t1id, title: "x", tool: "nope.tool",
  });
  check("未知能力 400", badTool["__status"] === 400
    && badTool["error"] === "未知能力：nope.tool", JSON.stringify(badTool));

  // ---- 依赖 ----
  const depMissing = await post(base, "/api/work/tasks", {
    op: "create", title: "依赖缺失", depends_on: "k_nope",
  });
  check("前置不存在 400", depMissing["__status"] === 400
    && String(depMissing["error"]).startsWith("前置任务不存在"), JSON.stringify(depMissing));

  const taskA = await post(base, "/api/work/tasks", {
    op: "create", title: "任务A", steps: ["手动完成"],
  });
  const taskB = await post(base, "/api/work/tasks", {
    op: "create", title: "任务B", steps: ["手动完成"], depends_on: String(taskOf(taskA)["id"]),
  });
  const idA = String(taskOf(taskA)["id"]);
  const idB = String(taskOf(taskB)["id"]);
  const cycle = await post(base, "/api/work/tasks", {
    op: "update", id: idA, depends_on: idB,
  });
  check("依赖成环 400", cycle["__status"] === 400
    && String(cycle["error"]).includes("形成环"), JSON.stringify(cycle));

  const blockedStart = await post(base, "/api/work/tasks", { op: "start", id: idB });
  check("前置未完成不能开始", blockedStart["__status"] === 400
    && String(blockedStart["error"]).startsWith("前置任务未完成"), JSON.stringify(blockedStart));

  // ---- 手动步骤 ----
  const startedA = await post(base, "/api/work/tasks", { op: "start", id: idA });
  check("开始手动任务", startedA["ok"] === true, JSON.stringify(startedA));
  const pausedA = await waitTask(base, idA, (t) => t["status"] === "paused");
  check("无工具步骤自动暂停", pausedA["status"] === "paused", JSON.stringify(pausedA));
  const stepA = String(stepsOf(pausedA)[0]?.["id"] ?? "");
  const doneStep = await post(base, "/api/work/tasks", {
    op: "complete_step", id: idA, step_id: stepA,
  });
  check("勾选步骤后完成", taskOf(doneStep)["status"] === "done"
    && (taskOf(doneStep)["progress"] as Dict)?.["done"] === 1, JSON.stringify(doneStep));

  const startB = await post(base, "/api/work/tasks", { op: "start", id: idB });
  check("前置完成后可开始", startB["ok"] === true && String(startB["error"] ?? "") === "",
    JSON.stringify(startB));
  await post(base, "/api/work/tasks", { op: "cancel", id: idB });

  // ---- 自动执行 + 产物 ----
  const autoA = await post(base, "/api/work/tasks", {
    op: "create", title: "写文件任务", session_id: sid, auto_start: true,
    steps: [{ title: "写 out.txt", tool: "write_file", args: { path: "out.txt", content: "hello" }, confirmed: true }],
  });
  const autoAid = String(taskOf(autoA)["id"]);
  const doneAuto = await waitTask(base, autoAid, (t) => t["status"] === "done");
  check("自动执行完成", doneAuto["status"] === "done", JSON.stringify(doneAuto));

  const arts = await post(base, "/api/work/artifacts", { op: "list" });
  const artRows = (arts["artifacts"] as Dict[]) ?? [];
  const art = artRows.find((a) => a["task_id"] === autoAid) ?? {};
  check("产物登记", arts["ok"] === true && artRows.length >= 1
    && art["kind"] === "deliverable" && art["name"] === "out.txt"
    && Number(art["size"]) === 5 && art["task_title"] === "写文件任务",
    JSON.stringify(artRows));

  const preview = await post(base, "/api/work/artifacts", { op: "preview", id: art["id"] });
  const pv = (preview["preview"] ?? {}) as Dict;
  check("产物预览", preview["ok"] === true && pv["kind"] === "text"
    && pv["text"] === "hello" && pv["truncated"] === false, JSON.stringify(preview));

  const artsByTask = await post(base, "/api/work/artifacts", {
    op: "list", task_id: autoAid,
  });
  check("按任务筛产物", ((artsByTask["artifacts"] as unknown[]) ?? []).length === 1,
    JSON.stringify(artsByTask));

  const badPreview = await post(base, "/api/work/artifacts", { op: "preview", id: "a_nope" });
  check("预览不存在 404", badPreview["__status"] === 404, JSON.stringify(badPreview));

  const delArt = await post(base, "/api/work/artifacts", { op: "delete", id: art["id"] });
  check("删除产物记录", delArt["ok"] === true, JSON.stringify(delArt));
  const noArt = await post(base, "/api/work/artifacts", { op: "delete", id: art["id"] });
  check("重复删除产物", noArt["ok"] === false, JSON.stringify(noArt));

  // ---- 写操作确认 ----
  const confirmTask = await post(base, "/api/work/tasks", {
    op: "create", title: "未确认写入", session_id: sid,
    steps: [{ title: "写 blocked.txt", tool: "write_file", args: { path: "blocked.txt", content: "x" } }],
  });
  const ctid = String(taskOf(confirmTask)["id"]);
  await post(base, "/api/work/tasks", { op: "start", id: ctid });
  const blocked = await waitTask(base, ctid, (t) => t["status"] === "paused"
    && stepsOf(t)[0]?.["status"] === "blocked");
  check("写操作先拦下", blocked["status"] === "paused"
    && stepsOf(blocked)[0]?.["status"] === "blocked", JSON.stringify(blocked));

  const cstep = String(stepsOf(blocked)[0]?.["id"] ?? "");
  const confirmed = await post(base, "/api/work/tasks", {
    op: "confirm_step", id: ctid, step_id: cstep,
  });
  check("确认后继续", confirmed["ok"] === true, JSON.stringify(confirmed));
  const doneConfirmed = await waitTask(base, ctid, (t) => t["status"] === "done");
  check("确认后执行完成", doneConfirmed["status"] === "done", JSON.stringify(doneConfirmed));

  // ---- 重复任务 ----
  const repeat = await post(base, "/api/work/tasks", {
    op: "create", title: "每日站会", due_at: "2030-02-01 09:00", repeat_rule: "daily",
    steps: ["开会"],
  });
  const rid = String(taskOf(repeat)["id"]);
  const completed = await post(base, "/api/work/tasks", { op: "complete", id: rid });
  const next = (completed["next"] ?? {}) as Dict;
  check("完成后生成下一次", completed["ok"] === true
    && (completed["task"] as Dict)?.["status"] === "done"
    && next["repeat_rule"] === "daily" && fmt(next["due_at"]) === "2030-02-02 09:00",
    JSON.stringify(completed));
  const completedAgain = await post(base, "/api/work/tasks", { op: "complete", id: rid });
  check("完成幂等", completedAgain["ok"] === true && completedAgain["next"] === null,
    JSON.stringify(completedAgain));

  // ---- 重开 ----
  const reopened = await post(base, "/api/work/tasks", { op: "reopen", id: rid });
  const rt = taskOf(reopened);
  check("重开完成的任务", rt["status"] === "pending"
    && stepsOf(rt)[0]?.["status"] === "pending", JSON.stringify(rt));

  // ---- 批量 / 排序 ----
  const batch = await post(base, "/api/work/tasks", {
    op: "batch", ids: [idA, idB, rid], action: "priority", value: 2,
  });
  check("批量改优先级", batch["ok"] === true
    && ((batch["done"] as string[]) ?? []).length === 3, JSON.stringify(batch));
  const batchBad = await post(base, "/api/work/tasks", {
    op: "batch", ids: [idA], action: "nope",
  });
  check("未知批量操作 400", batchBad["__status"] === 400, JSON.stringify(batchBad));

  const reorder = await post(base, "/api/work/tasks", { op: "reorder", ids: [idB, idA, rid] });
  const ordered = await post(base, "/api/work/tasks", { op: "list" });
  const orderIds = ((ordered["tasks"] as Dict[]) ?? []).map((t) => String(t["id"]));
  check("重排任务", reorder["ok"] === true
    && orderIds.indexOf(idB) >= 0 && orderIds.indexOf(idB) < orderIds.indexOf(idA)
    && orderIds.indexOf(idA) < orderIds.indexOf(rid), JSON.stringify(orderIds));
  const badReorder = await post(base, "/api/work/tasks", { op: "reorder", ids: [] });
  check("重排缺 ids 400", badReorder["__status"] === 400, JSON.stringify(badReorder));

  // ---- 删除 ----
  const delTask = await post(base, "/api/work/tasks", { op: "delete", id: idB });
  check("删除任务", delTask["ok"] === true, JSON.stringify(delTask));
  const afterDel = await post(base, "/api/work/tasks", { op: "get", id: idB });
  check("删除后查不到", afterDel["ok"] === false, JSON.stringify(afterDel));
  const detached = await post(base, "/api/work/tasks", { op: "get", id: idA });
  check("删除后解除依赖", String(taskOf(detached)["depends_on"]) === "",
    JSON.stringify(taskOf(detached)["depends_on"]));

  // ---- 模板创建 ----
  const tpl = await post(base, "/api/work/templates", {
    op: "save", name: "日报", title: "写日报", steps: ["整理", "发送"], tags: "工作", priority: 2,
  });
  const tplId = String((tpl["template"] as Dict)?.["id"] ?? "");
  const fromTpl = await post(base, "/api/work/tasks", {
    op: "create", template_id: tplId,
  });
  check("按模板建任务", fromTpl["ok"] === true
    && taskOf(fromTpl)["title"] === "写日报"
    && stepsOf(taskOf(fromTpl)).length === 2
    && taskOf(fromTpl)["tags"] === "工作", JSON.stringify(fromTpl));
  const tplMiss = await post(base, "/api/work/tasks", {
    op: "create", template_id: "t_nope",
  });
  check("模板不存在 400", tplMiss["__status"] === 400
    && tplMiss["error"] === "模板不存在", JSON.stringify(tplMiss));

  // ---- AI 助手兜底（无密钥）----
  const assistPlan = await post(base, "/api/work/assist", { op: "plan_today" });
  const plan = (assistPlan["plan"] ?? {}) as Dict;
  check("助手计划兜底", assistPlan["ok"] === true && assistPlan["ai"] === false
    && Array.isArray(plan["focus"]) && (plan["focus"] as unknown[]).length >= 1,
    JSON.stringify(assistPlan));

  const assistBd = await post(base, "/api/work/assist", {
    op: "breakdown", title: "准备演讲", intent: "确定主题\n写大纲\n排练",
  });
  check("助手拆解兜底", assistBd["ok"] === true && assistBd["ai"] === false
    && JSON.stringify(assistBd["steps"]) === JSON.stringify(["确定主题", "写大纲", "排练"]),
    JSON.stringify(assistBd));
  const bdNoTitle = await post(base, "/api/work/assist", { op: "breakdown", title: " " });
  check("拆解缺标题", bdNoTitle["ok"] === false && bdNoTitle["error"] === "缺少任务标题",
    JSON.stringify(bdNoTitle));

  const assistReview = await post(base, "/api/work/assist", { op: "review", days: 7 });
  check("助手复盘兜底", assistReview["ok"] === true && assistReview["ai"] === false
    && String(assistReview["markdown"]).includes("进展"), JSON.stringify(assistReview));

  const assistBad = await post(base, "/api/work/assist", { op: "nope" });
  check("助手未知操作 400", assistBad["__status"] === 400, JSON.stringify(assistBad));

  if (failures.length) {
    console.log("FAIL work-tasks");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   work-tasks");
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

/**
 * 标签全链路诊断（任务 / 模板 / 知识库 / 批注）：
 * 覆盖跨时间范围、跨数据量级、跨业务维度、边界与异常输入。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/tags-matrix.ts
 * 本脚本是「诊断」而非硬断言：打印 PASS / ISSUE / INFO，便于形成测试报告。
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "tags-matrix-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-tags-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}
write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: "s_tags", order: ["s_tags"], deleted: [], saved_at: 1 });
write("session_store/s_tags.json", {
  saved_at: 1,
  session: {
    id: "s_tags", title: "标签会话", updated_at: 1, messages: [],
    memory: { nodes: [], edges: [] }, kb_ids: [], use_memory: true,
    use_profile: true, ai_write: true,
  },
});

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

const issues: string[] = [];
const passes: string[] = [];
const infos: string[] = [];

function pass(name: string, detail = ""): void {
  passes.push(name + (detail ? `：${detail}` : ""));
  console.log(`ok    ${name}${detail ? "  " + detail : ""}`);
}
function issue(name: string, detail: string): void {
  issues.push(`${name}：${detail}`);
  console.log(`ISSUE ${name}  ${detail}`);
}
function info(name: string, detail: string): void {
  infos.push(`${name}：${detail}`);
  console.log(`info  ${name}  ${detail}`);
}

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: "s_tags", ...body }),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function tasksOf(res: Dict): Dict[] {
  return (res["tasks"] as Dict[]) ?? [];
}
function tagCountMap(res: Dict): Map<string, number> {
  const stats = (res["stats"] ?? {}) as Dict;
  const rows = (stats["tag_count"] as unknown[]) ?? [];
  const out = new Map<string, number>();
  for (const row of rows) {
    if (Array.isArray(row)) out.set(String(row[0]), Number(row[1]));
  }
  return out;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;
  // 先触发一次任务列表，确保 assistant.db 已建表
  await post(base, "/api/work/tasks", { op: "list" });

  // ---------------- 任务标签：创建与规范化 ----------------
  const created: Record<string, string> = {};
  async function createTask(name: string, tags: unknown): Promise<void> {
    const res = await post(base, "/api/work/tasks", {
      op: "create", title: name, tags, estimate_min: 10,
    });
    if (res["ok"] !== true) throw new Error(`创建任务失败 ${name}: ${JSON.stringify(res)}`);
    created[name] = String((res["task"] as Dict)["id"]);
  }
  await createTask("T1", ["work", "周报"]);
  await createTask("T2", ["homework"]);
  await createTask("T3", ["work,home"]);
  await createTask("T4", ["Work"]);
  await createTask("T5", ["研究", "周报"]);
  await createTask("T6", ["a%b"]);
  await createTask("T7", ["a_b"]);
  await createTask("T8", ["dup", "dup"]);
  await createTask("T9", "  spaced  , tag2 ");
  await createTask("T10", []);
  await createTask("T11", ["x".repeat(5000)]);
  await createTask("T12", ["🎮游戏", "<b>x</b>", "' OR 1=1 --"]);

  const t8 = (await post(base, "/api/work/tasks", { op: "get", id: created["T8"] }))["task"] as Dict;
  const t9 = (await post(base, "/api/work/tasks", { op: "get", id: created["T9"] }))["task"] as Dict;
  const t10 = (await post(base, "/api/work/tasks", { op: "get", id: created["T10"] }))["task"] as Dict;
  const t11 = (await post(base, "/api/work/tasks", { op: "get", id: created["T11"] }))["task"] as Dict;
  if (t8["tags"] === "dup,dup") issue("任务标签重复", `同一任务重复标签未去重：${t8["tags"]}`);
  else pass("任务标签重复", `存储为 ${t8["tags"]}`);
  if (t9["tags"] === "spaced,tag2") pass("字符串标签规范化", t9["tags"] as string);
  else issue("字符串标签规范化", `期望 spaced,tag2，实际 ${t9["tags"]}`);
  if (t10["tags"] === "") pass("空标签", "存为空串");
  else issue("空标签", `期望空串，实际 ${JSON.stringify(t10["tags"])}`);
  if (String(t11["tags"]).length <= 40) pass("超长标签截断", `长度 ${String(t11["tags"]).length}`);
  else issue("超长标签截断", `长度 ${String(t11["tags"]).length}，未限制`);

  // ---------------- 任务标签：筛选语义 ----------------
  async function byTag(tag: unknown): Promise<Dict[]> {
    const res = await post(base, "/api/work/tasks", { op: "list", tag, limit: 500 });
    return tasksOf(res);
  }
  const workRows = await byTag("work");
  const workIds = workRows.map((t) => String(t["id"]));
  if (workIds.includes(created["T2"])) {
    issue("标签筛选子串误命中", `tag=work 命中了 homework（T2）；共 ${workIds.length} 条`);
  } else {
    pass("标签筛选子串", "tag=work 未命中 homework");
  }
  if (workIds.includes(created["T3"])) info("标签筛选逗号标签", "work 与 home 已拆成两个标签，tag=work 精确命中 T3");

  const pctRows = await byTag("%");
  if (pctRows.length >= 10) {
    issue("标签筛选通配符", `tag=% 命中 ${pctRows.length} 条（LIKE 通配符未转义）`);
  } else {
    pass("标签筛选通配符", `tag=% 命中 ${pctRows.length} 条`);
  }
  const underscoreRows = await byTag("_");
  if (underscoreRows.length > 0) {
    issue("标签筛下划线", `tag=_ 命中 ${underscoreRows.length} 条（_ 被当作单字符通配符）`);
  } else {
    pass("标签筛下划线", "未命中");
  }
  const spacedRows = await byTag(" work ");
  if (spacedRows.length === 0) {
    issue("标签筛选未 trim", "tag=' work ' 未命中 work（筛选入参未去首尾空格）");
  } else {
    pass("标签筛选 trim", `命中 ${spacedRows.length} 条`);
  }
  const caseRows = await byTag("Work");
  const caseIds = caseRows.map((t) => String(t["id"]));
  if (caseIds.includes(created["T1"]) || caseIds.includes(created["T4"])) {
    info("标签大小写", "Work 与 work 被区分（大小写敏感）");
  }
  const sqlRows = await byTag("' OR '1'='1");
  if (sqlRows.length === 0) pass("标签 SQL 注入", "参数化查询，未命中");
  else issue("标签 SQL 注入", `命中 ${sqlRows.length} 条`);

  // ---------------- 任务标签：统计 ----------------
  const stats7 = await post(base, "/api/work/stats", { days: 7 });
  const tags7 = tagCountMap(stats7);
  const dupCount = tags7.get("dup") ?? 0;
  if (dupCount === 2) issue("标签统计重复计数", "同一任务的 dup,dup 被计为 2 次");
  else pass("标签统计重复计数", `dup=${dupCount}`);

  // ---------------- 跨时间范围：历史数据 ----------------
  const db = new Database(resolve(dataDir, "assistant.db"));
  const now = Date.now() / 1000;
  const day = 86400;
  const dayStart = (t: number) => {
    const d = new Date(t * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  };
  const insert = db.prepare(
    "INSERT INTO tasks (id,session_id,scene,title,intent,status,priority,tags,due_at,"
    + "parent_id,depends_on,repeat_rule,estimate_min,sort_order,created_at,updated_at,"
    + "started_at,finished_at,error,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const seed = (id: string, status: string, tags: string, created: number, finished = 0) => {
    insert.run(id, "", "general", id, "", status, 0, tags, 0, "", "", "", 0, 0,
      created, created, 0, finished, "", "{}");
  };
  // 200 天前仍 open 的任务：标签统计是否受 days 窗口限制
  for (let i = 0; i < 10; i += 1) {
    seed(`k_old_open${i === 0 ? "" : "_" + i}`, "pending", "远古", now - 200 * day);
  }
  // 3 天前完成的任务
  seed("k_recent_done", "done", "历史done", now - 4 * day, now - 3 * day);
  // 时间边界：7 天窗口 start 当天与前一天
  const start7 = dayStart(now) - 6 * day;
  seed("k_edge_in", "pending", "边界内", start7 + 3600);
  seed("k_edge_out", "pending", "边界外", start7 - 3600);
  db.close();

  const seeded = await post(base, "/api/work/tasks", { op: "list", query: "k_old_open", limit: 10 });
  info("历史任务可见性", `query=k_old_open -> total=${seeded["total"] ?? "?"}`);

  const stats7b = await post(base, "/api/work/stats", { days: 7 });
  const tags7b = tagCountMap(stats7b);
  if ((tags7b.get("远古") ?? 0) > 0) {
    issue("标签统计未按时间窗口", "days=7 的 tag_count 仍包含 200 天前的 open 任务「远古」");
  } else {
    pass("标签统计时间窗口", "远古未计入");
  }
  if ((tags7b.get("历史done") ?? 0) === 0) pass("标签统计状态口径", "done 任务不计入 tag_count");
  else issue("标签统计状态口径", "done 任务仍计入 tag_count");

  for (const days of [0, -5, 1, 7, 30, 90, 91, 999, "abc", null, 1.5]) {
    const r = await post(base, "/api/work/stats", { days });
    const s = (r["stats"] ?? {}) as Dict;
    if (r["__status"] !== 200) {
      issue("统计 days 异常输入", `days=${JSON.stringify(days)} -> HTTP ${r["__status"]} ${String(r["error"] ?? "")}`);
    } else {
      info("统计 days 输入", `days=${JSON.stringify(days)} -> 实际 ${s["days"]} 天`);
    }
  }

  // ---------------- 跨数据量级：2000 条任务 ----------------
  const bulk = new Database(resolve(dataDir, "assistant.db"));
  const bulkInsert = bulk.prepare(
    "INSERT INTO tasks (id,session_id,scene,title,intent,status,priority,tags,due_at,"
    + "parent_id,depends_on,repeat_rule,estimate_min,sort_order,created_at,updated_at,"
    + "started_at,finished_at,error,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  bulk.transaction(() => {
    for (let i = 0; i < 2000; i += 1) {
      const created = now - (i % 180) * day - 3600;
      const status = i % 5 === 0 ? "done" : "pending";
      const finished = status === "done" ? created + 1800 : 0;
      bulkInsert.run(`k_bulk_${i}`, "s_tags", "general", `批量任务 ${i}`, "", status, 0,
        `scale${i % 5},批量,common`, 0, "", "", "", 0, 0, created, created, 0, finished, "", "{}");
    }
  })();
  bulk.close();

  const t0 = performance.now();
  const bulkList = await post(base, "/api/work/tasks", { op: "list", tag: "scale0", limit: 500 });
  const listMs = Math.round(performance.now() - t0);
  info("大数据量标签筛选", `2000 条任务中 tag=scale0 返回 ${bulkList["total"]} 条，${listMs}ms`);

  const t1 = performance.now();
  const bulkStats = await post(base, "/api/work/stats", { days: 90 });
  const statsMs = Math.round(performance.now() - t1);
  const bulkTags = tagCountMap(bulkStats);
  info("大数据量标签统计", `days=90 统计 ${statsMs}ms，common 计数 ${bulkTags.get("common") ?? 0}`);

  // ---------------- 跨业务维度：模板 / 知识库 / 批注 ----------------
  const tpl = await post(base, "/api/work/templates", {
    op: "save", name: "标签模板", title: "模板任务", steps: [], tags: ["work", "模板"],
  });
  const tplBody = (tpl["template"] ?? {}) as Dict;
  if (tpl["ok"] === true && String(tplBody["tags"] ?? "").includes("work")) {
    pass("模板标签", `存储为 ${tplBody["tags"]}`);
  } else {
    issue("模板标签", JSON.stringify(tpl));
  }
  const tplList = await post(base, "/api/work/templates", { op: "list" });
  if (((tplList["templates"] as Dict[]) ?? []).length >= 1) pass("模板标签列表", "可读取");
  else issue("模板标签列表", JSON.stringify(tplList));

  const kb = await post(base, "/api/kb/create", { name: "标签知识库" });
  const kid = String(((kb["kb"] ?? {}) as Dict)["id"] ?? "");
  const kbSave = await post(base, "/api/kb/save", {
    id: kid, name: "标签知识库", edges: [], prompt: "", layout_mode: "stable", layout_version: 1,
    nodes: [
      { id: "n_tag1", title: "标签节点", content: "内容", category: "规则",
        tags: ["work", "知识"], aliases: [], notes: [] },
      { id: "n_tag2", title: "重复标签", content: "内容", category: "规则",
        tags: ["work", "work"], aliases: [], notes: [] },
      { id: "n_xss", title: "XSS", content: "内容", category: "规则",
        tags: ["<img src=x onerror=alert(1)>"], aliases: [], notes: [] },
    ],
  });
  if (kbSave["ok"] === true) pass("知识库标签保存", "3 个节点");
  else issue("知识库标签保存", JSON.stringify(kbSave));
  const kbFull = await post(base, "/api/kb/get", { id: kid });
  const kbAllItems = (((kbFull["kb"] ?? {}) as Dict)["nodes"] as Dict[]) ?? [];
  const nTag2 = kbAllItems.find((n) => n["id"] === "n_tag2");
  if (nTag2 && JSON.stringify(nTag2["tags"]) === JSON.stringify(["work", "work"])) {
    issue("知识库重复标签", "节点保留 work,work 重复标签");
  }
  const kbNodes = await post(base, "/api/kb/nodes", { q: "work" });
  const kbItems = (kbNodes["items"] as Dict[]) ?? [];
  if (kbItems.some((n) => n["node"] === "n_tag1")) pass("知识库标签检索", "q=work 命中标签节点");
  else issue("知识库标签检索", `q=work 未命中标签节点：${JSON.stringify(kbNodes)}`);
  info("知识库标签 XSS", "kb/get 返回原始标签；前端 knowledge.js 使用 escapeHtml 转义");

  const docKey = "tags/paper.pdf";
  await post(base, "/api/doc/save", {
    path: docKey, title: "标签论文", authors: "A", year: 2026, venue: "测试",
  });
  const anno1 = await post(base, "/api/anno/save", {
    path: docKey, kind: "note", quote: "q", comment: "备注", tags: ["work", "批注"],
  });
  const anno2 = await post(base, "/api/anno/save", {
    path: docKey, kind: "note", quote: "q2", comment: "备注2", tags: ["work", "work"],
  });
  if (anno1["ok"] === true && anno2["ok"] === true) pass("批注标签保存", "2 条批注");
  else issue("批注标签保存", JSON.stringify({ a: anno1, b: anno2 }));
  const annoByTag = await post(base, "/api/anno/list", { path: docKey, tag: "work" });
  const annoItems = (annoByTag["items"] as Dict[]) ?? [];
  if (annoItems.length === 2) pass("批注标签筛选", "tag=work 命中 2 条");
  else issue("批注标签筛选", `期望 2 条，实际 ${annoItems.length}`);
  const annoDup = annoItems.find((a) => JSON.stringify(a["tags"]) === JSON.stringify(["work", "work"]));
  if (annoDup) issue("批注重复标签", "批注保留 work,work 重复标签");

  // ---------------- 跨业务维度：记忆标签 ----------------
  const memAdd = await post(base, "/api/memory", {
    op: "add", text: "纯正文内容，无检索片段", type: "fact", target: "global", tags: "记忆标签",
  });
  const memHit = await post(base, "/api/memory", { op: "search", query: "记忆标签", limit: 10 });
  const memItems = (memHit["items"] as Dict[]) ?? [];
  if (memAdd["ok"] === true && memItems.some((x) => String(x["text"] ?? "").includes("纯正文内容"))) {
    pass("记忆标签检索", "仅凭标签命中记忆条目");
  } else {
    info("记忆标签检索", `仅标签不参与检索（只对正文命中的条目加权排序）：命中 ${memItems.length} 条`);
  }

  // 业务隔离：任务筛选不应混入模板 / KB / 批注
  const isolation = await post(base, "/api/work/tasks", { op: "list", tag: "模板" });
  if (((isolation["tasks"] as Dict[]) ?? []).length === 0) {
    pass("标签跨业务隔离", "任务列表未混入模板 / 知识库 / 批注");
  } else {
    issue("标签跨业务隔离", JSON.stringify(isolation));
  }
  info("标签跨业务统一视图", "当前没有跨任务 / 知识库 / 批注的统一标签注册表或统计接口");

  // ---------------- 异常输入 ----------------
  for (const bad of [123, ["work"], { a: 1 }, true]) {
    const r = await post(base, "/api/work/tasks", { op: "list", tag: bad });
    info("标签筛选非法类型", `tag=${JSON.stringify(bad)} -> HTTP ${r["__status"]}，total=${r["total"] ?? "?"}`);
  }
  const badKbTags = await post(base, "/api/kb/save", {
    id: kid, name: "标签知识库", nodes: [{
      id: "n_bad", title: "bad", content: "", category: "其他",
      tags: "not-a-list", aliases: [], notes: [],
    }], edges: [],
  });
  const kbAfterBad = await post(base, "/api/kb/get", { id: kid });
  const badNode = (((kbAfterBad["kb"] ?? {}) as Dict)["nodes"] as Dict[] ?? [])
    .find((n) => n["id"] === "n_bad");
  if (badNode && !Array.isArray(badNode["tags"])) {
    issue("知识库标签非法类型落库", `tags 以 ${typeof badNode["tags"]} 持久化，前端 .some() 会抛错`);
  } else {
    info("知识库标签非法类型", `tags="not-a-list" -> HTTP ${badKbTags["__status"]}`);
  }
  const badAnnoTags = await post(base, "/api/anno/save", {
    path: docKey, kind: "note", quote: "q", comment: "c", tags: "not-a-list",
  });
  info("批注标签非法类型", `tags="not-a-list" -> HTTP ${badAnnoTags["__status"]}`);

  // ---------------- 汇总 ----------------
  console.log("\n================ 标签矩阵汇总 ================");
  console.log(`PASS ${passes.length} / ISSUE ${issues.length} / INFO ${infos.length}`);
  if (issues.length) {
    console.log("\n问题清单：");
    issues.forEach((x, i) => console.log(`${i + 1}. ${x}`));
  }
  if (infos.length) {
    console.log("\n观察项：");
    infos.forEach((x, i) => console.log(`${i + 1}. ${x}`));
  }
}

main()
  .catch((err) => {
    console.error("测试脚本异常：", err);
    process.exitCode = 2;
  })
  .finally(() => {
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
  });

/**
 * 内置能力注册（对齐 app/calendar.py + memory.py + content_caps.py + file_caps.py
 * + observe_caps.py + skill_caps.py + llm_caps.py + stock_caps.py）。
 *
 * 所有能力都在 TS 内执行；文件工具 / 联网 / 文档 / 股市 / LLM 按 chat=false
 * 只给任务引擎与工作流使用，避免绕过 Agent 的沙箱开关。
 */
import { cleanSandbox } from "./agent.ts";
import { downloadFile } from "./agent/toolsWeb.ts";
import { finalizeToolText, runReadTool } from "./agent/runTool.ts";
import { resolvePath } from "./agent/sandbox.ts";
import { runWriteTool } from "./agent/writeTools.ts";
import {
  createEvent, dayStart, deleteEvent, fmtTime, listEvents, parseTime, updateEvent,
} from "./calendar.ts";
import { capability } from "./capabilities.ts";
import { getApiConf } from "./config.ts";
import { getDb, initDb } from "./db.ts";
import { quickChat } from "./llm/quick.ts";
import {
  addMemory, forget as forgetMemory, MIRROR_SOURCES, search as searchMemory,
} from "./memory.ts";
import { applyChatOps } from "./memTool.ts";
import {
  createNote, readNote, search as searchNotes, writeNote,
} from "./notes.ts";
import { DEFAULT_DAYS, query as queryObserve, record as recordObserve } from "./observe.ts";
import { findSession, loadSessions } from "./sessions.ts";
import { runSkillRead } from "./skills.ts";
import { getSearchConf, searchWeb } from "./search.ts";
import { plan as planQueries } from "./searchPlan.ts";
import { rankHits } from "./searchRank.ts";
import { docCreate } from "./agent/docCreate.ts";
import { MAX_DOC_CHARS, readDocument } from "./docRead.ts";
import { listGames } from "./stock/db.ts";
import { barsFor, gameState } from "./stock/index.ts";
import { analysisBundle, tradeScoreboard } from "./stock/analysis.ts";

type Dict = Record<string, unknown>;

function intOr(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function timeOr(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  return parseTime(v) ?? fallback;
}

// ---------------------------------------------------------------- 日程

capability(
  "calendar.create",
  "新建日程；时间用 YYYY-MM-DD HH:MM 或 epoch 秒",
  {
    title: "str", start_at: "time", end_at: "time?", all_day: "bool?",
    location: "str?", notes: "str?", rrule: "str?", remind_before: "秒?",
  },
  { permission: "write" },
)((args, ctx) => {
  const ev = createEvent({
    title: args["title"],
    start_at: args["start_at"],
    end_at: args["end_at"],
    all_day: Boolean(args["all_day"]),
    location: args["location"] ?? "",
    notes: args["notes"] ?? "",
    rrule: args["rrule"] ?? "",
    remind_before: args["remind_before"] ?? 0,
    session_id: ctx["session_id"] ?? "",
    check_conflict: !Boolean(args["skip_conflict_check"]),
  });
  let text = `已创建日程 ${ev["id"]}：${ev["title"]}`
    + `（${fmtTime(ev["start_at"])} → ${fmtTime(ev["end_at"])}）`;
  const conflicts = Array.isArray(ev["_conflicts"]) ? (ev["_conflicts"] as Dict[]) : [];
  if (conflicts.length) {
    text += "\n⚠ 与以下日程时间重叠："
      + conflicts.map((c) => `${c["title"]} ${fmtTime(c["start_at"])}`).join("；");
  }
  if (ev["rrule"]) text += `\n重复规则：${ev["rrule"]}`;
  return text;
});

capability(
  "calendar.list",
  "查询一段时间的日程（默认今天起 7 天）",
  { start_at: "time?", end_at: "time?" },
)((args) => {
  const now = Date.now() / 1000;
  const start = timeOr(args["start_at"], dayStart(now));
  const end = timeOr(args["end_at"], start + 7 * 86400);
  const items = listEvents(start, end);
  if (!items.length) return "这段时间没有日程。";
  const lines = [`共 ${items.length} 条日程：`];
  for (const it of items.slice(0, 50)) {
    let line = `- ${fmtTime(it["occurrence_at"])}  ${it["title"]}  [${it["id"]}]`;
    if (it["location"]) line += "  @" + String(it["location"]);
    if (it["rrule"]) line += "  (重复)";
    lines.push(line);
  }
  return lines.join("\n");
});

capability(
  "calendar.update",
  "修改日程，需要 id",
  {
    id: "str", title: "str?", start_at: "time?", end_at: "time?",
    location: "str?", notes: "str?", rrule: "str?", remind_before: "秒?",
  },
  { permission: "write" },
)((args) => {
  const eid = String(args["id"] ?? "");
  const fields: Dict = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== "id") fields[k] = v;
  }
  const ev = updateEvent(eid, fields);
  if (!ev) return `❌ 找不到日程：${eid}`;
  return `已更新日程 ${ev["id"]}：${ev["title"]}（${fmtTime(ev["start_at"])}）`;
});

capability(
  "calendar.delete",
  "删除日程，需要 id",
  { id: "str" },
  { permission: "write" },
)((args) => {
  const eid = String(args["id"] ?? "");
  return deleteEvent(eid) ? `已删除日程 ${eid}` : `❌ 找不到日程：${eid}`;
});

// ---------------------------------------------------------------- 记忆

capability(
  "memory.search",
  "检索长期记忆（手动记录与任务结果）",
  { query: "str", scope: "str?", limit: "int?" },
)((args) => {
  const items = searchMemory(args["query"] ?? "", {
    scope: String(args["scope"] ?? ""),
    limit: intOr(args["limit"], 10),
  });
  if (!items.length) return "没有找到相关记忆。";
  return items.map((it) => `- [${it["source_name"] || it["type"]}] `
    + String(it["text"] ?? "").slice(0, 300)).join("\n");
});

capability(
  "memory.remember",
  "记住一条信息，写回本会话记忆并同步索引",
  { text: "str", type: "str?", importance: "0-1?", tags: "str?" },
  { permission: "write" },
)((args, ctx) => {
  try {
    const r = addMemory(args["text"] ?? "", {
      type: String(args["type"] ?? "fact") || "fact",
      target: String(args["target"] ?? "session") || "session",
      sessionId: String(ctx["session_id"] ?? ""),
      importance: Number(args["importance"] ?? 0.6) || 0.6,
      tags: String(args["tags"] ?? ""),
    });
    return `已记住（${r["source_name"] || r["target"]}）：`
      + String(args["text"] ?? "").slice(0, 120);
  } catch (e) {
    return `❌ 记忆写入失败：${(e as Error).message}`;
  }
});

capability(
  "memory.forget",
  "删除一条手动记忆，需要 id",
  { id: "str" },
  { permission: "write" },
)((args) => {
  const mid = String(args["id"] ?? "");
  initDb();
  const row = getDb().query("SELECT source FROM memory_items WHERE id=?")
    .get(mid) as Dict | null;
  if (row && MIRROR_SOURCES.includes(String(row["source"] ?? ""))) {
    return "❌ 知识库/会话镜像是只读的，请到原入口删除。";
  }
  return forgetMemory(mid) ? `已删除记忆 ${mid}` : `❌ 找不到记忆：${mid}`;
});

const MEMORY_OP_ITEM_SCHEMA: Dict = {
  type: "object",
  properties: {
    scope: {
      type: "string",
      description: "作用域 ID：session（本会话）或 kb:xxx（知识库 / 用户画像）",
    },
    op: {
      type: "string",
      enum: ["add", "update", "delete", "link", "unlink", "append_note"],
      description: "add 新增；update 修改；delete 删除；append_note 追加时间线；"
        + "link / unlink 建立或断开关系",
    },
    id: { type: "string", description: "update / delete / append_note 定位条目（优先）" },
    title: { type: "string", description: "add 必填（≤20 字）；也可用标题定位旧条目" },
    content: { type: "string", description: "正文 / 追加内容（append_note 必填）" },
    category: { type: "string", description: "喜好 / 禁忌 / 事实 / 结论 / 交流风格" },
    tags: { type: "array", items: { type: "string" } },
    aliases: {
      type: "array", items: { type: "string" },
      description: "别名 / 简称（≤8 个），提升检索命中",
    },
    size: { type: "integer", description: "8–60，只表达节点大小" },
    color: {
      type: "string",
      description: "红 / 橙 / 黄 / 绿 / 青 / 蓝 / 紫 / 粉 / 灰",
    },
    from: { type: "string", description: "link / unlink 起点（条目 id 或标题）" },
    to: { type: "string", description: "link / unlink 终点（条目 id 或标题）" },
    relation: { type: "string", description: "关系词，见系统提示里的词表" },
    fact: { type: "string", description: "link 必填：一句话写清关系为什么成立" },
    directed: { type: "boolean", description: "不填时相关 / 同义 / 对立自动双向" },
  },
  required: ["scope", "op"],
};

capability(
  "memory.apply",
  "增删改记忆条目（本会话记忆 / 知识库 / 用户画像）。参数 ops 是操作数组，按顺序执行，"
  + "一次最多 20 条；已有条目 id 与可写作用域见系统提示。",
  { ops: { type: "array", items: MEMORY_OP_ITEM_SCHEMA, description: "操作数组" } },
  { permission: "write", required: ["ops"] },
)((args, ctx) => {
  const sid = String(ctx["session_id"] ?? "");
  if (!sid) return "❌ 没有会话上下文，无法写入记忆。";
  let ops = args["ops"];
  if (typeof ops === "string") {
    try {
      ops = JSON.parse(ops) as unknown;
    } catch {
      return "❌ ops 必须是操作数组。";
    }
  }
  if (ops && typeof ops === "object" && !Array.isArray(ops)) {
    ops = (ops as Dict)["ops"];
  }
  if (!Array.isArray(ops) || !ops.length) return "❌ ops 必须是非空数组。";
  const rows = ops.filter((o) => o && typeof o === "object" && !Array.isArray(o)) as Dict[];
  if (!rows.length) return "❌ ops 里没有可执行的操作。";
  let note;
  try {
    note = applyChatOps(sid, rows.slice(0, 20));
  } catch (e) {
    return `❌ 记忆写入失败：${(e as Error).message}`;
  }
  if (!note) {
    return "没有产生变更：作用域不可写、目标条目不存在或内容与现有条目一致。";
  }
  ctx["mem_note"] = note;
  let text = `已执行：${note.summary || "无变更"}`;
  if (note.problems.length) text += "\n未生效：" + note.problems.join("；");
  return text;
});

// ---------------------------------------------------------------- 笔记

function normNotePath(raw: unknown): string {
  let rel = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (rel && !rel.toLowerCase().endsWith(".md")) rel += ".md";
  return rel;
}

capability(
  "note.search",
  "搜索用户的个人笔记库（标题 / 正文 / 路径），返回笔记路径与命中摘要；"
  + "用户提到「我的笔记 / 之前记过」或回答需要其长期资料时先搜",
  { query: "str", limit: "int?" },
)((args) => {
  const q = String(args["query"] ?? "").trim();
  if (!q) return "❌ 缺少 query（用 1–3 个关键词，不要整句）。";
  const limit = Math.max(1, Math.min(intOr(args["limit"], 8), 30));
  let hits = searchNotes(q, Math.max(limit * 3, 24));
  if (!hits.length) {
    // 整句搜不到时按词拆开再找一次（模型常把「数学 期末 复习」写成一句话）
    const words = q.split(/[\s,，;；、]+/).filter((w) => w && w !== q).slice(0, 4);
    const merged = new Map<string, (typeof hits)[number]>();
    for (const w of words) {
      for (const h of searchNotes(w, 20)) {
        if (h.path && !merged.has(h.path)) merged.set(h.path, h);
      }
    }
    hits = [...merged.values()];
  }
  if (!hits.length) return "没有找到相关笔记。换一个关键词，或让用户确认笔记标题。";
  const rows: string[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    if (!h.path || seen.has(h.path)) continue;   // 标题与正文同时命中时只留一条
    seen.add(h.path);
    let line = `- ${h.path} | ${h.name || h.path}`;
    if (h.line) line += `（第 ${h.line} 行）`;
    const sn = String(h.snippet ?? "").trim();
    if (sn) line += "：" + sn.slice(0, 120);
    rows.push(line);
    if (rows.length >= limit) break;
  }
  return `找到 ${rows.length} 篇：\n${rows.join("\n")}\n\n需要正文时用 note.read(path=…)。`;
});

capability(
  "note.read",
  "读取一篇笔记的 Markdown 正文（可分段续读）；先用 note.search 拿到准确路径",
  { path: "str", limit: "int?", offset: "int?" },
)((args) => {
  const rel = normNotePath(args["path"]);
  if (!rel) return "❌ 缺少 path。";
  let text = readNote(rel);
  let resolved = rel;
  if (text === null) {
    // 只给了标题（笔记在子目录里）时，按同名笔记匹配；重名就要求用完整路径
    let stem = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
    if (stem.toLowerCase().endsWith(".md")) stem = stem.slice(0, -3);
    const cands: string[] = [];
    for (const h of searchNotes(stem, 20)) {
      if (String(h.name ?? "").toLowerCase() === stem.toLowerCase()) {
        if (h.path && !cands.includes(h.path)) cands.push(h.path);
      }
    }
    if (cands.length === 1) {
      resolved = cands[0];
      text = readNote(resolved);
    } else if (cands.length > 1) {
      return "❌ 有多篇同名笔记，请用完整路径：\n" + cands.map((c) => "- " + c).join("\n");
    }
  }
  if (text === null) {
    return `❌ 笔记不存在：${rel}（可先用 note.search 找到准确路径）`;
  }
  const total = text.length;
  if (!total) return `（空笔记：${resolved}）`;
  const limit = Math.max(500, Math.min(intOr(args["limit"], 12000), 40000));
  const offset = Math.max(0, intOr(args["offset"], 0));
  if (offset >= total) return `（offset=${offset} 超出全文长度 ${total}）`;
  const chunk = text.slice(offset, offset + limit);
  let head = `【笔记】${resolved}（第 ${offset + 1}–${offset + chunk.length} 字 / 共 ${total} 字）\n\n`;
  let tail = "";
  if (offset + chunk.length < total) {
    tail = `\n\n（未完；继续读用 offset=${offset + chunk.length}）`;
  }
  return head + chunk + tail;
});

capability(
  "note.create",
  "新建一篇笔记（任务专用）",
  { path: "str", content: "str?" },
  { permission: "write", chat: false },
)((args) => {
  const rel = normNotePath(args["path"] ?? args["title"]);
  if (!rel) return "❌ 缺少 path。";
  const [ok, info] = createNote(rel, String(args["content"] ?? ""));
  return ok ? `已创建笔记：${info}` : `❌ 创建笔记失败：${info}`;
});

capability(
  "note.append",
  "向已有笔记追加内容；不存在则新建（任务专用）",
  { path: "str", content: "str" },
  { permission: "write", chat: false },
)((args) => {
  const rel = normNotePath(args["path"] ?? args["title"]);
  if (!rel) return "❌ 缺少 path。";
  const text = String(args["content"] ?? "").trim();
  if (!text) return "❌ 缺少 content。";
  const old = readNote(rel);
  if (old === null) {
    const [ok, info] = createNote(rel, text);
    return ok ? `已创建笔记：${info}` : `❌ 创建笔记失败：${info}`;
  }
  const merged = old.replace(/\s+$/, "") + "\n\n" + text + "\n";
  return writeNote(rel, merged) ? `已追加到笔记：${rel}` : `❌ 追加失败：${rel}`;
});

// ---------------------------------------------------------------- 观测

function parseObserveValue(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return { note: value };
    }
  }
  return value ?? {};
}

capability(
  "observe.record",
  "记录一条观测：做过什么、结果如何；供之后回顾与归因",
  { subject: "str", topic: "str", value: "str?", evidence: "str?", kind: "str?" },
  { permission: "write" },
)((args, ctx) => {
  const subject = String(args["subject"] ?? "").trim();
  const topic = String(args["topic"] ?? "").trim();
  if (!subject && !topic) return "❌ 至少需要 subject 或 topic。";
  const ok = recordObserve({
    subject,
    topic,
    value: parseObserveValue(args["value"]),
    evidence: String(args["evidence"] ?? ""),
    kind: String(args["kind"] ?? "note") || "note",
    source: "chat",
    session_id: String(ctx["session_id"] ?? ""),
  });
  if (!ok) return "❌ 记录失败。";
  return `已记录：${subject || "未分类"} / ${topic || "未分类"}`;
});

capability(
  "observe.query",
  "查询近期观测记录，可按学科 / 主题过滤",
  { subject: "str?", topic: "str?", days: "int?", limit: "int?" },
)((args) => {
  const days = intOr(args["days"], DEFAULT_DAYS);
  const limit = intOr(args["limit"], 20);
  const out = queryObserve(
    days,
    String(args["subject"] ?? "").trim(),
    String(args["topic"] ?? "").trim(),
    limit,
  );
  const count = Number(out["count"] ?? 0);
  if (!count) return `近 ${out["days"]} 天没有观测记录。`;
  const lines = [`近 ${out["days"]} 天共 ${count} 条：`];
  for (const r of (out["items"] as Dict[]).slice(0, 20)) {
    const d = new Date(Number(r["created_at"] ?? 0) * 1000);
    const day = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const name = [r["subject"], r["topic"]].filter(Boolean).join(" / ") || "未分类";
    const data = parseObserveValue(r["value"]);
    let mark = "";
    if (typeof (data as Dict)["correct"] === "boolean") {
      mark = (data as Dict)["correct"] ? " ✓" : " ✗";
    }
    let line = `- [${day}] ${name}${mark}`;
    const evidence = String(r["evidence"] ?? "").replace(/\n/g, " ").trim();
    if (evidence) line += "：" + evidence.slice(0, 240);
    lines.push(line);
  }
  return lines.join("\n");
});

// ---------------------------------------------------------------- Skill / LLM

capability(
  "skill.read",
  "读取一个 Skill 的完整步骤；带 file 参数时读取 references/ 下的参考文件",
  { name: "str", file: "str?" },
)((args) => runSkillRead(args));

capability(
  "llm.generate",
  "用聊天模型生成一段文本（任务专用）",
  { prompt: "str", system: "str?", max_tokens: "int?" },
  { chat: false },
)(async (args) => {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return "❌ 未配置聊天 API，无法执行 LLM 步骤。";
  const prompt = String(args["prompt"] ?? "").trim();
  if (!prompt) return "❌ 缺少 prompt。";
  const messages: Dict[] = [];
  const system = String(args["system"] ?? "").trim();
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });
  try {
    const text = await quickChat({
      apiKey,
      apiUrl,
      apiModel,
      messages,
      maxTokens: intOr(args["max_tokens"], 1200) || 1200,
      source: "task_llm",
    });
    return text.trim() || "❌ 模型没有返回内容。";
  } catch (e) {
    return `❌ LLM 步骤失败：${(e as Error).message}`;
  }
});

// ---------------------------------------------------------------- 文件工具

const FILE_TOOLS: Array<[string, string, Dict, "read" | "write"]> = [
  ["list_dir", "列出目录内容", { path: "str" }, "read"],
  ["read_file", "读取文本文件（带行号）", { path: "str", start: "int?", limit: "int?" }, "read"],
  ["search_files", "按内容或文件名搜索", { pattern: "str", glob: "str?" }, "read"],
  ["write_file", "覆盖或创建文件", { path: "str", content: "str" }, "write"],
  ["download_file", "把 URL 下载到沙箱", { url: "str", path: "str", overwrite: "bool?" }, "write"],
  ["doc_create", "生成 docx / xlsx / pdf 文档",
    { path: "str", title: "str?", blocks: "list?", sheets: "list?", overwrite: "bool?" }, "write"],
  ["edit_file", "精确替换文件内容", { path: "str", old: "str", new: "str" }, "write"],
  ["make_dir", "创建目录", { path: "str" }, "write"],
  ["move_file", "移动 / 重命名", { from: "str", to: "str" }, "write"],
  ["delete_file", "删除文件或空目录", { path: "str" }, "write"],
];

function sandboxOf(ctx: Dict): string {
  const sid = String(ctx["session_id"] ?? "");
  if (!sid) return "";
  const s = findSession(loadSessions(false), sid) as Dict | null;
  return cleanSandbox(s?.["sandbox"]);
}

for (const [name, desc, schema, perm] of FILE_TOOLS) {
  capability(name, desc, schema, { permission: perm, chat: false })(async (args, ctx) => {
    const sandbox = sandboxOf(ctx);
    if (!sandbox) return "❌ 该会话还没有设置工作区，文件工具不可用。";
    if (name === "download_file") {
      const res = await downloadFile(sandbox, args);
      return finalizeToolText(res.text, name, args);
    }
    if (name === "doc_create") {
      const res = await docCreate(sandbox, args);
      return finalizeToolText(res.text, name, args);
    }
    if (perm === "write") {
      const res = runWriteTool(sandbox, name, args);
      if (!res) return `❌ 【工具错误】NOT_FOUND\n原因：未知工具：${name}`;
      return finalizeToolText(res.text, name, args);
    }
    return runReadTool(sandbox, name, args);
  });
}

// ---------------------------------------------------------------- 任务专用能力

capability(
  "search.web",
  "联网搜索，返回标题 / 链接 / 摘要（任务专用）",
  { query: "str", count: "int?" },
  { chat: false },
)(async (args) => {
  const q = String(args["query"] ?? "").trim();
  if (!q) return "❌ 缺少 query。";
  const conf = getSearchConf();
  if (conf.provider !== "auto" && !conf.key) {
    return "❌ 未配置联网搜索密钥（设置 → 联网搜索）。";
  }
  const rawCount = Math.trunc(Number(args["count"] ?? conf.count));
  const count = Math.max(1, Math.min(Number.isFinite(rawCount) && rawCount ? rawCount : conf.count, 10));
  try {
    const p = planQueries("", [q]);
    const planned = Array.isArray(p["queries"]) ? (p["queries"] as unknown[]) : [];
    const queries = planned.length ? planned.map((x) => String(x)) : [q];
    const hits = await searchWeb(queries[0], conf.provider, conf.url, conf.key, count);
    const items = rankHits(
      hits, queries, String(p["intent"] ?? "general"),
      String(p["freshness"] ?? ""), count,
    );
    if (!items.length) return "没有找到结果。";
    return items.map((it, i) => `${i + 1}. ${String(it["title"] || "(无标题)")}\n`
      + `   ${String(it["url"] || "")}\n   ${String(it["snippet"] ?? "").slice(0, 300)}`).join("\n");
  } catch (e) {
    return `❌ 搜索失败：${(e as Error).message}`;
  }
});

capability(
  "doc.read",
  "解析工作区内的文档（txt / md / docx / xlsx / pptx / pdf，扫描件可 OCR）",
  { path: "str", limit: "int?", ocr: "str?" },
  { chat: false },
)(async (args, ctx) => {
  const sandbox = sandboxOf(ctx);
  if (!sandbox) return "❌ 该会话还没有设置工作区，文档解析不可用。";
  let abs: string;
  try {
    abs = resolvePath(sandbox, args["path"]);
  } catch (e) {
    return `❌ ${(e as Error).message}`;
  }
  const ocrRaw = String(args["ocr"] ?? "1").trim().toLowerCase();
  const ocr = !["0", "false", "off", "no"].includes(ocrRaw);
  const limit = Math.max(1000, Math.min(intOr(args["limit"], 12000), MAX_DOC_CHARS));
  const res = await readDocument(abs, { ocr, limit });
  if (!res.text) return `❌ 解析失败：${res.warn || "未知原因"}`;
  return res.warn ? `${res.text}\n\n（提示：${res.warn}）` : res.text;
});

// ---------------------------------------------------------------- 模拟股市（只读）

const MAX_POSITIONS = 6;
const MAX_BARS = 40;
const MAX_TRADES = 10;
const MAX_WATCH = 6;
const NO_GAME = "还没有模拟盘对局。请先在「功能大厅 → 模拟股市」开局。";

function stockNum(v: unknown, n = 2): string {
  const x = Number(v);
  return Number.isFinite(x) ? x.toFixed(n) : "0";
}

function stockPct(v: unknown): string {
  const x = Number(v);
  return Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(2)}%` : "0.00%";
}

function pickGame(raw: unknown): string {
  const gid = String(raw ?? "").trim();
  if (gid) return gid;
  const games = listGames(50);
  const running = games.find((g) => g["status"] === "running");
  return String((running ?? games[0])?.["id"] ?? "");
}

function namesOf(st: Dict): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of (Array.isArray(st["symbols"]) ? st["symbols"] as Dict[] : [])) {
    out[String(s["symbol"] ?? "")] = String(s["name"] || s["symbol"] || "");
  }
  return out;
}

function stateText(st: Dict, detail = false): string {
  const names = namesOf(st);
  const players = Array.isArray(st["players"]) ? st["players"] as Dict[] : [];
  const human = players.find((p) => p["kind"] === "human") ?? {};
  const bm = (st["benchmark"] as Dict) ?? {};
  const rg = (st["regime"] as Dict) ?? {};
  const mode = st["mode"] === "live" ? "实时每日盘" : "历史回放";
  const remain = st["mode"] !== "live" ? `剩余 ${st["remaining_days"]} 个交易日` : "实时推进";
  const lines = [
    `对局：${mode}｜模拟日 ${st["cursor_date"]}｜${remain}｜下一日 ${st["next_date"] || "—"}｜id=${st["id"]}`,
    `行情状态：${rg["label"] || "—"}（沪深300 ${stockPct(bm["return_pct"])}）`,
  ];
  const watch = Array.isArray(st["symbols"]) ? st["symbols"] as Dict[] : [];
  if (watch.length) {
    lines.push("观察池：" + watch.slice(0, MAX_WATCH).map((s) =>
      `${s["name"]} ${stockNum(s["last"], 2)}（${stockPct(s["change_pct"])}）`).join("；"));
  }
  lines.push(`你：总资产 ${stockNum(human["equity"])}｜现金 ${stockNum(human["cash"])}`
    + `｜总收益率 ${stockPct(human["return_pct"])}`);
  const pos = Array.isArray(human["positions"]) ? human["positions"] as Dict[] : [];
  if (pos.length) {
    lines.push("持仓：");
    for (const x of pos.slice(0, detail ? 20 : MAX_POSITIONS)) {
      lines.push(`- ${names[String(x["symbol"])] || x["symbol"]} ${Math.trunc(Number(x["qty"]) || 0)} 股`
        + `｜成本 ${stockNum(x["avg_cost"], 3)}｜现价 ${stockNum(x["last"], 3)}`
        + `｜${stockPct(x["pnl_pct"])}`);
    }
  } else {
    lines.push("持仓：空仓");
  }
  const pending = Array.isArray(st["pending_orders"]) ? st["pending_orders"] as Dict[] : [];
  if (pending.length) {
    lines.push("待成交：" + pending.slice(0, 6).map((o) =>
      `${o["side"] === "buy" ? "买入" : "卖出"} ${o["name"] || names[String(o["symbol"])] || o["symbol"]}`
      + ` ${Math.trunc(Number(o["qty"]) || 0)} 股`).join("；"));
  }
  const ais = players.filter((p) => p["kind"] === "ai");
  if (ais.length) {
    lines.push("AI 决策：" + ais.map((p) => `${p["name"]} ${p["decided"] ? "已决策" : "未决策"}`).join("；"));
  }
  return lines.join("\n");
}

function analysisText(bundle: Dict): string {
  const den = (bundle["prediction_stats"] as Dict) ?? {};
  const sc = ((bundle["scoreboard"] as Dict)?.["stats"] as Dict) ?? {};
  const ref = (bundle["reference"] as Dict) ?? {};
  const lines = [`市场状态：${((bundle["regime"] as Dict) ?? {})["label"] || "—"}`];
  if (Number(den["settled"] || 0) || Number(den["pending"] || 0)) {
    let text = `预测：已结算 ${den["settled"] ?? 0}｜命中 ${den["hits"] ?? 0}`
      + `（${den["accuracy"] ?? 0}%）｜待揭晓 ${den["pending"] ?? 0}`;
    const streak = (den["streak"] as Dict) ?? {};
    if (Number(streak["n"] || 0)) {
      text += `｜当前连续 ${streak["n"]} ${streak["type"] === "hit" ? "对" : "错"}`;
    }
    lines.push(text);
    for (const g of (Array.isArray(den["by_regime"]) ? den["by_regime"] as Dict[] : []).slice(0, 3)) {
      lines.push(`  ${g["label"]} ${g["hits"]}/${g["settled"]}（${g["accuracy"]}%）`);
    }
  }
  if (Number(sc["buy_count"] || 0) || Number(sc["sell_count"] || 0)) {
    lines.push(`决策计分板：买入5日胜率 ${sc["buy_win5"] ?? 0}/${sc["buy_count"] ?? 0}`
      + `（${sc["buy_win5_pct"] ?? 0}%）｜平均超额 ${stockPct(sc["buy_avg_excess5"])}｜`
      + `卖出后5日避跌 ${sc["sell_avoid5"] ?? 0}/${sc["sell_count"] ?? 0}`
      + `（${sc["sell_avoid5_pct"] ?? 0}%）`);
  }
  const players = Array.isArray(ref["players"]) ? ref["players"] as Dict[] : [];
  if (players.length) {
    lines.push("参考散户：");
    for (const p of players) {
      lines.push(`- ${p["name"]}[${p["style"]}] 累计 ${stockPct(p["total_return"])}`
        + `｜近5日 ${stockPct(p["recent5"])}｜仓位 ${p["position_pct"] ?? 0}%`
        + `｜换手 ${p["turnover"] ?? 0}%｜集中 ${p["concentration"] ?? 0}%`
        + `｜回撤 ${p["max_drawdown"] ?? 0}%`);
    }
  }
  return lines.join("\n");
}

function tradesText(gameId: string, limit = MAX_TRADES): string {
  const sc = tradeScoreboard(gameId, "you", limit);
  const rows = Array.isArray(sc["trades"]) ? sc["trades"] as Dict[] : [];
  if (!rows.length) return "还没有成交。";
  const lines = [`我的成交（最近 ${rows.length} 笔；T+5 = 成交后第 5 个交易日涨跌）：`];
  for (const t of rows.slice(-limit)) {
    const fwd = t["fwd5"];
    let extra = fwd === null || fwd === undefined ? "数据不足" : stockPct(fwd);
    if (t["excess5"] !== null && t["excess5"] !== undefined) {
      extra += `（超额 ${stockPct(t["excess5"])}）`;
    }
    lines.push(`- ${t["date"]} ${t["side"] === "buy" ? "买入" : "卖出"} ${t["name"]}`
      + ` ${Math.trunc(Number(t["qty"]) || 0)} 股 @${stockNum(t["price"], 3)}｜T+5 ${extra}`);
  }
  const st = (sc["stats"] as Dict) ?? {};
  if (Number(st["buy_count"] || 0) || Number(st["sell_count"] || 0)) {
    lines.push(`买入统计：5日胜率 ${st["buy_win5"] ?? 0}/${st["buy_count"] ?? 0}`
      + `（${st["buy_win5_pct"] ?? 0}%）｜平均 5 日 ${stockPct(st["buy_avg_fwd5"])}`
      + `｜平均超额 ${stockPct(st["buy_avg_excess5"])}`);
    if (Number(st["sell_count"] || 0)) {
      lines.push(`卖出统计：5日避跌 ${st["sell_avoid5"] ?? 0}/${st["sell_count"] ?? 0}`
        + `（${st["sell_avoid5_pct"] ?? 0}%）`);
    }
  }
  return lines.join("\n");
}

capability(
  "stock.list",
  "列出模拟股市的对局（模式 / 模拟日 / 状态 / 收益 / id）",
  {},
)(() => {
  try {
    const games = listGames(30);
    if (!games.length) return NO_GAME;
    const lines = ["模拟股市对局（最近的在前）："];
    for (const g of games.slice(0, 10)) {
      lines.push(`- ${g["name"] || "未命名"}｜${g["mode"] === "live" ? "实时" : "回放"}`
        + `｜模拟日 ${g["cursor_date"]}｜${g["status"] === "finished" ? "已结束" : "进行中"}`
        + `｜收益 ${stockPct(g["return_pct"])}｜id=${g["id"]}`);
    }
    return lines.join("\n");
  } catch (e) {
    return `❌ ${(e as Error).message ?? e}`;
  }
});

capability(
  "stock.state",
  "当前对局状态：模拟日、行情状态、观察池、我的资产与持仓、待成交、AI 决策情况",
  { game_id: "str?", detail: "int?" },
)((args) => {
  try {
    const gid = pickGame(args["game_id"]);
    if (!gid) return NO_GAME;
    return stateText(gameState(gid), Boolean(args["detail"]));
  } catch (e) {
    return `❌ ${(e as Error).message ?? e}`;
  }
});

capability(
  "stock.bars",
  "某只标的的近 N 日日 K 与买卖标注（含是谁下的单）",
  { game_id: "str?", symbol: "str?", days: "int?" },
)((args) => {
  try {
    const gid = pickGame(args["game_id"]);
    if (!gid) return NO_GAME;
    const st = gameState(gid);
    const names = namesOf(st);
    let sym = String(args["symbol"] ?? "").trim();
    if (!sym) {
      const watch = Array.isArray(st["symbols"]) ? st["symbols"] as Dict[] : [];
      if (!watch.length) return "本局没有可看的标的。";
      sym = String(watch[0]["symbol"] ?? "");
    }
    const days = Math.max(5, Math.min(intOr(args["days"], 15), MAX_BARS));
    const data = barsFor(gid, sym, days, "", true);
    const bars = Array.isArray(data) ? data : ((data["bars"] as Dict[]) ?? []);
    if (!bars.length) return "没有取到行情。";
    const asOf = Array.isArray(data) ? "" : String(data["as_of"] ?? "");
    const lines = [`${names[sym] || sym}（${sym}）近 ${bars.length} 日，截至 ${asOf}：`];
    for (const b of bars) {
      lines.push(`${b["date"]} 开${stockNum(b["open"], 3)} 高${stockNum(b["high"], 3)}`
        + ` 低${stockNum(b["low"], 3)} 收${stockNum(b["close"], 3)}`);
    }
    const marks = Array.isArray(data) ? [] : ((data["marks"] as Dict[]) ?? []);
    if (marks.length) {
      lines.push("成交标注：");
      for (const m of marks.slice(-20)) {
        lines.push(`- ${m["date"]} ${m["side"] === "buy" ? "买入" : "卖出"}`
          + ` ${Math.trunc(Number(m["qty"]) || 0)} 股 @${stockNum(m["price"], 3)}`
          + `（${m["player_kind"] === "human" ? "你" : (m["player_name"] || m["player_id"])}）`);
      }
    }
    return lines.join("\n");
  } catch (e) {
    return `❌ ${(e as Error).message ?? e}`;
  }
});

capability(
  "stock.analysis",
  "市场状态、盲预测命中率（按期限/标的/状态）、决策计分板、参考散户对照",
  { game_id: "str?" },
)((args) => {
  try {
    const gid = pickGame(args["game_id"]);
    if (!gid) return NO_GAME;
    return analysisText(analysisBundle(gid, "you"));
  } catch (e) {
    return `❌ ${(e as Error).message ?? e}`;
  }
});

capability(
  "stock.trades",
  "我的成交记录与 T+5 前向收益、超额，以及买入/卖出判断统计",
  { game_id: "str?", limit: "int?" },
)((args) => {
  try {
    const gid = pickGame(args["game_id"]);
    if (!gid) return NO_GAME;
    const limit = Math.max(1, Math.min(intOr(args["limit"], MAX_TRADES), 30));
    return tradesText(gid, limit);
  } catch (e) {
    return `❌ ${(e as Error).message ?? e}`;
  }
});

capability(
  "stock.brief",
  "模拟股市一页纸摘要：当前对局 + 资产持仓 + 行情状态 + 预测命中 + 计分板 + 参考散户",
  { game_id: "str?" },
)((args) => {
  try {
    const gid = pickGame(args["game_id"]);
    if (!gid) return NO_GAME;
    const st = gameState(gid);
    const bundle = analysisBundle(gid, "you");
    const text = [stateText(st), analysisText(bundle), tradesText(gid, 5)]
      .filter(Boolean).join("\n\n");
    return text.length > 2200 ? text.slice(0, 2200) + "\n…（已截断）" : text;
  } catch (e) {
    return `❌ ${(e as Error).message ?? e}`;
  }
});

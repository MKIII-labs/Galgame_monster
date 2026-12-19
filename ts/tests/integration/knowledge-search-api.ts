/**
 * 统一知识资产检索 API 验证（P3-2）：聚合笔记 / 知识库节点 / 会话记忆 / memory_items，
 * 以及旧接口 /api/notes/search、/api/kb/nodes 的兼容返回。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/knowledge-search-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "knowledge-search-token";
const SID = "s_ksearch";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-ksearch-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(join(dataDir, "notes"), { recursive: true });
mkdirSync(join(dataDir, "sessions"), { recursive: true });
mkdirSync(join(dataDir, "session_store"), { recursive: true });

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
  reminders_enabled: false,
  reminder_system_enabled: false,
}), "utf8");
writeFileSync(resolve(dataDir, "notes", "alpha.md"),
  "# alpha\n统一检索笔记内容 alpha\n", "utf8");
writeFileSync(resolve(dataDir, "notes", "beta.md"), "# beta\n无关内容\n", "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: SID, order: [SID], deleted: [], saved_at: 1,
}));
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), JSON.stringify({
  saved_at: 1,
  session: {
    id: SID, title: "检索会话", updated_at: 1, messages: [],
    use_memory: false, use_profile: false, scene: "general",
    sandbox: tmpRoot, agent_enabled: false, approval_mode: "full",
    kb_ids: [], ai_write: false,
    memory: {
      nodes: [{
        id: "sn1", title: "会话检索节点", content: "统一检索会话记忆 alpha",
        category: "事实", updated_at: 1000,
      }],
      edges: [],
    },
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
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // 1) 知识库节点
  const kbRes = await post(base, "/api/kb/create", { name: "检索知识库" });
  const kid = String(((kbRes["kb"] ?? {}) as Dict)["id"] ?? "");
  const saved = await post(base, "/api/kb/save", {
    id: kid,
    nodes: [{
      id: "kn1", title: "知识库检索节点", content: "统一检索知识库 alpha",
      category: "规则", tags: ["alpha"], aliases: [], notes: [],
    }],
    edges: [],
  });
  check("准备知识库节点", saved["ok"] === true && Boolean(kid), JSON.stringify(saved).slice(0, 200));

  // 2) 手动长期记忆
  const memAdd = await post(base, "/api/memory", {
    op: "add", text: "手动记忆 统一检索 alpha", type: "fact", target: "global",
  });
  check("准备长期记忆", memAdd["ok"] === true, JSON.stringify(memAdd).slice(0, 200));

  // 3) 统一检索：四类来源全部命中，结构统一
  const all = await post(base, "/api/knowledge/search", { q: "alpha", session_id: SID, limit: 50 });
  const items = (all["items"] as Dict[]) ?? [];
  const counts = (all["counts"] as Dict) ?? {};
  check("统一检索返回四类来源", all["ok"] === true
    && Number(counts["note"] ?? 0) >= 1 && Number(counts["kb_node"] ?? 0) === 1
    && Number(counts["session_node"] ?? 0) === 1 && Number(counts["memory"] ?? 0) >= 1
    && all["total"] === items.length,
    JSON.stringify({ counts, total: all["total"], items: items.length }));

  const first = items[0] ?? {};
  check("统一命中结构完整", typeof first["type"] === "string"
    && typeof first["id"] === "string" && typeof first["title"] === "string"
    && typeof first["snippet"] === "string" && typeof first["score"] === "number"
    && typeof first["source"] === "string" && typeof first["scope"] === "string",
    JSON.stringify(first).slice(0, 300));

  const noteHit = items.find((x) => x["type"] === "note");
  const kbHit = items.find((x) => x["type"] === "kb_node");
  const sessHit = items.find((x) => x["type"] === "session_node");
  const memHit = items.find((x) => x["type"] === "memory");
  check("笔记命中带路径", noteHit?.["path"] === "alpha.md" && noteHit?.["source"] === "notes",
    JSON.stringify(noteHit));
  check("知识库命中带 kb/node 与分类", kbHit?.["kb_id"] === kid
    && kbHit?.["node_id"] === "kn1" && kbHit?.["category"] === "规则",
    JSON.stringify(kbHit));
  check("会话记忆命中归属当前会话", sessHit?.["node_id"] === "sn1"
    && sessHit?.["scope"] === SID, JSON.stringify(sessHit));
  check("手动记忆命中", Boolean(memHit) && memHit?.["origin"] === "manual",
    JSON.stringify(memHit));

  // 镜像条目与直接来源重复时去重
  const mirrored = items.filter((x) => x["type"] === "memory"
    && ["kb", "session", "note"].includes(String(x["origin"] ?? "")));
  check("镜像记忆不重复出现", mirrored.length === 0, JSON.stringify(mirrored).slice(0, 300));

  // 4) 类型过滤
  const onlyNote = await post(base, "/api/knowledge/search", { q: "alpha", types: ["note"] });
  const onlyNoteItems = (onlyNote["items"] as Dict[]) ?? [];
  check("types 过滤笔记", onlyNote["ok"] === true && onlyNoteItems.length >= 1
    && onlyNoteItems.every((x) => x["type"] === "note")
    && Number(((onlyNote["counts"] ?? {}) as Dict)["kb_node"] ?? 0) === 0,
    JSON.stringify(onlyNote).slice(0, 300));
  const onlyKb = await post(base, "/api/knowledge/search", {
    q: "alpha", types: ["kb_node"], kb_ids: [kid],
  });
  check("types 过滤知识库并支持 kb_ids", ((onlyKb["items"] as Dict[]) ?? []).every(
    (x) => x["type"] === "kb_node" && x["kb_id"] === kid,
  ) && ((onlyKb["items"] as Dict[]) ?? []).length === 1, JSON.stringify(onlyKb).slice(0, 300));
  const noKb = await post(base, "/api/knowledge/search", {
    q: "alpha", types: ["kb_node"], kb_ids: ["kb_nope"],
  });
  check("kb_ids 不匹配时无结果", ((noKb["items"] as unknown[]) ?? []).length === 0,
    JSON.stringify(noKb).slice(0, 200));
  const onlyMem = await post(base, "/api/knowledge/search", { q: "alpha", types: "memory" });
  check("types 字符串过滤记忆", ((onlyMem["items"] as Dict[]) ?? []).every(
    (x) => x["type"] === "memory",
  ) && ((onlyMem["items"] as unknown[]) ?? []).length >= 1, JSON.stringify(onlyMem).slice(0, 300));

  // 5) 空查询：默认不返回；list=true 返回目录清单（# 引用菜单用）
  const emptySearch = await post(base, "/api/knowledge/search", { q: "" });
  check("空查询默认返回空", ((emptySearch["items"] as unknown[]) ?? []).length === 0
    && emptySearch["total"] === 0, JSON.stringify(emptySearch).slice(0, 200));
  const list = await post(base, "/api/knowledge/search", {
    q: "", list: true, session_id: SID, limit: 500,
    types: ["kb_node", "note", "session_node"],
  });
  const listItems = (list["items"] as Dict[]) ?? [];
  const listTypes = new Set(listItems.map((x) => String(x["type"])));
  check("list 模式返回目录清单", list["ok"] === true
    && listTypes.has("kb_node") && listTypes.has("note") && listTypes.has("session_node")
    && listItems.some((x) => x["path"] === "beta.md"),
    JSON.stringify({ types: [...listTypes], n: listItems.length }));

  // 6) 旧接口返回结构保持兼容
  const oldNotes = await post(base, "/api/notes/search", { q: "alpha" });
  const oldNoteHits = (oldNotes["hits"] as Dict[]) ?? [];
  check("旧笔记搜索保持兼容", oldNotes["ok"] === true && oldNoteHits.length >= 1
    && oldNoteHits.every((h) => typeof h["path"] === "string"
      && typeof h["name"] === "string" && typeof h["line"] === "number"
      && typeof h["snippet"] === "string")
    && oldNoteHits.some((h) => h["path"] === "alpha.md"),
    JSON.stringify(oldNotes).slice(0, 300));
  const oldKb = await post(base, "/api/kb/nodes", { q: "alpha" });
  const oldKbItems = (oldKb["items"] as Dict[]) ?? [];
  check("旧知识库节点检索保持兼容", oldKb["ok"] === true
    && oldKbItems.some((it) => it["kb"] === kid && it["node"] === "kn1"
      && it["title"] === "知识库检索节点" && it["category"] === "规则"),
    JSON.stringify(oldKb).slice(0, 300));
  const oldKbAll = await post(base, "/api/kb/nodes", {});
  check("旧知识库节点空查询列出全部", ((oldKbAll["items"] as unknown[]) ?? []).length >= 1,
    JSON.stringify(oldKbAll).slice(0, 200));

  if (failures.length) {
    console.log("FAIL knowledge-search-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   knowledge-search-api");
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

/**
 * 知识库 / 记忆 parity 的 TS 侧执行器（与 dump_knowledge_case.py 对偶）。
 * 父进程设置 GM_DATA_DIR 与 KNOW_CASE；结果以 ###RESULT### 之后的一行 JSON 输出。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { CONFIG_FILE, KB_DIR, KB_INDEX, PROFILE_FILE } from "../packages/shared/src/index.ts";
import { loadSession, loadSessions, saveSessions, findSession } from "../apps/server/src/domain/sessions.ts";
import {
  applyMemoryOps, memoryIndexBlock, retrieveMemory,
} from "../apps/server/src/domain/knowledge.ts";
import { defaultGraph, kbPath, loadKb } from "../apps/server/src/domain/kb.ts";
import { buildToolPrompt } from "../apps/server/src/domain/memTool.ts";

type Dict = Record<string, unknown>;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function writeJson(path: string, obj: unknown): void {
  writeFileSync(path, JSON.stringify(obj, null, 2), "utf8");
}

function setup(c: Dict): void {
  if (c["config"] !== undefined && c["config"] !== null) writeJson(CONFIG_FILE, c["config"]);
  if (c["profile"] !== undefined && c["profile"] !== null) writeJson(PROFILE_FILE, c["profile"]);
  const kbs = Array.isArray(c["kbs"]) ? (c["kbs"] as Dict[]) : [];
  if (kbs.length) {
    mkdirSync(KB_DIR, { recursive: true });
    const index: Dict = { kbs: [] };
    for (const kb of kbs) {
      const nodes = Array.isArray(kb["nodes"]) ? kb["nodes"] : [];
      const edges = Array.isArray(kb["edges"]) ? kb["edges"] : [];
      const data: Dict = {
        id: kb["id"], name: kb["name"] || "知识库",
        prompt: kb["prompt"] || "", families: [],
        layout_mode: "stable", layout_version: 1,
        nodes, edges, graph: defaultGraph(),
        created_at: 1, updated_at: 1,
      };
      writeJson(kbPath(String(kb["id"] ?? "")), data);
      (index["kbs"] as unknown[]).push({
        id: kb["id"], name: data["name"],
        ai_write: kb["ai_write"] !== false,
        created_at: 1, updated_at: 1, node_count: nodes.length,
      });
    }
    writeJson(KB_INDEX, index);
  }
}

function makeSession(c: Dict): Dict {
  const sess = isDict(c["session"]) ? (c["session"] as Dict) : {};
  const data = loadSessions();
  const row = data.sessions[0] as unknown as Dict;
  row["id"] = "s_know";
  row["title"] = "parity";
  row["updated_at"] = 1;
  row["messages"] = c["messages"] ?? [];
  row["memory"] = sess["memory"] ?? { nodes: [], edges: [] };
  for (const k of ["kb_ids", "ai_write", "use_profile", "use_memory"]) {
    if (k in sess) row[k] = sess[k];
  }
  saveSessions(data);
  const live = loadSessions(false);
  return findSession(live, "s_know") as unknown as Dict;
}

const c = JSON.parse(process.env.KNOW_CASE ?? "{}") as Dict;
setup(c);
let s = makeSession(c);

const out: Dict = {};
const ops = c["ops"];
if (Array.isArray(ops)) {
  const allowed = Array.isArray(c["allowed"]) ? (c["allowed"] as unknown[]) : [];
  const res = applyMemoryOps("s_know", allowed, ops);
  out["counts"] = res.counts;
  out["problems"] = res.problems;
  out["changed"] = res.changed;
  s = loadSession("s_know", false) as unknown as Dict;
}

out["memory"] = s["memory"] ?? {};
const kbOut: Dict = {};
for (const kb of (Array.isArray(c["kbs"]) ? (c["kbs"] as Dict[]) : [])) {
  const loaded = loadKb(kb["id"]) as Dict | null;
  kbOut[String(kb["id"] ?? "")] = {
    nodes: loaded?.["nodes"] ?? [],
    edges: loaded?.["edges"] ?? [],
  };
}
out["kbs"] = kbOut;

if (c["query"]) {
  const opts = isDict(c["retrieve_opts"]) ? (c["retrieve_opts"] as Dict) : {};
  out["retrieve"] = await retrieveMemory(s, c["query"], opts);
}
if (c["index"]) {
  const opts = isDict(c["index_opts"]) ? (c["index_opts"] as Dict) : {};
  out["index"] = memoryIndexBlock(s, opts);
}
if (c["tool_prompt"]) {
  const opts = isDict(c["tool_opts"]) ? (c["tool_opts"] as Dict) : {};
  const tp = buildToolPrompt(s, { parts: true, ...opts });
  out["tool"] = Array.isArray(tp) ? tp : [tp, ""];
}

void existsSync;
process.stdout.write("###RESULT###" + JSON.stringify(out));

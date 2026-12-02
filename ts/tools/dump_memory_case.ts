/** 统一记忆 parity 的 TS 侧执行器（与 dump_memory_case.py 对偶）。 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  CONFIG_FILE, KB_DIR, KB_INDEX, NOTES_DIR, PROFILE_FILE,
} from "../packages/shared/src/index.ts";

type Dict = Record<string, unknown>;

function writeJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2), "utf8");
}

const c = JSON.parse(process.env.MEM_CASE ?? "{}") as Dict;
const { initDb, getDb } = await import("../apps/server/src/domain/db.ts");
const { kbPath } = await import("../apps/server/src/domain/kb.ts");
const memory = await import("../apps/server/src/domain/memory.ts");
const sessions = await import("../apps/server/src/domain/sessions.ts");

initDb();

if (c["config"] !== undefined && c["config"] !== null) writeJson(CONFIG_FILE, c["config"]);
if (c["profile"] !== undefined && c["profile"] !== null) writeJson(PROFILE_FILE, c["profile"]);

const kbs = Array.isArray(c["kbs"]) ? (c["kbs"] as Dict[]) : [];
if (kbs.length) {
  mkdirSync(KB_DIR, { recursive: true });
  const index: Dict = { kbs: [] };
  for (const kb of kbs) {
    const nodes = Array.isArray(kb["nodes"]) ? kb["nodes"] : [];
    writeJson(kbPath(String(kb["id"] ?? "")), {
      id: kb["id"], name: kb["name"] || "知识库", prompt: kb["prompt"] || "",
      families: [], layout_mode: "stable", layout_version: 1,
      nodes, edges: kb["edges"] ?? [], graph: { repel: 9000, center: 0.3, link: 0.04, distance: 130 },
      created_at: 1, updated_at: 1,
    });
    (index["kbs"] as unknown[]).push({
      id: kb["id"], name: kb["name"] || "知识库", ai_write: true,
      created_at: 1, updated_at: 1, node_count: nodes.length,
    });
  }
  writeJson(KB_INDEX, index);
}

for (const [rel, content] of Object.entries((c["notes"] as Dict) ?? {})) {
  const p = resolve(NOTES_DIR, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, String(content), "utf8");
}

const sess = c["session"] as Dict | undefined;
if (sess) {
  const data = sessions.loadSessions();
  const row = data.sessions[0] as unknown as Dict;
  Object.assign(row, {
    id: sess["id"] || "s_mem", title: sess["title"] || "记忆", updated_at: 1,
    messages: [], memory: sess["memory"] ?? { nodes: [], edges: [] },
  });
  for (const k of ["kb_ids", "use_memory", "use_profile", "ai_write"]) {
    if (k in sess) row[k] = sess[k];
  }
  sessions.saveSessions(data);
  sessions.loadSessions(false);
}

const out: unknown[] = [];
for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  try {
    if (op === "reindex") {
      out.push(memory.reindex());
    } else if (op === "stats") {
      out.push(memory.stats());
    } else if (op === "search") {
      out.push(memory.search(step["query"] || "", {
        scope: String(step["scope"] || ""),
        sources: (step["sources"] as unknown[]) ?? null,
        limit: Number(step["limit"] || 20),
      }));
    } else if (op === "remember") {
      out.push(memory.remember(step["text"] || "", {
        type: String(step["type"] || "fact"),
        importance: Number(step["importance"] || 0.5),
        tags: String(step["tags"] || ""),
      }));
    } else if (op === "add") {
      out.push(memory.addMemory(step["text"] || "", {
        type: String(step["type"] || "fact"),
        target: String(step["target"] || "auto"),
        sessionId: String(step["session_id"] || ""),
        kbId: String(step["kb_id"] || ""),
        importance: Number(step["importance"] || 0.6),
        tags: String(step["tags"] || ""),
      }));
    } else if (op === "similar") {
      out.push(memory.similar(step["text"] || "", {
        target: String(step["target"] || "auto"),
        type: String(step["type"] || "fact"),
        sessionId: String(step["session_id"] || ""),
        kbId: String(step["kb_id"] || ""),
        limit: Number(step["limit"] || 3),
      }));
    } else if (op === "forget_first") {
      const row = getDb().query(
        "SELECT id FROM memory_items WHERE source=? ORDER BY rowid LIMIT 1",
      ).get(String(step["source"] || "manual")) as Dict | null;
      out.push(row ? memory.forget(row["id"]) : null);
    } else if (op === "context") {
      const sid = String(step["session_id"] || "");
      const s = sid
        ? sessions.findSession(sessions.loadSessions(false), sid) as unknown as Dict | null
        : null;
      out.push(memory.contextBlock(s, step["query"] || ""));
    } else if (op === "estimate") {
      out.push(memory.estimate(String(step["session_id"] || "")));
    } else {
      out.push({ error: `unknown op ${String(op)}` });
    }
  } catch (e) {
    out.push({ error: (e as Error).message });
  }
}

process.stdout.write("###RESULT###" + JSON.stringify(out));

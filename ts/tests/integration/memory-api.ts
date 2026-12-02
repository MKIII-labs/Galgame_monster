/**
 * /api/memory 端到端验证（TS 单侧）：搜索 / 写回 / 删除 / 索引统计。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/memory-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "memory-api-token";
const SID = "s_mem_api";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-memory-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "knowledge"), { recursive: true });
mkdirSync(resolve(dataDir, "notes", "docs"), { recursive: true });

const node = (id: string, title: string, content: string, category: string): Dict => ({
  id, title, content, category, tags: [], aliases: [], kind: "fact", locked: false,
  notes: [], x: null, y: null, created_at: 1, updated_at: 1, source: "user",
});

const raw = (rel: string, text: string): void => {
  const path = resolve(dataDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
};
const write = (rel: string, obj: unknown): void => raw(rel, JSON.stringify(obj, null, 2));

write("config.json", {
  chat_api_key: "", chat_context_limit: 128000, memory_llm_pick: false,
  hybrid_mode: "off", history_process_keep_turns: 0, history_process_digest: 0,
});
write("user_profile.json", { rules: [], auto_learn_enabled: false });
write("knowledge/index.json", {
  kbs: [{ id: "kb_x", name: "项目库", ai_write: true, created_at: 1, updated_at: 1, node_count: 2 }],
});
write("knowledge/kb_x.json", {
  id: "kb_x", name: "项目库", prompt: "", families: [], layout_mode: "stable",
  layout_version: 1, graph: {}, created_at: 1, updated_at: 1,
  nodes: [
    node("k_build", "构建脚本", "package.json 的 build 脚本", "事实"),
    node("k_rule", "构建规则", "先跑测试再构建", "规则"),
  ],
  edges: [],
});
raw("notes/docs/plan.md", "# 迁移计划\n\n先做记忆。\n");
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "记忆会话", updated_at: 1, messages: [],
    memory: {
      nodes: [node("n_cmd", "编译命令", "bun run build", "事实")],
      edges: [],
    },
    kb_ids: ["kb_x"], use_memory: true, use_profile: false, ai_write: true,
    scene: "general", agent_enabled: false, approval_mode: "ai",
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

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function mock(base: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}/api/memory`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function postPath(base: string, path: string, body: Dict): Promise<Dict> {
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

  const stats0 = await mock(base, { op: "stats" });
  check("初始索引为空", Number((stats0["stats"] as Dict)?.["total"] ?? -1) === 0,
    JSON.stringify(stats0["stats"]));

  const found = await mock(base, { op: "search", query: "构建", limit: 10 });
  const items = (found["items"] ?? []) as Dict[];
  check("搜索命中知识库", items.some((x) => x["source"] === "kb"),
    JSON.stringify(items.map((x) => x["source"])));
  const found2 = await mock(base, { op: "search", query: "编译", limit: 10 });
  check("搜索命中会话记忆", ((found2["items"] ?? []) as Dict[]).some((x) => x["source"] === "session"),
    JSON.stringify(found2["items"]));
  check("搜索后索引已建", Number((found["stats"] as Dict)?.["total"] ?? 0) >= 3,
    JSON.stringify(found["stats"]));

  const noteHit = await mock(base, { op: "search", query: "迁移", sources: ["note"] });
  check("笔记镜像可检索", ((noteHit["items"] ?? []) as Dict[]).some((x) => x["source"] === "note"),
    JSON.stringify(noteHit["items"]));

  const added = await mock(base, {
    op: "add", text: "任务结论\n编译产物在 dist", type: "fact",
    target: "session", session_id: SID,
  });
  check("写回会话成功", added["ok"] === true && added["target"] === "session",
    JSON.stringify(added));
  check("返回新节点 id", Boolean(added["node_id"]), String(added["node_id"]));

  const globalAdd = await mock(base, {
    op: "add", text: "全局：用户偏好简洁", type: "fact", target: "global",
  });
  const manualId = String((globalAdd["item"] as Dict)?.["id"] ?? "");
  check("全局记忆返回索引项", Boolean(manualId), JSON.stringify(globalAdd));

  // 写回会触发 ensureFresh(true) 重建镜像，旧搜索结果的 id 已失效：重新取一条镜像 id
  const fresh = await mock(base, { op: "search", query: "构建", limit: 10 });
  const freshItems = (fresh["items"] ?? []) as Dict[];
  const mirror = await mock(base, { op: "delete", id: String(freshItems[0]?.["id"] ?? "") });
  check("镜像条目不可删（403）", mirror["__status"] === 403, JSON.stringify(mirror));

  const del = await mock(base, { op: "delete", id: manualId });
  check("手动记忆可删", del["ok"] === true, JSON.stringify(del));

  const re = await mock(base, { op: "reindex" });
  check("重建索引返回统计", Number((re["result"] as Dict)?.["mirrored"] ?? 0) >= 1,
    JSON.stringify(re["result"]));

  // ---- get / save / estimate / undo ----
  const got = await postPath(base, "/api/memory/get", { session_id: SID });
  const gotMem = (got["memory"] ?? {}) as Dict;
  const gotNodes = (gotMem["nodes"] ?? []) as Dict[];
  check("memory/get 返回会话记忆", got["ok"] === true
    && gotNodes.length >= 1 && gotNodes.some((n) => n["id"] === "n_cmd")
    && ((got["kb_ids"] ?? []) as unknown[])[0] === "kb_x"
    && got["ai_write"] === true, JSON.stringify(got));

  const saved = await postPath(base, "/api/memory/save", {
    session_id: SID,
    memory: {
      nodes: [node("n_a", "A", "a", "事实"), node("n_b", "B", "b", "事实")],
      edges: [], layout_mode: "physics", layout_version: 5,
    },
  });
  const savedMem = (saved["memory"] ?? {}) as Dict;
  check("memory/save 写入", saved["ok"] === true
    && ((savedMem["nodes"] ?? []) as unknown[]).length === 2
    && savedMem["layout_mode"] === "physics" && savedMem["layout_version"] === 5,
  JSON.stringify(saved));

  const badSave = await postPath(base, "/api/memory/save", {
    session_id: SID, memory: { layout_mode: "weird", layout_version: 0 },
  });
  const badMem = (badSave["memory"] ?? {}) as Dict;
  check("memory/save 忽略非法布局", badMem["layout_mode"] === "physics"
    && badMem["layout_version"] === 1
    && ((badMem["nodes"] ?? []) as unknown[]).length === 2, JSON.stringify(badSave));

  const got2 = await postPath(base, "/api/memory/get", { session_id: SID });
  check("memory/get 读回保存结果",
    (((got2["memory"] as Dict)?.["nodes"] ?? []) as unknown[]).length === 2,
  JSON.stringify(got2));

  const est = await postPath(base, "/api/memory/estimate", { session_id: SID });
  check("memory/estimate 返回估算", est["ok"] === true
    && Number(est["inject_max_tokens"] ?? -1) >= 0
    && typeof est["session"] === "object", JSON.stringify(est));

  const undoBad = await postPath(base, "/api/memory/undo", {
    session_id: SID, token: "nope",
  });
  check("memory/undo 未知 token", undoBad["ok"] === false
    && Array.isArray((undoBad["sessions"] as Dict)?.["sessions"])
    && typeof undoBad["context"] === "object", JSON.stringify(undoBad));

  if (failures.length) {
    console.log("FAIL memory-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   memory-api");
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

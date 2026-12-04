/**
 * 知识库写接口的功能验证（TS 单侧）：create / save / write / export / stats /
 * delete / session bind。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/kb-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "kb-api-token";
const SID = "s_kb_api";
const NOTE_TS = 1700000000;   // 2023-11-14 UTC / 2023-11-15 东八区：按本地时区比较，避免 CI 时区不同误报

function localDate(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-kb-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "knowledge"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "知识库会话", updated_at: 1, messages: [], memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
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

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...body }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const created = await post(base, "/api/kb/create", { name: "测试库" });
  const kb = (created["kb"] ?? {}) as Dict;
  const kid = String(kb["id"] ?? "");
  check("创建知识库", created["ok"] === true && Boolean(kid) && kb["name"] === "测试库"
    && ((created["kbs"] ?? []) as unknown[]).length === 1, JSON.stringify(created));

  const saved = await post(base, "/api/kb/save", {
    id: kid,
    name: "测试库2",
    nodes: [{
      id: "n1", title: "T", content: "C", category: "规则",
      tags: ["x"], aliases: [], notes: [{ content: "补充", created_at: NOTE_TS }],
    }],
    edges: [],
    prompt: "提示",
    layout_mode: "physics",
    layout_version: 5,
  });
  const savedKb = (saved["kb"] ?? {}) as Dict;
  check("保存知识库", saved["ok"] === true && savedKb["name"] === "测试库2"
    && ((savedKb["nodes"] ?? []) as unknown[]).length === 1
    && savedKb["layout_mode"] === "physics" && savedKb["layout_version"] === 5
    && savedKb["prompt"] === "提示", JSON.stringify(saved));

  const nodes = await post(base, "/api/kb/nodes", { q: "t" });
  check("扁平节点检索", ((nodes["items"] ?? []) as Dict[]).some(
    (x) => x["kb"] === kid && x["title"] === "T" && x["category"] === "规则",
  ), JSON.stringify(nodes));

  const wr = await post(base, "/api/kb/write", { id: kid, ai_write: false });
  const wrKbs = (wr["kbs"] ?? []) as Dict[];
  check("AI 写开关", wr["ok"] === true && wrKbs[0]?.["ai_write"] === false,
    JSON.stringify(wr));

  const md = await post(base, "/api/kb/export", { id: kid, format: "markdown" });
  const mdText = String(md["content"] ?? "");
  check("导出 Markdown", md["ok"] === true && String(md["filename"]).endsWith(".md")
    && md["mime"] === "text/markdown" && mdText.includes("# 测试库2")
    && mdText.includes("## T") && mdText.includes("分类：规则")
    && mdText.includes("**补充**") && mdText.includes(`[${localDate(NOTE_TS)}] 补充`)
    && mdText.includes("generator: Galgame_monster"), mdText.slice(0, 200));

  const js = await post(base, "/api/kb/export", { id: kid, format: "json" });
  let jsObj: Dict = {};
  try {
    jsObj = JSON.parse(String(js["content"] ?? "{}")) as Dict;
  } catch {
    jsObj = {};
  }
  check("导出 JSON", js["ok"] === true && String(js["filename"]).endsWith(".json")
    && jsObj["name"] === "测试库2", JSON.stringify({ f: js["filename"] }));

  const memExport = await post(base, "/api/kb/export", { id: "session" });
  check("导出会话记忆", memExport["ok"] === true
    && String(memExport["content"]).includes("# 会话记忆"), JSON.stringify(memExport));

  const st = await post(base, "/api/kb/stats", { ids: [kid] });
  const stItem = ((st["items"] ?? []) as Dict[])[0] ?? {};
  check("读取成本估算", st["ok"] === true && stItem["nodes"] === 1
    && stItem["pinned_nodes"] === 1
    && Number((st["total"] as Dict)?.["nodes"] ?? 0) === 1
    && Number(st["inject_max_tokens"] ?? -1) >= 0, JSON.stringify(st));

  const bind = await post(base, "/api/session/bind", {
    id: SID, kb_ids: [kid], ai_write: false, use_profile: false, use_memory: false,
  });
  const bindSess = ((bind["sessions"] as Dict)?.["sessions"] as Dict[])?.[0] ?? {};
  check("会话绑定知识库", bind["ok"] === true
    && JSON.stringify(bindSess["kb_ids"]) === JSON.stringify([kid])
    && bindSess["ai_write"] === false && bindSess["use_profile"] === false
    && bindSess["use_memory"] === false, JSON.stringify(bindSess));

  const bindNo = await post(base, "/api/session/bind", { id: "nope" });
  check("绑定会话不存在 404", bindNo["__status"] === 404, JSON.stringify(bindNo));

  const del = await post(base, "/api/kb/delete", { id: kid });
  check("删除知识库", del["ok"] === true && ((del["kbs"] ?? []) as unknown[]).length === 0,
    JSON.stringify(del));

  const prof = await post(base, "/api/kb/create", { name: "用户画像" });
  const pid = String(((prof["kb"] ?? {}) as Dict)["id"] ?? "");
  const delProf = await post(base, "/api/kb/delete", { id: pid });
  check("系统库不可删除", delProf["ok"] === false
    && delProf["error"] === "系统库不可删除", JSON.stringify(delProf));

  const missing = await post(base, "/api/kb/get", { id: "kb_nope" });
  check("读取不存在 404", missing["__status"] === 404, JSON.stringify(missing));

  if (failures.length) {
    console.log("FAIL kb-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   kb-api");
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

/**
 * 批注 / 文献条目接口验证（TS 单侧）：doc get/save、anno list/save/delete/export/
 * excerpt。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/anno-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "anno-api-token";
const SID = "s_anno_api";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-anno-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "notes"), { recursive: true });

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
    id: SID, title: "批注会话", updated_at: 1, messages: [], memory: { nodes: [], edges: [] },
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
  const docKey = "out/paper.pdf";

  const ds = await post(base, "/api/doc/save", {
    path: docKey, title: "论文", authors: "A; B", year: 2020, venue: "某期刊", doi: "10.1/x",
  });
  const doc = (ds["doc"] ?? {}) as Dict;
  check("保存文献条目", ds["ok"] === true && doc["title"] === "论文"
    && JSON.stringify(doc["authors"]) === JSON.stringify(["A", "B"])
    && doc["year"] === 2020 && doc["venue"] === "某期刊", JSON.stringify(ds));

  const dg = await post(base, "/api/doc/get", { path: docKey });
  check("读取文献条目", ((dg["doc"] ?? {}) as Dict)["title"] === "论文", JSON.stringify(dg));

  const sa = await post(base, "/api/anno/save", {
    path: docKey, kind: "highlight", quote: "引用片段", comment: "点评",
    tags: ["t1"], page: 3,
  });
  const aid = String(sa["id"] ?? "");
  const items = (sa["items"] ?? []) as Dict[];
  const counts = (sa["counts"] ?? {}) as Dict;
  check("保存批注", sa["ok"] === true && Boolean(aid) && items.length === 1
    && items[0]["kind"] === "highlight" && items[0]["page"] === 3
    && JSON.stringify(items[0]["tags"]) === JSON.stringify(["t1"])
    && counts["total"] === 1 && counts["highlight"] === 1, JSON.stringify(sa));

  const byQ = await post(base, "/api/anno/list", { path: docKey, q: "点评" });
  check("关键词过滤", (((byQ["items"] ?? []) as unknown[]).length) === 1
    && ((byQ["counts"] ?? {}) as Dict)["total"] === 1, JSON.stringify(byQ));
  const byTag = await post(base, "/api/anno/list", { path: docKey, tag: "t1" });
  check("标签过滤", (((byTag["items"] ?? []) as unknown[]).length) === 1, JSON.stringify(byTag));
  const byKind = await post(base, "/api/anno/list", { path: docKey, kind: "note" });
  check("类型过滤", (((byKind["items"] ?? []) as unknown[]).length) === 0, JSON.stringify(byKind));

  const md = await post(base, "/api/anno/export", { path: docKey });
  const mdText = String(md["text"] ?? "");
  check("导出 Markdown", md["ok"] === true && String(md["name"]).endsWith("-批注.md")
    && mdText.startsWith("# 论文") && mdText.includes("> A, B (2020). 论文. 某期刊")
    && mdText.includes("- [highlight] p.3 · #t1") && mdText.includes("  > 引用片段")
    && mdText.includes("  点评"), mdText.slice(0, 220));

  const bib = await post(base, "/api/anno/export", { path: docKey, format: "bibtex" });
  const bibText = String(bib["text"] ?? "");
  check("导出 BibTeX", bib["ok"] === true && String(bib["name"]).endsWith(".bib")
    && bibText.includes("@misc{paper,")
    && bibText.includes("author = {A and B},")
    && bibText.includes("year = {2020},"), bibText);

  const ex = await post(base, "/api/anno/excerpt", {
    path: docKey, quote: "摘录段落", comment: "说明", page: 5,
  });
  const exCounts = (ex["counts"] ?? {}) as Dict;
  const noteRel = String(ex["note"] ?? "");
  check("摘录进笔记库", ex["ok"] === true && noteRel.startsWith("文献摘录/")
    && exCounts["total"] === 2 && exCounts["excerpt"] === 1
    && existsSync(resolve(dataDir, "notes", ...noteRel.split("/"))),
  JSON.stringify({ noteRel, counts: exCounts }));
  const noteBody = existsSync(resolve(dataDir, "notes", ...noteRel.split("/")))
    ? await Bun.file(resolve(dataDir, "notes", ...noteRel.split("/"))).text() : "";
  check("摘录笔记内容", noteBody.includes("## p.5 · ") && noteBody.includes("> 摘录段落")
    && noteBody.includes("说明"), noteBody.slice(0, 160));

  const dl = await post(base, "/api/anno/delete", { id: aid, path: docKey });
  check("删除批注", dl["ok"] === true
    && (((dl["items"] ?? []) as unknown[]).length) === 1
    && ((dl["counts"] ?? {}) as Dict)["total"] === 1, JSON.stringify(dl));

  const empty = await post(base, "/api/anno/save", { path: docKey });
  check("空批注 400", empty["__status"] === 400, JSON.stringify(empty));

  const noSess = await post(base, "/api/anno/list", { session_id: "nope", path: docKey });
  check("会话不存在 404", noSess["__status"] === 404, JSON.stringify(noSess));

  if (failures.length) {
    console.log("FAIL anno-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   anno-api");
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

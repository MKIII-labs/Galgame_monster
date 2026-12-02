/**
 * 会话导出 + 附件回传验证（TS 单侧）：
 * /api/session/export、/api/attach/get。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/session-export.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "session-export-token";
const SID = "s_export";
const TITLE = "会话/标题";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-session-export-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "uploads", SID), { recursive: true });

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
    id: SID,
    title: TITLE,
    updated_at: 1,
    messages: [
      { role: "system", content: "不该出现" },
      {
        role: "user",
        content: "hello",
        docs: [{ name: "doc.pdf", file: "doc.pdf" }],
        images: [{ name: "pic.png", file: "pic.png" }],
      },
      { role: "assistant", content: "answer", vision: "看到了猫" },
      { role: "assistant", content: "half", interrupted: true },
    ],
    memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});
writeFileSync(resolve(dataDir, "uploads", SID, "pic.png"), "PNGDATA", "utf8");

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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const ex = await post(base, "/api/session/export", { session_id: SID });
  check("导出会话", ex["ok"] === true && ex["filename"] === "会话_标题.md",
    JSON.stringify({ f: ex["filename"] }));
  const lines = String(ex["markdown"] ?? "").split("\n");
  check("导出时间行", /^- 导出时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(lines[2] ?? ""),
    lines[2]);
  const body = lines.filter((_, i) => i !== 2).join("\n");
  const want = [
    "# 会话/标题",
    "",
    "- 消息数：4",
    "",
    "### 我",
    "",
    "hello",
    "",
    "> 附件：doc.pdf",
    "",
    "![图片](uploads/pic.png)",
    "",
    "### AI",
    "",
    "answer",
    "",
    "> 图片识别：看到了猫",
    "",
    "### AI",
    "",
    "half",
    "",
    "> ⚠️ 这条回复曾被中断（可在应用里点「继续输出」）",
    "",
  ].join("\n");
  check("导出正文", body === want, JSON.stringify(body));

  const miss = await post(base, "/api/session/export", { session_id: "nope" });
  check("导出不存在 404", miss["__status"] === 404
    && miss["error"] === "会话不存在", JSON.stringify(miss));

  // ---- 附件回传 ----
  const res = await fetch(`${base}/api/attach/get`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, name: "pic.png" }),
  });
  const buf = await res.text();
  check("附件字节", res.status === 200 && buf === "PNGDATA", buf);
  check("附件 Content-Type", res.headers.get("content-type") === "image/png",
    String(res.headers.get("content-type")));

  for (const bad of ["../s_a/pic.png", "a/b.png", "nope.png", ""]) {
    const r = await post(base, "/api/attach/get", { session_id: SID, name: bad });
    check(`附件拒绝 ${bad || "(空)"}`, r["__status"] === 404
      && r["error"] === "not found", JSON.stringify(r));
  }

  if (failures.length) {
    console.log("FAIL session-export");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   session-export");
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

/**
 * 划词问答接口验证（TS 单侧）：/api/ask|aside/threads 与 stream 的校验分支。
 * 不调用真实模型：只覆盖线程存储与参数校验。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/ask-api.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "ask-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-ask-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
  aside_enabled: true,
}), "utf8");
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 线程 ----
  const empty = await post(base, "/api/ask/threads", { session_id: "s1" });
  check("空线程", empty["ok"] === true && empty["scope"] === "session:s1"
    && JSON.stringify(empty["threads"]) === "[]", JSON.stringify(empty));

  const created = await post(base, "/api/ask/threads", {
    op: "create",
    session_id: "s1",
    selection: { text: "选中的一段代码\n第二行", role: "ai", msg_index: 3 },
    include_message: true,
    message_text: "完整消息",
    anchor: "a1",
  });
  const thread = (created["thread"] ?? {}) as Dict;
  const tid = String(thread["id"] ?? "");
  check("新建线程", created["ok"] === true && created["scope"] === "session:s1"
    && tid.startsWith("as_") && thread["title"] === "选中的一段代码 第二行"
    && thread["source"] === "chat" && thread["anchor"] === "a1"
    && thread["include_message"] === true && thread["message_text"] === "完整消息"
    && JSON.stringify(thread["history"]) === "[]", JSON.stringify(created));

  const listed = await post(base, "/api/ask/threads", { session_id: "s1" });
  check("线程列表", ((listed["threads"] as Dict[]) ?? []).length === 1
    && (listed["threads"] as Dict[])[0]?.["id"] === tid, JSON.stringify(listed));

  const renamed = await post(base, "/api/ask/threads", {
    op: "rename", session_id: "s1", thread_id: tid, title: "新标题",
  });
  check("重命名线程", renamed["ok"] === true
    && (renamed["thread"] as Dict)?.["title"] === "新标题", JSON.stringify(renamed));
  const renameMiss = await post(base, "/api/ask/threads", {
    op: "rename", session_id: "s1", thread_id: "as_nope", title: "x",
  });
  check("重命名不存在", renameMiss["ok"] === false
    && renameMiss["thread"] === null, JSON.stringify(renameMiss));

  const byDoc = await post(base, "/api/ask/threads", {
    op: "create", source: "reader", doc_key: "out/a.pdf",
    selection: { text: "文档片段" },
  });
  check("按文档分组", byDoc["ok"] === true && byDoc["scope"] === "doc:out/a.pdf",
    JSON.stringify(byDoc));
  const docThreads = await post(base, "/api/ask/threads", {
    source: "reader", doc_key: "out/a.pdf",
  });
  check("文档线程隔离", ((docThreads["threads"] as Dict[]) ?? []).length === 1,
    JSON.stringify(docThreads));

  const asideList = await post(base, "/api/aside/threads", { session_id: "s1" });
  check("旧旁注接口默认 scope", asideList["ok"] === true
    && asideList["scope"] === "session:s1"
    && ((asideList["threads"] as Dict[]) ?? []).length === 1, JSON.stringify(asideList));

  const badOp = await post(base, "/api/ask/threads", { op: "nope", session_id: "s1" });
  check("未知线程操作", badOp["ok"] === false
    && String(badOp["error"]).includes("未知操作"), JSON.stringify(badOp));

  // ---- stream 校验 ----
  const emptySel = await post(base, "/api/ask/stream", { session_id: "s1", question: "为什么" });
  check("缺选中内容 400", emptySel["__status"] === 400
    && emptySel["error"] === "选中内容或问题为空", JSON.stringify(emptySel));
  const emptyQ = await post(base, "/api/ask/stream", {
    session_id: "s1", selection: { text: "代码" },
  });
  check("缺问题 400", emptyQ["__status"] === 400
    && emptyQ["error"] === "选中内容或问题为空", JSON.stringify(emptyQ));

  const noKey = await post(base, "/api/aside/stream", {
    session_id: "s1", question: "这是什么", selection: { text: "代码" },
  });
  check("没有密钥 400", noKey["__status"] === 400
    && noKey["error"] === "请先在「设置 → 模型接入」填写密钥", JSON.stringify(noKey));

  check("线程文件落盘", resolve(dataDir, "aside.json").length > 0
    && String(readFileSync(resolve(dataDir, "aside.json"), "utf8")).includes(tid));

  const del = await post(base, "/api/ask/threads", {
    op: "delete", session_id: "s1", thread_id: tid,
  });
  check("删除线程", del["ok"] === true, JSON.stringify(del));
  const gone = await post(base, "/api/ask/threads", { session_id: "s1" });
  check("删除后列表为空", ((gone["threads"] as Dict[]) ?? []).length === 0,
    JSON.stringify(gone));

  if (failures.length) {
    console.log("FAIL ask-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   ask-api");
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

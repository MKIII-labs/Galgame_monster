/**
 * 附件解析 / 图片识别接口验证（TS 单侧）：
 * attach/text 预览、attach/reparse 重解析并落会话、recognize 追加图片描述。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/attach-recognize-api.ts
 */
import { Buffer } from "node:buffer";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { strToU8, zipSync } from "fflate";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "attach-token";
const SID = "s_attach";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-attach-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "uploads", SID), { recursive: true });

function zip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) entries[k] = strToU8(v);
  return zipSync(entries);
}

const docx = zip({
  "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>张三的简历</w:t></w:r></w:p>"
    + "<w:p><w:r><w:t>教育背景</w:t></w:r></w:p></w:body></w:document>",
});
const xlsx = zip({
  "xl/sharedStrings.xml": "<sst><si><t>姓名</t></si><si><t>分数</t></si>"
    + "<si><t>张三</t></si></sst>",
  "xl/worksheets/sheet1.xml": "<worksheet><sheetData>"
    + '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>'
    + '<row><c t="s"><v>2</v></c><c><v>95</v></c></row>'
    + "</sheetData></worksheet>",
});
writeFileSync(resolve(dataDir, "uploads", SID, "resume.docx"), docx);
writeFileSync(resolve(dataDir, "uploads", SID, "data.xlsx"), xlsx);

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ chat_api_key: "" }, null, 2));
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
);
const sessionPath = resolve(dataDir, "session_store", `${SID}.json`);
writeFileSync(sessionPath, JSON.stringify({
  saved_at: 1,
  session: {
    id: SID, title: "附件", updated_at: 1,
    messages: [
      {
        role: "user", content: "看看简历",
        docs: [
          { file: "resume.docx", name: "resume.docx" },
          { file: "missing.txt", name: "missing.txt" },
        ],
        doc_text: "旧内容",
      },
      {
        role: "user", content: "看看表格",
        doc: { file: "data.xlsx", name: "data.xlsx" },
      },
    ],
    use_memory: false, use_profile: false, scene: "general",
    sandbox: tmpRoot, agent_enabled: true, approval_mode: "full",
  },
}, null, 2));

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    await req.json();
    return Response.json({
      choices: [{ message: { role: "assistant", content: "一张风景照片" } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });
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

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function savedSession(): Dict {
  const raw = JSON.parse(readFileSync(sessionPath, "utf8")) as Dict;
  return raw["session"] as Dict;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---------------------------------------------------------------- attach/text
  const docxText = await post(base, "/api/attach/text", { session_id: SID, name: "resume.docx" });
  check("预览 docx", docxText["ok"] === true
    && String(docxText["text"]).includes("张三的简历")
    && docxText["truncated"] === false, JSON.stringify(docxText).slice(0, 300));

  const xlsxText = await post(base, "/api/attach/text", { session_id: SID, name: "data.xlsx" });
  check("预览 xlsx", xlsxText["ok"] === true
    && String(xlsxText["text"]).includes("姓名\t分数")
    && String(xlsxText["text"]).includes("张三\t95"), JSON.stringify(xlsxText).slice(0, 300));

  const missing = await post(base, "/api/attach/text", { session_id: SID, name: "nope.txt" });
  check("附件不存在 404", missing["__status"] === 404
    && missing["error"] === "not found", JSON.stringify(missing));

  const traversal = await post(base, "/api/attach/text", { session_id: SID, name: "../x.txt" });
  check("拒绝目录穿越", traversal["__status"] === 404, JSON.stringify(traversal));

  // ---------------------------------------------------------------- attach/reparse
  const badIndex = await post(base, "/api/attach/reparse", {
    session_id: SID, index: "x",
  });
  check("坏 index", badIndex["__status"] === 400 && badIndex["error"] === "bad index",
    JSON.stringify(badIndex));

  const noSession = await post(base, "/api/attach/reparse", {
    session_id: "s_nope", index: 0,
  });
  check("会话不存在", noSession["__status"] === 404 && noSession["error"] === "会话不存在",
    JSON.stringify(noSession));

  const noAttach = await post(base, "/api/attach/reparse", {
    session_id: SID, index: 99,
  });
  check("找不到附件", noAttach["__status"] === 404 && noAttach["error"] === "找不到附件",
    JSON.stringify(noAttach));

  const reDocx = await post(base, "/api/attach/reparse", {
    session_id: SID, index: 0, doc_index: 0,
  });
  check("重解析 docs[0]", reDocx["ok"] === true
    && Number(reDocx["chars"]) > 0 && reDocx["warn"] === "",
  JSON.stringify(reDocx).slice(0, 200));

  const afterDocx = savedSession();
  const msgs = afterDocx["messages"] as Dict[];
  const docs = msgs[0]["docs"] as Dict[];
  check("会话落库 docs.text / doc_text", String(docs[0]["text"]).includes("张三的简历")
    && String(msgs[0]["doc_text"]).includes("张三的简历")
    && Number(docs[0]["chars"]) > 0, JSON.stringify(msgs[0]).slice(0, 300));

  const reXlsx = await post(base, "/api/attach/reparse", {
    session_id: SID, index: 1, doc_index: 0,
  });
  const afterXlsx = savedSession();
  const legacyDoc = ((afterXlsx["messages"] as Dict[])[1]["doc"]) as Dict;
  check("兼容旧单 doc 结构", reXlsx["ok"] === true
    && String(legacyDoc["text"]).includes("张三\t95"), JSON.stringify(legacyDoc).slice(0, 200));

  // 缺文件：解析失败写 error，但接口仍 200
  const gone = await post(base, "/api/attach/reparse", {
    session_id: SID, index: 0, doc_index: 1,
  });
  check("附件已不存在", gone["ok"] === false
    && gone["error"] === "附件文件已不存在", JSON.stringify(gone));
  const afterGone = savedSession();
  const docsGone = ((afterGone["messages"] as Dict[])[0]["docs"]) as Dict[];
  check("缺附件不覆盖已有正文", String(docsGone[0]["text"]).includes("张三的简历"),
    JSON.stringify(docsGone).slice(0, 200));

  // ---------------------------------------------------------------- recognize
  const noData = await post(base, "/api/recognize", { session_id: SID });
  check("未收到图片", noData["ok"] === false
    && noData["text"] === "⚠️ 未收到图片数据", JSON.stringify(noData));

  writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
    chat_api_key: "stub-key",
    chat_url: `http://127.0.0.1:${stub.port}/v1`,
    chat_model: "stub-model",
  }, null, 2));
  const rec = await post(base, "/api/recognize", {
    session_id: SID, mime: "image/png", data: PNG.toString("base64"),
  });
  const recSessions = (rec["sessions"] as Dict) ?? {};
  check("识图并追加消息", rec["ok"] === true && rec["text"] === "一张风景照片"
    && Array.isArray(recSessions["sessions"]) && recSessions["current"] === SID,
  JSON.stringify(rec).slice(0, 300));

  const afterRec = savedSession();
  const last = (afterRec["messages"] as Dict[]).at(-1) ?? {};
  check("图片描述写进会话", String(last["content"])
    .includes("用户上传了一张图片，图片内容为：\n一张风景照片"),
  JSON.stringify(last).slice(0, 200));

  if (failures.length) {
    console.log("FAIL attach-recognize-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   attach-recognize-api");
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
    stub.stop(true);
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

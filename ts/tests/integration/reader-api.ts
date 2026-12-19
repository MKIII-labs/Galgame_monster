/**
 * 阅读器接口验证（TS 单侧）：PDF 解析 / 全文查找 / 原始字节。
 * PDF 由测试内生成（最小合法文件），不依赖外部工具。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/reader-api.ts
 */
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { strToU8, zipSync } from "fflate";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "reader-api-token";
const SID = "s_reader_api";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-reader-api-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

/** 生成一份最小合法 PDF（带正确 xref 偏移）。 */
function makePdf(lines: string[]): Uint8Array {
  const content = lines.map((ln, i) =>
    `BT /F1 18 Tf 72 ${720 - i * 20} Td (${ln}) Tj ET`).join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
      + "/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const pdfBytes = makePdf(["Hello Reader", "Second line here"]);
writeFileSync(resolve(box, "doc.pdf"), pdfBytes);
writeFileSync(resolve(box, "page.txt"), "not a pdf\n", "utf8");
// 聊天附件位于 data/uploads/<sid>/：验证阅读器 @upload/ 前缀可直接打开
mkdirSync(resolve(dataDir, "uploads", SID), { recursive: true });
writeFileSync(resolve(dataDir, "uploads", SID, "attach.pdf"), makePdf(["Hello Upload"]));
writeFileSync(resolve(box, "fake.docx"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

/** 生成一份最小合法 docx（word/document.xml 里每段一个 <w:p>）。 */
function makeDocx(paras: string[]): Uint8Array {
  const body = paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("");
  return zipSync({
    "word/document.xml": strToU8(`<w:document><w:body>${body}</w:body></w:document>`),
  });
}

writeFileSync(resolve(box, "paper.docx"), makeDocx([
  "Attention Is All You Need",
  "这是第一段正文，内容用于验证 Word 阅读流。",
  "这是第二段正文。",
]));

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: "阅读", updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: "general",
      sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }, null, 2),
  "utf8",
);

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
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const opened = await post(base, "/api/reader/open", { path: "doc.pdf", lang: "zh" });
  const blocks = (opened["blocks"] as Dict[]) ?? [];
  const bid = String(blocks[0]?.["id"] ?? "");
  check("打开 PDF", opened["ok"] === true && opened["file_type"] === "pdf"
    && opened["pages"] === 1 && opened["parsed_pages"] === 1
    && blocks.length === 1 && /^p1b[0-9a-f]{10}$/.test(String(blocks[0]?.["id"]))
    && blocks[0]?.["page"] === 1 && blocks[0]?.["kind"] === "text"
    && blocks[0]?.["text"] === "Hello Reader Second line here"
    && blocks[0]?.["size"] === 9.9
    && Array.isArray(opened["sizes"]) && (opened["sizes"] as unknown[]).length === 1,
    JSON.stringify({ opened, blocks }));

  const autoDoc = opened["document"] as Dict | null;
  check("打开结果附带空翻译与批注（文献信息自动补全）", JSON.stringify(opened["translations"]) === "{}"
    && opened["formula_ai"] === false
    && Array.isArray(opened["annotations"])
    && (opened["annotations"] as unknown[]).length === 0
    && Boolean(autoDoc) && String(autoDoc?.["title"]).includes("Hello Reader")
    && Array.isArray(autoDoc?.["authors"]), JSON.stringify({
      t: opened["translations"], a: opened["annotations"], d: opened["document"],
    }));

  const forced = await post(base, "/api/reader/open", { path: "doc.pdf", force: true });
  check("强制重解析", forced["ok"] === true
    && ((forced["blocks"] as Dict[]) ?? []).length === 1, JSON.stringify(forced).slice(0, 200));

  // 扫描件 OCR 与附件/能力共用 docRead.ocrPdf；有文本层的 PDF 应保持原样、不触发 OCR
  const ocrNoop = await post(base, "/api/reader/open", { path: "doc.pdf", ocr: true, force: true });
  check("OCR 选项对文本层 PDF 无副作用", ocrNoop["ok"] === true
    && ocrNoop["ocr_used"] === undefined
    && ((ocrNoop["scan_pages"] as unknown[]) ?? []).length === 0
    && ((ocrNoop["blocks"] as Dict[]) ?? []).length === 1,
    JSON.stringify({ ok: ocrNoop["ok"], used: ocrNoop["ocr_used"], scan: ocrNoop["scan_pages"] }));

  // 聊天附件统一入口：@upload/<文件名> 走 data/uploads/<sid>/
  const upOpen = await post(base, "/api/reader/open", { path: "@upload/attach.pdf" });
  check("阅读器打开聊天附件", upOpen["ok"] === true && upOpen["file_type"] === "pdf"
    && upOpen["name"] === "attach.pdf"
    && ((upOpen["blocks"] as Dict[]) ?? []).some((b) => String(b["text"]).includes("Hello Upload")),
    JSON.stringify({ ok: upOpen["ok"], name: upOpen["name"], err: upOpen["error"] }));
  const upFile = await fetch(`${base}/api/reader/file`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, path: "@upload/attach.pdf" }),
    signal: AbortSignal.timeout(30_000),
  });
  const upBytes = new Uint8Array(await upFile.arrayBuffer());
  check("阅读器原始字节支持聊天附件", upFile.status === 200
    && upBytes.length > 0 && String.fromCharCode(...upBytes.slice(0, 5)) === "%PDF-", String(upFile.status));
  const upBad = await post(base, "/api/reader/open", { path: "@upload/../secret.pdf" });
  check("附件路径拒绝目录穿越", upBad["ok"] === false && upBad["__status"] === 400,
    JSON.stringify(upBad));

  const found = await post(base, "/api/reader/search", { path: "doc.pdf", q: "second" });
  const hits = (found["items"] as Dict[]) ?? [];
  check("全文查找", found["ok"] === true && found["total"] === 1 && hits.length === 1
    && hits[0]?.["page"] === 1 && hits[0]?.["block_id"] === bid
    && hits[0]?.["quote"] === "Second"
    && String(hits[0]?.["snippet"]).includes("Hello Reader"),
    JSON.stringify(found));

  const crossLine = await post(base, "/api/reader/search", { path: "doc.pdf", q: "readersecond" });
  const ch = ((crossLine["items"] as Dict[]) ?? [])[0] ?? {};
  check("跨行归一化命中", crossLine["total"] === 1
    && String(ch["quote"]).includes("Reader Second"), JSON.stringify(crossLine));

  const none = await post(base, "/api/reader/search", { path: "doc.pdf", q: "machine learning" });
  check("无命中", none["ok"] === true && none["total"] === 0
    && (none["items"] as unknown[]).length === 0, JSON.stringify(none));

  const emptyQ = await post(base, "/api/reader/search", { path: "doc.pdf", q: "   " });
  check("空查询", emptyQ["ok"] === true && emptyQ["total"] === 0
    && emptyQ["truncated"] === false, JSON.stringify(emptyQ));

  const fileRes = await fetch(`${base}/api/reader/file`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, path: "doc.pdf" }),
  });
  const fileBytes = new Uint8Array(await fileRes.arrayBuffer());
  check("原始字节", fileRes.status === 200
    && fileRes.headers.get("content-type") === "application/pdf"
    && fileBytes.length === pdfBytes.length
    && new TextDecoder().decode(fileBytes.subarray(0, 5)) === "%PDF-",
    JSON.stringify({ len: fileBytes.length, want: pdfBytes.length }));

  const txt = await post(base, "/api/reader/open", { path: "page.txt" });
  check("非 PDF 400", txt["__status"] === 400
    && txt["error"] === "只能打开 PDF / Word / PPT 文件", JSON.stringify(txt));

  const docx = await post(base, "/api/reader/open", { path: "fake.docx" });
  check("损坏 Word 解析失败", docx["__status"] === 400
    && String(docx["error"]).includes("这个文档没提取到文本"), JSON.stringify(docx));

  const word = await post(base, "/api/reader/open", { path: "paper.docx" });
  const wordBlocks = (word["blocks"] as Dict[]) ?? [];
  check("打开 Word（段落流）", word["ok"] === true && word["file_type"] === "docx"
    && word["pages"] === 1 && wordBlocks.length === 3
    && wordBlocks[0]?.["kind"] === "heading"
    && wordBlocks[0]?.["text"] === "Attention Is All You Need"
    && String(word["warn"]).includes("版面已降级"), JSON.stringify(word).slice(0, 400));

  const missing = await post(base, "/api/reader/open", { path: "nope.pdf" });
  check("文件不存在 400", missing["__status"] === 400
    && missing["error"] === "文件不存在：nope.pdf", JSON.stringify(missing));

  const traversal = await post(base, "/api/reader/open", { path: "../../etc/passwd" });
  check("越界 400", traversal["__status"] === 400
    && String(traversal["error"]).includes("沙箱"), JSON.stringify(traversal));

  const noSess = await fetch(`${base}/api/reader/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: "s_nope", path: "doc.pdf" }),
  });
  const noSessData = await noSess.json() as Dict;
  check("会话不存在 404", noSess.status === 404
    && noSessData["error"] === "会话不存在", JSON.stringify(noSessData));

  // ---- 术语表 ----
  const gsave = await post(base, "/api/reader/glossary", {
    path: "doc.pdf", lang: "zh", action: "save",
    terms: [
      { src: "machine learning", dst: "机器学习" },
      { src: "machine learning", dst: "重复项" },
      { src: "", dst: "空" },
    ],
  });
  const gterms = (gsave["terms"] as Dict[]) ?? [];
  check("保存术语表", gsave["ok"] === true && gterms.length === 1
    && gterms[0]?.["src"] === "machine learning" && gterms[0]?.["dst"] === "机器学习",
    JSON.stringify(gsave));

  const gload = await post(base, "/api/reader/glossary", { path: "doc.pdf", lang: "zh" });
  check("读取术语表", gload["ok"] === true
    && ((gload["terms"] as Dict[]) ?? []).length === 1
    && (gload["terms"] as Dict[])[0]?.["dst"] === "机器学习", JSON.stringify(gload));

  const gregen = await post(base, "/api/reader/glossary", {
    path: "doc.pdf", lang: "zh", action: "regenerate",
  });
  // 没有密钥时不做模型调用，返回空表而不是报错
  check("术语表重新生成（无密钥）", gregen["ok"] === true
    && Array.isArray(gregen["terms"]), JSON.stringify(gregen));

  // ---- 阅读器批注 ----
  const asave = await post(base, "/api/reader/anno/save", {
    path: "doc.pdf", block_id: bid, page: 1, quote: "Hello",
    answer: "这是回答", question: "什么意思？",
  });
  const aitems = (asave["items"] as Dict[]) ?? [];
  const aid = String(asave["id"] ?? "");
  check("保存批注", asave["ok"] === true && aid.length > 0 && aitems.length === 1
    && aitems[0]?.["id"] === aid && aitems[0]?.["page"] === 1
    && aitems[0]?.["block_id"] === bid && aitems[0]?.["side"] === "src"
    && aitems[0]?.["kind"] === "qa" && aitems[0]?.["answer"] === "这是回答",
    JSON.stringify(asave));

  const aempty = await post(base, "/api/reader/anno/save", { path: "doc.pdf" });
  check("空批注 400", aempty["__status"] === 400
    && aempty["error"] === "批注内容不能为空", JSON.stringify(aempty));

  const adel = await post(base, "/api/reader/anno/delete", { path: "doc.pdf", id: aid });
  check("删除批注", adel["ok"] === true
    && ((adel["items"] as Dict[]) ?? []).length === 0, JSON.stringify(adel));

  const amiss = await post(base, "/api/reader/anno/save", { path: "nope.pdf", answer: "x" });
  check("批注文件不存在 400", amiss["__status"] === 400
    && amiss["error"] === "文件不存在", JSON.stringify(amiss));

  // ---- 选中片段翻译 / 取消 ----
  const selEmpty = await post(base, "/api/reader/selection", { text: "  " });
  check("选区为空 400", selEmpty["__status"] === 400
    && selEmpty["error"] === "没有选中文字", JSON.stringify(selEmpty));
  const selNoKey = await post(base, "/api/reader/selection", { text: "Hello world" });
  check("选区无密钥 500", selNoKey["__status"] === 500
    && selNoKey["error"] === "模型调用失败：未配置聊天接口密钥", JSON.stringify(selNoKey));

  const canceled = await post(base, "/api/reader/cancel", { job_id: "rd_x" });
  check("取消任务（无 job）", canceled["ok"] === false, JSON.stringify(canceled));

  // 缓存文件落在 data/reader/<key>/ts-blocks-v1.json，且与 Python 缓存文件不冲突
  const cacheDir = resolve(dataDir, "reader");
  let cacheCount = 0;
  try {
    for (const ent of readdirSync(cacheDir, { withFileTypes: true })) {
      if (ent.isDirectory() && existsSync(join(cacheDir, ent.name, "ts-blocks-v1.json"))) {
        cacheCount += 1;
      }
    }
  } catch {
    cacheCount = 0;
  }
  check("解析缓存写入", cacheCount === 3, String(cacheCount));

  if (failures.length) {
    console.log("FAIL reader-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   reader-api");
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

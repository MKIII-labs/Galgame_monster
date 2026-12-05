/**
 * IDE 工具链验证（TS 单侧）：全局替换 / 格式化 / ruff / gcc / 工具状态。
 * 外部工具（ruff/gcc/clang-format）缺失时只校验降级口径，不假定环境。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/ide-tools.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "ide-tools-token";
const SID = "s_ide_tools";
const SID2 = "s_ide_tools_2";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-ide-tools-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(box, "sub"), { recursive: true });
writeFileSync(resolve(box, "a.txt"), "hello world\nHELLO\n", "utf8");
writeFileSync(resolve(box, "b.md"), "hello\n", "utf8");
writeFileSync(resolve(box, "sub", "c.txt"), "hello\n", "utf8");
writeFileSync(resolve(box, ".env"), "hello=1\n", "utf8");
writeFileSync(resolve(box, "bin.dat"), Buffer.from([0xff, 0xfe, 0xfd, 0x0a]));
writeFileSync(resolve(box, "a.py"), "x=1\n", "utf8");
writeFileSync(resolve(box, "c1.c"), "int main(void){return 0;}\n", "utf8");
writeFileSync(
  resolve(box, "doc.tex"),
  "\\documentclass{article}\n\\begin{document}\n\\section{引言}\n"
    + "\\subsection{背景}\n\\end{document}\n",
  "utf8",
);
writeFileSync(resolve(box, "chap.tex"), "\\section{只有章节}\n", "utf8");
writeFileSync(
  resolve(box, "x.tex"),
  "\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n",
  "utf8",
);
writeFileSync(resolve(box, "x.aux"), "aux\n", "utf8");
writeFileSync(resolve(box, "x.log"), "log\n", "utf8");
writeFileSync(resolve(box, "x.pdf"), "pdf\n", "utf8");
writeFileSync(
  resolve(box, "index.html"),
  "<!DOCTYPE html><html><body><h1>Hi</h1></body></html>\n",
  "utf8",
);

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000, agent_acceptance_review: false, agent_plan_review: false,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID, SID2], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: "IDE", updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: "general",
      sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID2}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID2, title: "IDE 2", updated_at: 1, messages: [],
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
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function fileMap(res: Dict): Map<string, Dict> {
  return new Map(((res["files"] as Dict[]) ?? []).map((f) => [String(f["path"]), f]));
}

/** 读 SSE，直到累计文本满足条件或超时；返回累计文本。 */
async function readSse(
  url: string,
  pred: (text: string) => boolean,
  timeoutMs = 15_000,
): Promise<string> {
  const ac = new AbortController();
  const res = await fetch(url, { signal: ac.signal, headers: { "X-Auth-Token": TOKEN } });
  const reader = res.body?.getReader();
  if (!reader) return "";
  const dec = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buf = "";
  let text = "";
  try {
    for (;;) {
      if (Date.now() > deadline) break;
      const wait = new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      });
      const chunk = await Promise.race([reader.read(), wait]);
      if (chunk === null) break;
      if (chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      const blocks = buf.split("\n\n");
      buf = blocks.pop() ?? "";
      for (const block of blocks) {
        if (!block.startsWith("data: ")) continue;
        try {
          const obj = JSON.parse(block.slice(6)) as Dict;
          text += String(obj["text"] ?? "");
        } catch {
          /* ignore */
        }
      }
      if (pred(text)) break;
    }
  } finally {
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  return text;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 工具状态 ----
  const st = await post(base, "/api/ide/tools/status", {});
  const tools = (st["tools"] ?? {}) as Dict;
  check("工具状态", st["ok"] === true
    && ["python", "ruff", "gcc", "cxx", "gdb", "clangd", "clang_format"]
      .every((k) => typeof tools[k] === "string"), JSON.stringify(tools));

  // ---- 替换：校验 ----
  const noQuery = await post(base, "/api/ide/replace", { query: "" });
  check("替换缺查询 400", noQuery["__status"] === 400
    && noQuery["error"] === "请输入要查找的内容", JSON.stringify(noQuery));
  const badRx = await post(base, "/api/ide/replace", { query: "(", regex: true });
  check("非法正则 400", badRx["__status"] === 400
    && String(badRx["error"]).startsWith("正则写错了："), JSON.stringify(badRx));

  // ---- 替换：dry run ----
  const dry = await post(base, "/api/ide/replace", {
    query: "hello", replacement: "hi", dry_run: true,
  });
  const dryFiles = fileMap(dry);
  const aPreview = (dryFiles.get("a.txt")?.["preview"] as Dict[]) ?? [];
  check("预览替换", dry["ok"] === true && dry["dry_run"] === true
    && dry["total"] === 3 && Number(dry["skipped"]) >= 1
    && dryFiles.size === 3 && dryFiles.get("a.txt")?.["count"] === 1
    && aPreview[0]?.["line"] === 1 && aPreview[0]?.["before"] === "hello world"
    && aPreview[0]?.["after"] === "hi world"
    && !dryFiles.has(".env") && !dryFiles.has("bin.dat"),
    JSON.stringify(dry));

  const ci = await post(base, "/api/ide/replace", {
    query: "hello", replacement: "hi", case: false,
  });
  check("忽略大小写", ci["total"] === 4
    && fileMap(ci).get("a.txt")?.["count"] === 2, JSON.stringify(ci));

  const re = await post(base, "/api/ide/replace", {
    query: "h.llo", regex: true, replacement: "hi",
  });
  check("正则替换", re["total"] === 3, JSON.stringify(re));

  const globbed = await post(base, "/api/ide/replace", {
    query: "hello", replacement: "hi", glob: "*.md",
  });
  check("glob 限定", globbed["total"] === 1
    && [...fileMap(globbed).keys()].join(",") === "b.md", JSON.stringify(globbed));

  const subGlob = await post(base, "/api/ide/replace", {
    query: "hello", replacement: "hi", glob: "sub/*",
  });
  check("子目录 glob", subGlob["total"] === 1
    && [...fileMap(subGlob).keys()].join(",") === "sub/c.txt", JSON.stringify(subGlob));

  // ---- 替换：写盘 + 撤销登记 ----
  const wrote = await post(base, "/api/ide/replace", {
    query: "hello", replacement: "hi", dry_run: false,
  });
  const token = String(wrote["token"] ?? "");
  check("执行替换", wrote["ok"] === true && wrote["total"] === 3
    && token.startsWith("a_") && wrote["dry_run"] === undefined, JSON.stringify(wrote));
  check("文件已改", readFileSync(resolve(box, "a.txt"), "utf8") === "hi world\nHELLO\n"
    && readFileSync(resolve(box, "b.md"), "utf8") === "hi\n"
    && readFileSync(resolve(box, "sub", "c.txt"), "utf8") === "hi\n",
    JSON.stringify(readFileSync(resolve(box, "a.txt"), "utf8")));
  check("密钥文件未动", readFileSync(resolve(box, ".env"), "utf8") === "hello=1\n");
  check("非 UTF-8 未动", readFileSync(resolve(box, "bin.dat")).length === 4);

  const steps = await post(base, "/api/agent/steps", {});
  const stepRows = (steps["steps"] as Dict[]) ?? [];
  check("登记撤销步骤", steps["ok"] === true
    && stepRows.some((s) => s["token"] === token && s["label"] === "全局替换"),
    JSON.stringify(stepRows));

  // ---- 格式化 ----
  const fmtTxt = await post(base, "/api/ide/format", { path: "a.txt" });
  check("不支持的类型", fmtTxt["ok"] === false && fmtTxt["unsupported"] === true
    && fmtTxt["error"] === "这个文件类型不支持格式化", JSON.stringify(fmtTxt));

  const fmtPy = await post(base, "/api/ide/format", { path: "a.py" });
  const ruffOk = fmtPy["ok"] === true;
  check("Python 格式化（有 ruff 成功 / 无 ruff 明确提示）",
    (ruffOk && String(fmtPy["token"]).startsWith("a_")
      && fmtPy["note"] === "已用 ruff 格式化")
    || (fmtPy["ok"] === false && fmtPy["error"] === "未安装 ruff（Python 格式化需要它）"),
    JSON.stringify(fmtPy));

  const fmtMiss = await post(base, "/api/ide/format", { path: "nope.py" });
  check("格式化文件不存在 404", fmtMiss["__status"] === 404
    && fmtMiss["error"] === "文件不存在", JSON.stringify(fmtMiss));
  const fmtNoPath = await post(base, "/api/ide/format", {});
  check("格式化缺 path 400", fmtNoPath["__status"] === 400
    && fmtNoPath["error"] === "缺少 path", JSON.stringify(fmtNoPath));

  // ---- Python / C 检查 ----
  const lint = await post(base, "/api/ide/py/lint", { path: "a.py" });
  check("Python 检查", (lint["ok"] === true && lint["engine"] === "ruff"
      && Array.isArray(lint["items"]))
    || (lint["ok"] === false && lint["error"] === "未安装 ruff"
      && Array.isArray(lint["items"]) && (lint["items"] as unknown[]).length === 0),
    JSON.stringify(lint));

  const ccheck = await post(base, "/api/ide/c/check", { path: "c1.c" });
  check("C 检查", (ccheck["ok"] === true && ccheck["engine"] === "gcc"
      && Array.isArray(ccheck["items"]))
    || (ccheck["ok"] === false && ccheck["error"] === "未安装 gcc / clang"),
    JSON.stringify(ccheck));

  const buildBad = await post(base, "/api/ide/c/build", { path: "a.txt" });
  check("非 C 文件构建 400", buildBad["__status"] === 400
    && buildBad["error"] === "只能构建 .c / .cpp 文件", JSON.stringify(buildBad));

  const built = await post(base, "/api/ide/c/build", { path: "c1.c" });
  const exeName = String(built["exe"] ?? "");
  check("C 构建", (built["ok"] === true && exeName.length > 0
      && existsSync(resolve(box, exeName)))
    || (built["ok"] === false && built["error"] === "未安装 gcc / clang"
      && Array.isArray(built["errors"])),
    JSON.stringify(built));

  // ---- LaTeX ----
  const texStatus = await post(base, "/api/ide/tex/status", {});
  check("TeX 引擎状态", texStatus["ok"] === true
    && typeof texStatus["engine"] === "string" && typeof texStatus["kind"] === "string"
    && texStatus["available"] === Boolean(texStatus["engine"]), JSON.stringify(texStatus));

  const outline = await post(base, "/api/ide/tex/outline", { path: "doc.tex" });
  const oItems = (outline["items"] as Dict[]) ?? [];
  check("TeX 大纲", outline["ok"] === true && oItems.length === 2
    && oItems[0]?.["name"] === "引言" && oItems[0]?.["detail"] === "\\section"
    && oItems[0]?.["line"] === 3 && oItems[0]?.["depth"] === 0
    && oItems[1]?.["name"] === "背景" && oItems[1]?.["depth"] === 1,
    JSON.stringify(oItems));

  const outlineMiss = await post(base, "/api/ide/tex/outline", { path: "nope.tex" });
  check("TeX 大纲文件不存在", outlineMiss["ok"] === true
    && ((outlineMiss["items"] as unknown[]) ?? []).length === 0, JSON.stringify(outlineMiss));

  const buildTexBad = await post(base, "/api/ide/tex/build", { path: "a.txt" });
  check("非 tex 构建 400", buildTexBad["__status"] === 400
    && buildTexBad["error"] === "只能编译 .tex 文件", JSON.stringify(buildTexBad));

  const buildSub = await post(base, "/api/ide/tex/build", { path: "chap.tex" });
  check("子文件不能单独编译", buildSub["ok"] === false
    && String(buildSub["error"]).includes("没有 \\documentclass"), JSON.stringify(buildSub));

  const buildTex = await post(base, "/api/ide/tex/build", { path: "doc.tex" });
  check("TeX 构建（有引擎成功 / 无引擎明确提示）",
    (buildTex["ok"] === true && String(buildTex["pdf"]).endsWith(".pdf")
      && typeof buildTex["engine"] === "string")
    || (buildTex["ok"] === false && String(buildTex["error"]).includes("没找到 LaTeX 引擎")),
    JSON.stringify(buildTex));

  const cleaned = await post(base, "/api/ide/tex/clean", { path: "x.tex" });
  const removed = (cleaned["removed"] as string[]) ?? [];
  check("TeX 清理辅助文件", cleaned["ok"] === true && Number(cleaned["count"]) >= 2
    && removed.includes("x.aux") && removed.includes("x.log")
    && !existsSync(resolve(box, "x.aux")) && existsSync(resolve(box, "x.pdf")),
    JSON.stringify(cleaned));

  const cleanNoPath = await post(base, "/api/ide/tex/clean", {});
  check("TeX 清理缺 path 400", cleanNoPath["__status"] === 400
    && cleanNoPath["error"] === "缺少 path", JSON.stringify(cleanNoPath));

  // ---- 内联编辑 ----
  const inlineNoIns = await post(base, "/api/ide/inline_edit", { selection: "x" });
  check("内联编辑缺指令 400", inlineNoIns["__status"] === 400
    && inlineNoIns["error"] === "缺少修改要求", JSON.stringify(inlineNoIns));
  const inlineNoSel = await post(base, "/api/ide/inline_edit", { instruction: "改成 2" });
  check("内联编辑缺选区 400", inlineNoSel["__status"] === 400
    && inlineNoSel["error"] === "先选中要改的代码", JSON.stringify(inlineNoSel));
  const inlineNoKey = await post(base, "/api/ide/inline_edit", {
    instruction: "改成 2", selection: "x=1",
  });
  check("内联编辑无密钥 400", inlineNoKey["__status"] === 400
    && inlineNoKey["error"] === "未配置聊天接口密钥", JSON.stringify(inlineNoKey));

  // ---- 导出 PDF ----
  const pdfEmpty = await post(base, "/api/ide/export_pdf", { html: "  " });
  check("PDF 缺内容 400", pdfEmpty["__status"] === 400
    && pdfEmpty["error"] === "没有可导出的内容", JSON.stringify(pdfEmpty));
  const pdf = await post(base, "/api/ide/export_pdf", {
    html: "<!DOCTYPE html><html><body><h1>Hello</h1></body></html>",
    name: "note.md",
  });
  check("PDF 导出（有浏览器成功 / 无浏览器明确提示）",
    (pdf["ok"] === true && pdf["path"] === "note.pdf"
      && Number(pdf["size"]) > 0 && existsSync(resolve(box, "note.pdf")))
    || (pdf["ok"] === false && pdf["error"] === "找不到 Edge / Chrome，无法生成 PDF"),
    JSON.stringify(pdf));

  // ---- 网页预览：静态 ----
  const pvStart = await post(base, "/api/ide/preview/start", { path: "index.html" });
  const pvBase = String(pvStart["base"] ?? "");
  const pvUrl = String(pvStart["url"] ?? "");
  check("静态预览启动", pvStart["ok"] === true && pvStart["mode"] === "static"
    && pvBase.startsWith("http://127.0.0.1:") && pvUrl === pvBase + "index.html",
    JSON.stringify(pvStart));

  const pvPage = await fetch(pvUrl);
  const pvHtml = await pvPage.text();
  check("预览页注入桥", pvPage.status === 200
    && pvHtml.includes(`<script src="/__gm_preview_bridge.js" data-gm-preview="1"></script>`)
    && pvHtml.includes("<h1>Hi</h1>"), pvHtml.slice(0, 300));

  const pvJs = await fetch(pvBase + "__gm_preview_bridge.js");
  const pvJsText = await pvJs.text();
  check("桥脚本可访问", pvJs.status === 200
    && pvJsText.includes("__gmPreviewBridge"), pvJsText.slice(0, 120));

  const pvSecret = await fetch(pvBase + ".env");
  check("预览拒绝密钥文件", pvSecret.status === 403, String(pvSecret.status));

  const pvAgain = await post(base, "/api/ide/preview/start", {});
  check("静态预览复用", pvAgain["ok"] === true && pvAgain["base"] === pvBase,
    JSON.stringify(pvAgain));

  const pvBadPath = await post(base, "/api/ide/preview/start", { path: "nope.html" });
  check("预览文件不存在 400", pvBadPath["__status"] === 400
    && pvBadPath["error"] === "找不到文件：nope.html", JSON.stringify(pvBadPath));
  const pvSecretPath = await post(base, "/api/ide/preview/start", { path: ".env" });
  check("预览密钥路径 400", pvSecretPath["__status"] === 400
    && pvSecretPath["error"] === "这是密钥 / 凭据类文件，预览不提供访问",
    JSON.stringify(pvSecretPath));

  // ---- 网页预览：dev 代理校验 ----
  const pvLowPort = await post(base, "/api/ide/preview/start", { url: "http://localhost:1" });
  check("预览拒绝低端口 400", pvLowPort["__status"] === 400
    && pvLowPort["error"] === "拒绝 1024 以下的端口（当前 1）", JSON.stringify(pvLowPort));
  const pvRemote = await post(base, "/api/ide/preview/start", {
    url: "http://example.com:5173",
  });
  check("预览拒绝公网 400", pvRemote["__status"] === 400
    && String(pvRemote["error"]).startsWith("只允许预览本机 dev server"),
    JSON.stringify(pvRemote));
  const pvFile = await post(base, "/api/ide/preview/start", { url: "file:///tmp/a.html" });
  check("预览拒绝 file 协议 400", pvFile["__status"] === 400
    && String(pvFile["error"]).startsWith("url 只接受 http / https"), JSON.stringify(pvFile));
  const pvDown = await post(base, "/api/ide/preview/start", {
    url: "http://127.0.0.1:59999",
  });
  check("预览 dev server 不可达 500", pvDown["__status"] === 500
    && String(pvDown["error"]).startsWith("预览代理启动失败："), JSON.stringify(pvDown));

  // ---- 网页预览：dev 代理转发 ----
  let upstreamPort = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(): Response {
      return new Response(
        `<html><body><p id="o">origin=http://127.0.0.1:${upstreamPort}</p></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    },
  });
  upstreamPort = upstream.port ?? 0;
  const devUp = `http://127.0.0.1:${upstreamPort}`;
  const devStart = await post(base, "/api/ide/preview/start", { url: devUp });
  const devBase = String(devStart["base"] ?? "");
  const devToken = devBase.replace(/^http:\/\/127\.0\.0\.1:\d+\//, "").replace(/\/$/, "");
  check("dev 预览启动", devStart["ok"] === true && devStart["mode"] === "dev"
    && devStart["target"] === devUp && devStart["url"] === devBase
    && devToken.length > 0, JSON.stringify(devStart));

  const devPage = await fetch(devBase);
  const devHtml = await devPage.text();
  check("dev 代理注入并改写", devPage.status === 200
    && devHtml.includes(`<script src="/${devToken}/__gm_preview_bridge.js"`)
    && devHtml.includes(`origin=${devBase.replace(/\/$/, "")}`)
    && !devHtml.includes(`origin=${devUp}`), devHtml.slice(0, 300));

  const devBridge = await fetch(`${devBase}__gm_preview_bridge.js`);
  check("dev 桥脚本", devBridge.status === 200
    && (await devBridge.text()).includes("__gmPreviewBridge"));

  const pvStop = await post(base, "/api/ide/preview/stop", {});
  check("预览停止", pvStop["ok"] === true, JSON.stringify(pvStop));
  try {
    upstream.stop(true);
  } catch {
    /* ignore */
  }

  // ---- 多会话预览隔离：停一个会话不能顶掉另一个 ----
  const isoA = await post(base, "/api/ide/preview/start", { path: "index.html" });
  const isoB = await post(base, "/api/ide/preview/start", {
    session_id: SID2, path: "index.html",
  });
  const isoAUrl = String(isoA["url"] ?? "");
  const isoBUrl = String(isoB["url"] ?? "");
  const aHtml = await (await fetch(isoAUrl)).text().catch(() => "");
  const bHtml = await (await fetch(isoBUrl)).text().catch(() => "");
  check("多会话预览各自启动", isoA["ok"] === true && isoB["ok"] === true
    && isoA["base"] !== isoB["base"] && aHtml.includes("Hi") && bHtml.includes("Hi"),
    JSON.stringify({ a: isoA["base"], b: isoB["base"] }));
  await post(base, "/api/ide/preview/stop", { session_id: SID });
  const aDead = await fetch(String(isoA["base"])).then((r) => r.status).catch(() => 0);
  const bAlive = await fetch(isoBUrl).then((r) => r.status).catch(() => 0);
  check("停止一个会话不影响另一个", aDead === 0 && bAlive === 200,
    JSON.stringify({ aDead, bAlive }));
  await post(base, "/api/ide/preview/stop", { session_id: SID2 });

  // ---- 内置终端（Bun.Terminal / PTY） ----
  const termStart = await post(base, "/api/ide/term/start", { session_id: SID, cols: 100, rows: 30 });
  const tid = String(termStart["tid"] ?? "");
  check("终端启动", termStart["ok"] === true && tid.startsWith("t_")
    && termStart["alive"] === true && typeof termStart["text"] === "string"
    && typeof termStart["cwd"] === "string" && typeof termStart["off"] === "number",
    JSON.stringify(termStart));

  const termReuse = await post(base, "/api/ide/term/start", { session_id: SID });
  check("终端复用", termReuse["ok"] === true && termReuse["tid"] === tid,
    JSON.stringify(termReuse));
  // PowerShell 5.1 加载 profile 偶发较慢：轮询快照直到出现提示符，再输入命令。
  let termReady = String(termStart["text"] ?? "");
  for (let i = 0; i < 20 && !/PS\s+[^>]*>/.test(termReady); i += 1) {
    await Bun.sleep(500);
    const snap = await post(base, "/api/ide/term/start", { session_id: SID });
    termReady = String(snap["text"] ?? "");
  }

  const termWrong = await post(base, "/api/ide/term/input", {
    tid, session_id: "s_not_this_session", data: "",
  });
  check("跨会话终端拒绝", termWrong["ok"] === false && termWrong["__status"] === 404,
    JSON.stringify(termWrong));

  const termInput = await post(base, "/api/ide/term/input", {
    tid, session_id: SID, data: "echo GM_TERM_OK\r",
  });
  check("终端输入", termInput["ok"] === true, JSON.stringify(termInput));
  // 启动阶段偶尔会吞掉第一行输入：补发一次，避免把 shell 就绪时序误判成产品缺陷。
  await Bun.sleep(500);
  await post(base, "/api/ide/term/input", { tid, session_id: SID, data: "echo GM_TERM_OK\r" });

  const off = Number(termStart["off"] ?? 0);
  const termOut = await readSse(
    `${base}/api/ide/term/stream?tid=${encodeURIComponent(tid)}`
    + `&session_id=${encodeURIComponent(SID)}&off=${off}`,
    (t) => t.includes("GM_TERM_OK"),
  );
  check("终端输出流", termOut.includes("GM_TERM_OK"),
    JSON.stringify(termOut.slice(-300)));

  const termResize = await post(base, "/api/ide/term/resize", {
    tid, session_id: SID, cols: 120, rows: 40,
  });
  check("终端改尺寸", termResize["ok"] === true, JSON.stringify(termResize));
  const termIntr = await post(base, "/api/ide/term/interrupt", { tid, session_id: SID });
  check("终端中断", termIntr["ok"] === true, JSON.stringify(termIntr));
  const termClear = await post(base, "/api/ide/term/clear", { tid, session_id: SID });
  check("终端清屏", termClear["ok"] === true, JSON.stringify(termClear));

  const termFresh = await post(base, "/api/ide/term/start", { session_id: SID, new: true });
  const tid2 = String(termFresh["tid"] ?? "");
  check("终端新开页签", termFresh["ok"] === true && tid2.startsWith("t_") && tid2 !== tid,
    JSON.stringify(termFresh));
  // 新页签必须成为该会话的「当前终端」：下一次不传 new 应复用 tid2，而不是旧页签 tid
  const termCurrent = await post(base, "/api/ide/term/start", { session_id: SID });
  check("新页签成为会话当前终端", termCurrent["ok"] === true && termCurrent["tid"] === tid2,
    JSON.stringify({ want: tid2, got: termCurrent["tid"] }));

  const termKill2 = await post(base, "/api/ide/term/kill", { tid: tid2, session_id: SID });
  check("关闭新终端", termKill2["ok"] === true, JSON.stringify(termKill2));
  const termKill = await post(base, "/api/ide/term/kill", { tid, session_id: SID });
  check("关闭终端", termKill["ok"] === true, JSON.stringify(termKill));
  const termDead = await post(base, "/api/ide/term/input", { tid, session_id: SID, data: "x" });
  check("关闭后输入 404", termDead["__status"] === 404
    && String(termDead["error"]).includes("终端已关闭"), JSON.stringify(termDead));

  const streamMiss = await fetch(`${base}/api/ide/term/stream?tid=t_nope`
    + `&session_id=${encodeURIComponent(SID)}`, {
    headers: { "X-Auth-Token": TOKEN },
  });
  const streamMissData = await streamMiss.json() as Dict;
  check("终端流不存在 404", streamMiss.status === 404
    && String(streamMissData["error"]).includes("终端已关闭"), JSON.stringify(streamMissData));

  const termNoSess = await post(base, "/api/ide/term/start", { session_id: "s_nope" });
  check("终端会话不存在 400", termNoSess["__status"] === 400
    && termNoSess["error"] === "会话不存在", JSON.stringify(termNoSess));

  // ---- LSP（不触发真实 pyright：只走参数与文件存在性分支） ----
  const lspStatus = await post(base, "/api/ide/lsp/status", {});
  check("LSP 状态", lspStatus["ok"] === true
    && typeof lspStatus["available"] === "boolean"
    && lspStatus["root"] === box, JSON.stringify(lspStatus));

  const lspNoPath = await post(base, "/api/ide/lsp/diagnostics", {});
  check("LSP 诊断缺 path 400", lspNoPath["__status"] === 400
    && lspNoPath["error"] === "缺少 path" && Array.isArray(lspNoPath["items"]),
    JSON.stringify(lspNoPath));

  const lspMissDiag = await post(base, "/api/ide/lsp/diagnostics", { path: "nope.py" });
  check("LSP 诊断文件不存在", lspMissDiag["ok"] === false
    && lspMissDiag["error"] === "文件不存在：nope.py"
    && (lspMissDiag["items"] as unknown[]).length === 0, JSON.stringify(lspMissDiag));

  const lspMissSyms = await post(base, "/api/ide/lsp/symbols", { path: "nope.py" });
  check("LSP 符号文件不存在", lspMissSyms["ok"] === false
    && lspMissSyms["error"] === "文件不存在：nope.py", JSON.stringify(lspMissSyms));

  const lspMissHover = await post(base, "/api/ide/lsp/hover", { path: "nope.py" });
  check("LSP 悬停文件不存在", lspMissHover["ok"] === false
    && lspMissHover["text"] === "" && lspMissHover["error"] === "文件不存在：nope.py",
    JSON.stringify(lspMissHover));

  const lspBadKind = await post(base, "/api/ide/lsp/goto", {
    path: "a.py", kind: "nope", line: 1,
  });
  check("LSP 未知 kind", lspBadKind["ok"] === false
    && lspBadKind["error"] === "未知的 kind：nope", JSON.stringify(lspBadKind));

  const lspRenameNoName = await post(base, "/api/ide/lsp/rename", { path: "a.py" });
  check("LSP 重命名缺 new_name 400", lspRenameNoName["__status"] === 400
    && lspRenameNoName["error"] === "缺少 new_name", JSON.stringify(lspRenameNoName));
  const lspRenameNoPath = await post(base, "/api/ide/lsp/rename", { new_name: "baz" });
  check("LSP 重命名缺 path 400", lspRenameNoPath["__status"] === 400
    && lspRenameNoPath["error"] === "缺少 path", JSON.stringify(lspRenameNoPath));
  const lspRenameMiss = await post(base, "/api/ide/lsp/rename", {
    path: "nope.py", new_name: "baz",
  });
  check("LSP 重命名文件不存在", lspRenameMiss["ok"] === false
    && lspRenameMiss["error"] === "❌ 文件不存在：nope.py"
    && lspRenameMiss["count"] === 0, JSON.stringify(lspRenameMiss));

  // ---- 沙箱 / 会话守卫 ----
  const noSess = await fetch(`${base}/api/ide/tools/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: "s_nope" }),
  });
  const noSessData = await noSess.json() as Dict;
  check("会话不存在 404", noSess.status === 404
    && noSessData["error"] === "会话不存在", JSON.stringify(noSessData));

  if (failures.length) {
    console.log("FAIL ide-tools");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   ide-tools");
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

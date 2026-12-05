/**
 * 分享接口验证（TS 单侧）：preview / export / list / delete / import / save / 错误分支。
 * 端到端 PNG 需要本机 Edge，测试不覆盖。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/share-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "share-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-share-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ chat_context_limit: 128000 }), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env,
    GM_PORT: "0",
    GM_TOKEN: TOKEN,
    GM_DATA_DIR: dataDir,
    // 让导出目录落到临时目录，别写到真实「下载」
    USERPROFILE: tmpRoot,
    HOME: tmpRoot,
  },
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
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

const ANSWER = '<h2>一</h2><p>正文</p><h2>二</h2><h3>二.一</h3>'
  + "<p>key: sk-abcdefghijklmnop123456 和 C:\\\\Users\\\\alice\\\\a.txt</p>"
  + "<script>alert(1)</script>";

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 预览 ----
  const pv = await post(base, "/api/share/preview", {
    title: "分享测试", question: "这是什么？", answer_html: ANSWER,
  });
  const html = String(pv["html"] ?? "");
  const report = (pv["report"] as Dict) ?? {};
  check("预览生成", pv["ok"] === true && pv["title"] === "分享测试"
    && pv["sections"] === 3 && Number(pv["bytes"] ?? 0) === Buffer.byteLength(html, "utf8"),
    JSON.stringify({ sections: pv["sections"], bytes: pv["bytes"] }));
  check("目录与脱敏", html.includes("目录 · 3 节") && !html.includes("<script")
    && !html.includes("sk-abcdefghijklmnop123456") && html.includes("***")
    && html.includes("C:\\Users\\***")
    && String(pv["html"]).includes("这是什么？"),
    html.slice(0, 160));
  check("脱敏报告", Number(report["secrets"] ?? 0) >= 1
    && Number(report["paths"] ?? 0) === 1
    && ((report["samples"] as unknown[]) ?? []).length >= 1, JSON.stringify(report));

  // ---- 导出 HTML ----
  const ex = await post(base, "/api/share/export", {
    title: "分享测试", question: "问", answer_html: ANSWER, format: "html",
  });
  const htmlName = String(ex["name"] ?? "");
  const htmlPath = String(ex["path"] ?? "");
  check("导出 HTML", ex["ok"] === true && /^sh_[a-f0-9]{10}\.html$/.test(htmlName)
    && ex["kind"] === "html" && Number(ex["size"] ?? 0) > 0
    && existsSync(htmlPath), JSON.stringify(ex));

  const listed = await post(base, "/api/share/list", {});
  const items = (listed["items"] as Dict[]) ?? [];
  check("导出列表", listed["ok"] === true
    && String(listed["dir"]).startsWith(tmpRoot)
    && items.some((x) => x["name"] === htmlName && x["title"] === "分享测试"
      && x["kind"] === "html"), JSON.stringify({ dir: listed["dir"], items }));

  // ---- 导出 .gmshare 并导入 ----
  const pkgEx = await post(base, "/api/share/export", {
    title: "包测试", question: "问", answer_html: "<p>正文</p>", format: "package",
  });
  const pkgName = String(pkgEx["name"] ?? "");
  const pkgPath = String(pkgEx["path"] ?? "");
  check("导出包", pkgEx["ok"] === true && pkgName.endsWith(".gmshare")
    && existsSync(pkgPath), JSON.stringify(pkgEx));
  const b64 = Buffer.from(readFileSync(pkgPath)).toString("base64");
  const im = await post(base, "/api/share/import", { data: b64 });
  check("导入包", im["ok"] === true && String(im["name"]).endsWith(".html")
    && String(im["html"]).includes("正文")
    && ((im["manifest"] as Dict)?.["format"]) === "gmshare", JSON.stringify({
      name: im["name"], fmt: (im["manifest"] as Dict)?.["format"],
    }));

  const badImport = await post(base, "/api/share/import", { data: "aGk=" });
  check("非法包 400", badImport["__status"] === 400
    && String(badImport["error"]).includes("不是有效的 .gmshare"), JSON.stringify(badImport));
  const emptyImport = await post(base, "/api/share/import", { data: "" });
  check("空包 400", emptyImport["__status"] === 400
    && emptyImport["error"] === "没有收到文件", JSON.stringify(emptyImport));

  // ---- 旧版本机预览页 ----
  const saved = await post(base, "/api/share/save", {
    html: "<html><body>hello</body></html>", title: "预览",
  });
  check("保存预览页", saved["ok"] === true && String(saved["id"]).startsWith("sh_")
    && String(saved["url"]).startsWith("/share/"), JSON.stringify(saved));
  // 落盘前必须消毒：脚本、事件属性、javascript: 链接都不能留
  const dirty = await post(base, "/api/share/save", {
    html: '<html><body><p>ok</p><script>alert(1)</script>'
      + '<a href="javascript:alert(2)">x</a><img src="x" onerror="alert(3)"></body></html>',
    title: "脏",
  });
  const dirtyHtml = dirty["ok"] === true
    ? await (await fetch(`${base}${String(dirty["url"])}`)).text()
    : "";
  check("保存前消毒", dirty["ok"] === true && dirtyHtml.includes("ok")
    && !/<\/?script/i.test(dirtyHtml)
    && !/onerror/i.test(dirtyHtml)
    && !/javascript:/i.test(dirtyHtml), dirtyHtml.slice(0, 240));
  const badSave = await post(base, "/api/share/save", { html: "not html" });
  check("非 HTML 400", badSave["__status"] === 400
    && badSave["error"] === "分享内容为空或过大", JSON.stringify(badSave));

  // ---- 删除 / 错误分支 ----
  const del = await post(base, "/api/share/delete", { name: htmlName });
  check("删除导出", del["ok"] === true && del["error"] === "", JSON.stringify(del));
  const delAgain = await post(base, "/api/share/delete", { name: htmlName });
  check("重复删除", delAgain["ok"] === false
    && delAgain["error"] === "文件不存在或名称非法", JSON.stringify(delAgain));

  const badFmt = await post(base, "/api/share/export", { format: "pdf" });
  check("不支持格式 400", badFmt["__status"] === 400, JSON.stringify(badFmt));

  const revealMiss = await post(base, "/api/share/reveal", { name: "nope" });
  check("定位不存在 404", revealMiss["__status"] === 404, JSON.stringify(revealMiss));
  const revealBad = await post(base, "/api/share/reveal", { path: resolve(tmpRoot, "x.txt") });
  check("定位类型不支持 400", revealBad["__status"] === 400, JSON.stringify(revealBad));

  const imgEmpty = await post(base, "/api/share/image", {});
  check("图片缺地址 400", imgEmpty["__status"] === 400
    && imgEmpty["error"] === "缺少图片地址", JSON.stringify(imgEmpty));

  if (failures.length) {
    console.log("FAIL share-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   share-api");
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

/**
 * 阅读器翻译 / 事件流 / 导出 / 裁图 / 公式识别接口验证（TS 单侧）。
 * LLM 用进程内桩服务器：识别术语抽取 / 批翻译 / 视觉公式三类请求。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/reader-translate-api.ts
 */
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "reader-tr-token";
const SID = "s_reader_tr";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-reader-tr-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

/** 生成最小合法 PDF：两行同字号文本会合成一个段落。 */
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

writeFileSync(resolve(box, "doc.pdf"), makePdf([
  "The Transformer model.",
  "The Transformer model.",
]));

const ZH_TEXT = "这是关于 Transformer 模型的一段中文译文，内容长度足够通过校验，并保留技术术语的原样写法。";

const llmCalls = { glossary: 0, batch: 0, vision: 0, single: 0 };

const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.json() as Dict;
    const messages = (body["messages"] as Dict[]) ?? [];
    const sys = messages.filter((m) => m["role"] === "system")
      .map((m) => String(m["content"] ?? "")).join("\n");
    const user = messages.filter((m) => m["role"] === "user");
    const last = user[user.length - 1] ?? {};
    const isImage = Array.isArray(last["content"]);
    let text = "";
    if (isImage) {
      llmCalls.vision += 1;
      text = "x^{2}+y^{2}=z^{2}";
    } else if (sys.includes("术语抽取器")) {
      llmCalls.glossary += 1;
      text = JSON.stringify([{ src: "Transformer model", dst: "Transformer 模型" }]);
    } else {
      const prompt = String(last["content"] ?? "");
      if (prompt.includes("段落（JSON）")) llmCalls.batch += 1;
      else llmCalls.single += 1;
      const ids = Array.from(prompt.matchAll(/"i":(\d+)/g)).map((m) => Number(m[1]));
      if (prompt.includes("段落（JSON）") && ids.length) {
        text = JSON.stringify(ids.map((i) => ({ i, t: ZH_TEXT })));
      } else {
        text = ZH_TEXT;
      }
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: text } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });
  },
});

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
  chat_api_key: "stub-key",
  chat_url: `http://127.0.0.1:${stub.port}/v1`,
  chat_model: "stub-model",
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
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

/** 读完整个事件流（任务结束时服务端会关掉连接）。 */
async function readEvents(base: string, jobId: string): Promise<Dict[]> {
  const res = await fetch(`${base}/api/reader/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ job_id: jobId, since: 0 }),
    signal: AbortSignal.timeout(120_000),
  });
  if (res.status !== 200) return [];
  const text = await res.text();
  const out: Dict[] = [];
  for (const frame of text.split("\n\n")) {
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        out.push(JSON.parse(line.slice(6)) as Dict);
      } catch {
        /* 忽略坏帧 */
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const opened = await post(base, "/api/reader/open", { path: "doc.pdf", lang: "zh" });
  const blocks = (opened["blocks"] as Dict[]) ?? [];
  const bid = String(blocks[0]?.["id"] ?? "");
  check("打开文档", opened["ok"] === true && blocks.length === 1
    && String(blocks[0]?.["text"]).includes("Transformer model"), JSON.stringify(opened).slice(0, 200));
  check("配置了密钥时 formula_ai=true", opened["formula_ai"] === true, String(opened["formula_ai"]));

  // ---- 翻译 + 事件流 ----
  const started = await post(base, "/api/reader/translate", { path: "doc.pdf", lang: "zh" });
  const jobId = String(started["job_id"] ?? "");
  check("启动翻译", started["ok"] === true && jobId.startsWith("rd_")
    && started["total"] === 1, JSON.stringify(started));

  const events = await readEvents(base, jobId);
  const types = events.map((e) => e["type"]);
  const blockEv = events.find((e) => e["type"] === "block");
  const doneEv = events.find((e) => e["type"] === "done");
  check("事件流包含术语表 / 排队 / 段落 / 完成",
    types.includes("glossary") && types.includes("queued")
    && Boolean(blockEv) && Boolean(doneEv), JSON.stringify(types));
  check("段落事件带译文", blockEv?.["id"] === bid
    && String(blockEv?.["text"]) === ZH_TEXT, JSON.stringify(blockEv));
  check("完成统计", doneEv?.["ok"] === 1 && doneEv?.["failed"] === 0
    && doneEv?.["skipped"] === 0, JSON.stringify(doneEv));
  check("术语表参与翻译", llmCalls.glossary >= 1 && llmCalls.batch >= 1,
    JSON.stringify(llmCalls));

  const reopened = await post(base, "/api/reader/open", { path: "doc.pdf", lang: "zh" });
  const trs = (reopened["translations"] as Dict) ?? {};
  check("重开文档带出译文", trs[bid] === ZH_TEXT, JSON.stringify(trs));

  const cached = await post(base, "/api/reader/translate", { path: "doc.pdf", lang: "zh" });
  check("已译段落不再排队", cached["ok"] === true && cached["total"] === 0, JSON.stringify(cached));

  const pageFiltered = await post(base, "/api/reader/translate", {
    path: "doc.pdf", lang: "zh", pages: [2],
  });
  check("按页过滤后无事可做", pageFiltered["ok"] === true
    && pageFiltered["total"] === 0, JSON.stringify(pageFiltered));

  const forced = await post(base, "/api/reader/translate", {
    path: "doc.pdf", lang: "zh", force: true,
  });
  check("强制重译", forced["ok"] === true && forced["total"] === 1, JSON.stringify(forced));
  await readEvents(base, String(forced["job_id"] ?? ""));

  // 译文缓存文件名与 Python 同口径
  const readerDir = resolve(dataDir, "reader");
  const cacheNames = readdirSync(readerDir).flatMap((name) => {
    try {
      return readdirSync(join(readerDir, name));
    } catch {
      return [];
    }
  });
  check("译文缓存文件名", cacheNames.includes("t_zh_stub-model_rd5.json"),
    JSON.stringify(cacheNames));

  // ---- 术语表重新生成 ----
  const gregen = await post(base, "/api/reader/glossary", {
    path: "doc.pdf", lang: "zh", action: "regenerate",
  });
  const gterms = (gregen["terms"] as Dict[]) ?? [];
  check("术语表重新生成", gregen["ok"] === true && gterms.length === 1
    && gterms[0]?.["src"] === "Transformer model"
    && gterms[0]?.["dst"] === "Transformer 模型", JSON.stringify(gregen));

  // ---- 导出 ----
  const md = await post(base, "/api/reader/export", { path: "doc.pdf", lang: "zh", mode: "md" });
  check("导出 Markdown", md["ok"] === true && md["mode"] === "md"
    && String(md["name"]).endsWith(".md") && md["mime"] === "text/markdown; charset=utf-8"
    && Number(md["bytes"]) > 0 && md["missing"] === 0, JSON.stringify(md));
  if (md["ok"] === true) {
    const res = await fetch(base + String(md["url"]), {
      headers: { "X-Auth-Token": TOKEN },
    });
    const text = await res.text();
    check("下载 Markdown", res.status === 200
      && String(res.headers.get("content-type")).startsWith("text/markdown")
      && String(res.headers.get("content-disposition")).startsWith("attachment; filename*=UTF-8''")
      && text.includes(ZH_TEXT)
      && text.includes("> The Transformer model. The Transformer model."),
      JSON.stringify({ status: res.status, head: text.slice(0, 120) }));
  }

  const mono = await post(base, "/api/reader/export", { path: "doc.pdf", lang: "zh", mode: "mono" });
  check("导出仅译文 PDF", mono["ok"] === true && mono["mime"] === "application/pdf"
    && String(mono["name"]).endsWith("译文.pdf") && Number(mono["bytes"]) > 2000,
    JSON.stringify(mono));
  if (mono["ok"] === true) {
    const res = await fetch(base + String(mono["url"]), {
      headers: { "X-Auth-Token": TOKEN },
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    check("下载 PDF", res.status === 200
      && res.headers.get("content-type") === "application/pdf"
      && new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-"
      && bytes.length === Number(mono["bytes"]),
      JSON.stringify({ status: res.status, len: bytes.length }));
  }

  const dual = await post(base, "/api/reader/export", { path: "doc.pdf", lang: "zh", mode: "dual" });
  check("导出双语 PDF", dual["ok"] === true && String(dual["name"]).endsWith("双语对照.pdf"),
    JSON.stringify(dual));

  const layout = await post(base, "/api/reader/export", {
    path: "doc.pdf", lang: "zh", mode: "layout-mono",
  });
  check("导出仅译文版式 PDF", layout["ok"] === true
    && layout["mime"] === "application/pdf"
    && String(layout["name"]).endsWith("版式译文.pdf")
    && Number(layout["bytes"]) > 1000
    && Array.isArray(layout["warnings"]), JSON.stringify(layout));
  if (layout["ok"] === true) {
    const res = await fetch(base + String(layout["url"]), {
      headers: { "X-Auth-Token": TOKEN },
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    check("下载版式 PDF", res.status === 200
      && new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-", String(res.status));
  }

  const layoutDual = await post(base, "/api/reader/export", {
    path: "doc.pdf", lang: "zh", mode: "layout-dual",
  });
  check("导出双语版式 PDF", layoutDual["ok"] === true
    && String(layoutDual["name"]).endsWith("版式双语.pdf"), JSON.stringify(layoutDual));

  const badMode = await post(base, "/api/reader/export", { path: "doc.pdf", mode: "zip" });
  check("未知导出格式", badMode["ok"] === false
    && String(badMode["error"]).includes("未知的导出格式"), JSON.stringify(badMode));

  const badDoc = await fetch(`${base}/api/reader/export/file?doc=zzz&name=a.md`, {
    headers: { "X-Auth-Token": TOKEN },
  });
  check("导出下载参数不合法", badDoc.status === 400, String(badDoc.status));

  const missFile = await fetch(
    `${base}/api/reader/export/file?doc=${"0".repeat(16)}&name=none.md`,
    { headers: { "X-Auth-Token": TOKEN } },
  );
  check("导出文件不存在 404", missFile.status === 404, String(missFile.status));

  // ---- 裁图 / 公式识别 ----
  const cropRes = await fetch(`${base}/api/reader/crop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, path: "doc.pdf", page: 1, rect: [60, 40, 400, 120] }),
    signal: AbortSignal.timeout(120_000),
  });
  const cropBytes = new Uint8Array(await cropRes.arrayBuffer());
  check("裁图", cropRes.status === 200
    && cropRes.headers.get("content-type") === "image/png"
    && cropBytes.length > 100
    && cropBytes[0] === 0x89 && cropBytes[1] === 0x50, JSON.stringify({
      status: cropRes.status, len: cropBytes.length,
    }));

  const badCrop = await post(base, "/api/reader/crop", { path: "doc.pdf", page: 0, rect: [1, 2] });
  check("裁图参数不对", badCrop["__status"] === 400
    && badCrop["error"] === "参数不对", JSON.stringify(badCrop));

  const formula = await post(base, "/api/reader/formula", {
    path: "doc.pdf", page: 1, rect: [60, 40, 400, 120],
  });
  check("公式识别", formula["ok"] === true
    && formula["latex"] === "x^{2}+y^{2}=z^{2}", JSON.stringify(formula));
  check("公式识别走了视觉模型", llmCalls.vision >= 1, JSON.stringify(llmCalls));

  const againFormula = await post(base, "/api/reader/formula", {
    path: "doc.pdf", page: 1, rect: [60, 40, 400, 120],
  });
  check("公式结果走缓存", againFormula["latex"] === "x^{2}+y^{2}=z^{2}"
    && llmCalls.vision === 1, JSON.stringify({ latex: againFormula["latex"], calls: llmCalls }));

  const noLatex = await post(base, "/api/reader/formula", { path: "doc.pdf", page: 0, rect: [] });
  check("公式参数不合法", noLatex["__status"] === 400
    && noLatex["error"] === "参数不合法", JSON.stringify(noLatex));

  // 翻译缓存 / 裁图缓存都落在同一个 doc 目录
  const docDirs = readdirSync(readerDir);
  const hasCrops = docDirs.some((d) => existsSync(join(readerDir, d, "crops")));
  const hasFormulas = docDirs.some((d) => existsSync(join(readerDir, d, "formulas")));
  check("裁图与公式缓存落盘", hasCrops && hasFormulas, JSON.stringify({ hasCrops, hasFormulas }));

  // 翻译缓存内容可直接读出
  const trFile = docDirs.map((d) => join(readerDir, d, "t_zh_stub-model_rd5.json"))
    .find((p) => existsSync(p));
  const trData = trFile ? JSON.parse(readFileSync(trFile, "utf8")) as Dict : {};
  check("翻译缓存内容", trData[bid] === ZH_TEXT, JSON.stringify(trData));

  if (failures.length) {
    console.log("FAIL reader-translate-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   reader-translate-api");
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

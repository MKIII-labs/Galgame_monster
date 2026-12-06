/**
 * P1 用户旅程：原生视觉 + 修改消息附件 reconcile（TS 单侧）。
 *
 * 1. 新消息带 2 张图 → 聊天请求里是「2 个 image_url + 文本」多模态 content；
 *    会话里不再写文字版 `vision`。
 * 2. 修改历史消息：reuse_images 保留原图、reuse_docs 清空文档、新图追加；
 *    重新请求时把保留下来的图片重新附图。
 */
import { Buffer } from "node:buffer";
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "chat-vision-token";
const SID = "s_chat_vision";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-chat-vision-"));
const dataDir = resolve(tmpRoot, "data");
const uploadDir = resolve(dataDir, "uploads", SID);
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(uploadDir, { recursive: true });

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
writeFileSync(resolve(uploadDir, "a.png"), Buffer.from(PNG, "base64"));
writeFileSync(resolve(uploadDir, "b.png"), Buffer.from(PNG, "base64"));
writeFileSync(resolve(uploadDir, "d.txt"), "文档正文", "utf8");

/** 记录每次聊天请求，供断言「模型实际收到了什么」。 */
const seen: Dict[] = [];
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Dict;
    if (Array.isArray(body["messages"])) seen.push(body);
    if (body["stream"] !== true) {
      return Response.json({
        choices: [{ message: { role: "assistant", content: "收到。" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 50, completion_tokens: 3, total_tokens: 53 },
      });
    }
    const chunks = [
      'data: {"choices":[{"delta":{"content":"收到。"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":3,"total_tokens":53}}\n\n',
      "data: [DONE]\n\n",
    ];
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const enc = new TextEncoder();
        for (const w of chunks) {
          ctl.enqueue(enc.encode(w));
          await Bun.sleep(1);
        }
        ctl.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  },
});

const config: Dict = {
  chat_api_key: "test-key",
  chat_url: `http://127.0.0.1:${stub.port}`,
  chat_model: "test-model",
  chat_kind: "openai",
  chat_context_limit: 100_000,
  chat_reserve_output: 100,
  chat_max_tokens: 0,
  chat_think_enabled: false,
  agent_native_vision: true,
  vision_prefer_api: false,
  search_enabled: false,
  chat_fallback: [],
  chat_presets: {},
  usage_daily_tokens: 0,
  history_process_keep_turns: 0,
  history_process_digest: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
  token_profile: "quality",
  skills_seeded: true,
  skills_seeded_ids: readdirSync(resolve(ROOT, "resources/presets/skills")),
  skills_preset_version: 3,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);

const imgMeta = (id: string, file: string): Dict => ({
  id, name: file, file, mime: "image/png", size: 70,
});
const docMeta: Dict = {
  id: "att_d", name: "d.txt", file: "d.txt", mime: "text/plain", size: 12,
  chars: 4, text: "文档正文",
};
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID,
      title: "视觉",
      updated_at: 1,
      messages: [
        { role: "user", content: "第一问" },
        { role: "assistant", content: "答一" },
        {
          role: "user", content: "看图",
          images: [imgMeta("att_a", "a.png"), imgMeta("att_b", "b.png")],
          image: imgMeta("att_a", "a.png"),
          docs: [docMeta], doc: docMeta, doc_text: "文档正文",
        },
        { role: "assistant", content: "答二" },
      ],
      use_memory: false,
      use_profile: false,
      scene: "general",
      agent_enabled: false,
      approval_mode: "ai",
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

function imageParts(body: Dict): number {
  const msgs = (body["messages"] as Dict[]) ?? [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const c = msgs[i]?.["content"];
    if (!Array.isArray(c)) continue;
    return c.filter((p) => p && typeof p === "object"
      && (p as Dict)["type"] === "image_url").length;
  }
  return 0;
}

async function send(base: string, payload: Dict): Promise<boolean> {
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...payload }),
    signal: AbortSignal.timeout(90_000),
  });
  check(`HTTP 200（${String(payload["content"])}）`, res.status === 200, String(res.status));
  const text = await res.text();
  return text.includes('"type":"done"') || text.includes('"type": "done"');
}

function storedSession(): Dict {
  const raw = JSON.parse(
    readFileSync(resolve(dataDir, "session_store", `${SID}.json`), "utf8"),
  ) as Dict;
  return (raw["session"] ?? {}) as Dict;
}

/** 一页空白 PDF：没有文本层，用来触发 OCR 路径。 */
function blankPdf(): Uint8Array {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> >>",
    "<< /Length 0 >>\nstream\n\nendstream",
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 1. 新消息带 2 张图：原生多模态直发 ----
  seen.length = 0;
  const ok1 = await send(base, {
    content: "这两张图有什么区别",
    images: [
      { mime: "image/png", data: PNG },
      { mime: "image/png", data: PNG },
    ],
  });
  check("新消息正常结束", ok1);
  check("请求里带 2 个 image_url", imageParts(seen[0] ?? {}) === 2,
    JSON.stringify(seen[0]?.messages ?? []).slice(0, 300));
  const s1 = storedSession();
  const all1 = (s1["messages"] as Dict[]) ?? [];
  const m1 = [...all1].reverse().find((m) => m["role"] === "user") as Dict;
  check("会话里保存了 2 张图", Array.isArray(m1["images"])
    && (m1["images"] as unknown[]).length === 2);
  check("不再保存文字版 vision", m1["vision"] === undefined, String(m1["vision"]));

  // ---- 2. 修改历史消息：reuse a.png / 清空文档 / 新增一张图 ----
  seen.length = 0;
  const ok2 = await send(base, {
    content: "改后的问题",
    resend: { mode: "edit", index: 2 },
    reuse_images: ["a.png"],
    reuse_docs: [],
    images: [{ mime: "image/png", data: PNG }],
  });
  check("修改消息正常结束", ok2);
  check("修改后重新附图 2 张", imageParts(seen[0] ?? {}) === 2,
    JSON.stringify(seen[0]?.messages ?? []).slice(0, 300));
  const s2 = storedSession();
  const m2 = (s2["messages"] as Dict[])[2] as Dict;
  check("文本已更新", m2["content"] === "改后的问题", String(m2["content"]));
  const imgs = (m2["images"] as Dict[]) ?? [];
  check("保留 reuse 的原图", imgs.length === 2 && imgs[0]?.["file"] === "a.png",
    JSON.stringify(imgs));
  check("旧图 b.png 已删除", !imgs.some((x) => x["file"] === "b.png"));
  check("新图已追加", imgs.length === 2 && imgs[1]?.["file"] !== "a.png");
  check("reuse_docs=[] 清空文档", m2["docs"] === undefined && m2["doc"] === undefined,
    JSON.stringify(m2["docs"]));
  check("旧 doc_text 已清除", m2["doc_text"] === undefined, String(m2["doc_text"]));

  // ---- 3. 聊天附件里的扫描件 PDF：走视觉 OCR ----
  seen.length = 0;
  const ok3 = await send(base, {
    content: "读一下这份扫描件",
    docs: [{
      name: "scan.pdf",
      mime: "application/pdf",
      data: Buffer.from(blankPdf()).toString("base64"),
    }],
  });
  check("扫描件消息正常结束", ok3);
  const s3 = storedSession();
  const all3 = (s3["messages"] as Dict[]) ?? [];
  const m3 = [...all3].reverse().find((m) => m["role"] === "user") as Dict;
  const docs3 = (m3?.["docs"] as Dict[]) ?? [];
  check("扫描件已抽取正文（OCR）",
    docs3.length === 1 && String(docs3[0]?.["text"] ?? "").includes("收到。"),
    JSON.stringify(docs3));
  check("扫描件标注已 OCR",
    String(docs3[0]?.["warn"] ?? "").includes("成功 1 页"),
    String(docs3[0]?.["warn"]));

  // ---- 4. 单次附件不设数量上限：5 张图 + 11 个文档都要进模型 ----
  seen.length = 0;
  const manyImgs = Array.from({ length: 5 }, () => ({ mime: "image/png", data: PNG }));
  const manyDocs = Array.from({ length: 11 }, (_, i) => ({
    name: `doc${i}.txt`,
    mime: "text/plain",
    data: Buffer.from(`文档${i}`).toString("base64"),
  }));
  const ok4 = await send(base, { content: "一次发很多附件", images: manyImgs, docs: manyDocs });
  check("多附件消息正常结束", ok4);
  check("请求里带 5 个 image_url", imageParts(seen[0] ?? {}) === 5,
    JSON.stringify(seen[0]?.messages ?? []).slice(0, 300));
  const payloadText = JSON.stringify(seen[0]?.["messages"] ?? []);
  const docHits = manyDocs.filter((d) => payloadText.includes(`【附件：${d.name}】`)).length;
  check("11 个文档全部进入模型请求", docHits === 11, `命中 ${docHits}/11`);
  const s4 = storedSession();
  const m4 = [...(((s4["messages"] as Dict[]) ?? []))].reverse()
    .find((m) => m["role"] === "user") as Dict;
  check("会话保存 5 张图", (((m4["images"] as unknown[]) ?? []).length) === 5,
    JSON.stringify(m4["images"]));
  check("会话保存 11 个文档", (((m4["docs"] as unknown[]) ?? []).length) === 11,
    JSON.stringify(m4["docs"]));

  if (failures.length) {
    console.log("FAIL chat-vision-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   chat-vision-flow");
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

main().catch((e) => {
  console.error(e);
  cleanup();
  process.exit(1);
});

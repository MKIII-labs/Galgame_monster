/**
 * 语音状态 / 文本矫正接口验证（TS 单侧）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/stt-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "stt-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-stt-"));
const dataDir = resolve(tmpRoot, "data");
const models = resolve(dataDir, "models");
mkdirSync(dataDir, { recursive: true });

const stream = join(models, "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30");
const sense = join(models, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17");
mkdirSync(stream, { recursive: true });
mkdirSync(sense, { recursive: true });
for (const n of ["tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"]) {
  writeFileSync(join(stream, n), "");
}
for (const n of ["tokens.txt", "model.int8.onnx"]) writeFileSync(join(sense, n), "");

const configPath = resolve(dataDir, "config.json");
writeFileSync(configPath, JSON.stringify({}), "utf8");

type StubMode = "normal" | "empty" | "fail" | "emptyEdits" | "badJson" | "protected" | "slow";
const stubState: { mode: StubMode; lastMessages: string } = { mode: "normal", lastMessages: "" };
const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.json() as Dict;
    const messages = Array.isArray(body["messages"]) ? body["messages"] as Dict[] : [];
    stubState.lastMessages = messages.map((m) => String(m["content"] ?? "")).join("\n");
    if (stubState.mode === "fail") return new Response("boom", { status: 500 });
    if (stubState.mode === "slow") await Bun.sleep(2000);
    const normalContent = JSON.stringify({
      edits: [{
        start: 0, end: 3, from: "嗯那个", to: "", type: "filler",
        confidence: 0.95, reason: "去掉口癖", evidence: "context",
      }],
      overall_confidence: 0.95,
    });
    const emptyEdits = JSON.stringify({ edits: [], overall_confidence: 1 });
    const protectedEdit = JSON.stringify({
      edits: [{
        start: 4, end: 12, from: "20260815", to: "20260816", type: "format",
        confidence: 0.99, reason: "测试保护", evidence: "model",
      }],
      overall_confidence: 0.99,
    });
    let content = normalContent;
    if (stubState.mode === "empty") content = "";
    else if (stubState.mode === "emptyEdits") content = emptyEdits;
    else if (stubState.mode === "badJson") content = "这不是 JSON，只是普通文本。";
    else if (stubState.mode === "protected") content = protectedEdit;
    return Response.json({
      choices: [{ message: { role: "assistant", content } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });
  },
});

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir,
    GM_SPEECH_POLISH_TIMEOUT_MS: "1200",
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

async function postRaw(
  base: string, path: string, bytes: Uint8Array, headers: Dict = {},
): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Auth-Token": TOKEN,
      ...(headers as Record<string, string>),
    },
    body: bytes,
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function get(base: string, path: string): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function put(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const status = await get(base, "/api/stt/status");
  const speech = (status["speech"] as Dict) ?? {};
  check("模型状态", status["__status"] === 200 && status["ok"] === true
    && speech["engine"] === "sensevoice" && speech["ready"] === true
    && speech["stream"] === true && speech["sensevoice"] === true
    && speech["offline"] === undefined && speech["final"] === undefined
    && speech["denoise"] === undefined
    && String(speech["stream_dir"]).includes("streaming-zipformer")
    && String(speech["sensevoice_dir"]).includes("sense-voice"),
  JSON.stringify(status).slice(0, 400));

  const noKey = await post(base, "/api/stt/polish", { text: "  你好  " });
  check("无密钥原样返回", noKey["ok"] === true && noKey["text"] === "你好"
    && noKey["status"] === "fallback" && noKey["fallback_reason"] === "no_api_key",
  JSON.stringify(noKey));

  const chunkNoSid = await postRaw(base, "/api/stt/chunk", new Uint8Array([0, 0]));
  check("chunk 缺少 sid", chunkNoSid["__status"] === 400 && chunkNoSid["error"] === "缺少 sid",
    JSON.stringify(chunkNoSid));

  const finishNoSid = await post(base, "/api/stt/finish", {});
  check("finish 缺少 sid", finishNoSid["__status"] === 400
    && finishNoSid["error"] === "缺少 sid", JSON.stringify(finishNoSid));

  const noAudio = await postRaw(base, "/api/stt", new Uint8Array([0]));
  check("整段识别没有音频数据", noAudio["__status"] === 400
    && noAudio["error"] === "没有收到音频数据", JSON.stringify(noAudio));

  const empty = await post(base, "/api/stt/polish", { text: "   " });
  check("空文本", empty["ok"] === true && empty["text"] === "" && empty["status"] === "no_change",
    JSON.stringify(empty));

  writeFileSync(configPath, JSON.stringify({
    chat_api_key: "stub-key",
    chat_url: `http://127.0.0.1:${stub.port}/v1`,
    chat_model: "stub-model",
  }, null, 2));

  stubState.mode = "normal";
  const polished = await post(base, "/api/stt/polish", { text: "嗯那个你好" });
  const edits = Array.isArray(polished["edits"]) ? polished["edits"] as Dict[] : [];
  check("旧请求兼容 + 新契约矫正", polished["ok"] === true && polished["text"] === "你好"
    && polished["status"] === "applied" && edits.length === 1
    && edits[0]?.["source"] === "llm" && polished["raw"] === "嗯那个你好",
  JSON.stringify(polished));

  stubState.mode = "empty";
  const emptyReply = await post(base, "/api/stt/polish", { text: "原文" });
  check("空回复回退原文", emptyReply["ok"] === true && emptyReply["text"] === "原文"
    && emptyReply["status"] === "fallback" && emptyReply["fallback_reason"] === "empty_reply",
  JSON.stringify(emptyReply));

  stubState.mode = "fail";
  const failed = await post(base, "/api/stt/polish", { text: "原文二" });
  check("请求失败回退原文", failed["ok"] === true && failed["text"] === "原文二"
    && failed["status"] === "fallback" && failed["fallback_reason"] === "http_error",
  JSON.stringify(failed));

  stubState.mode = "badJson";
  const badJson = await post(base, "/api/stt/polish", { text: "坏JSON原文" });
  check("坏 JSON 重试后回退原文", badJson["ok"] === true && badJson["text"] === "坏JSON原文"
    && badJson["status"] === "fallback" && badJson["fallback_reason"] === "invalid_json",
  JSON.stringify(badJson));

  stubState.mode = "protected";
  const protectedResult = await post(base, "/api/stt/polish", { text: "订单号是20260815，金额129.9元" });
  check("保护片段拒绝模型编辑", protectedResult["ok"] === true
    && protectedResult["text"] === "订单号是20260815，金额129.9元"
    && protectedResult["status"] === "no_change"
    && Array.isArray(protectedResult["edits"]) && (protectedResult["edits"] as unknown[]).length === 0,
  JSON.stringify(protectedResult));

  stubState.mode = "emptyEdits";
  const glossaryResult = await post(base, "/api/stt/polish", {
    mode: "standard",
    raw_text: "因为之前的流失模型准确率不够高",
    context: {
      app_mode: "solo",
      language: "zh",
      glossary: [{ term: "流式模型", aliases: ["流失模型"], type: "project_term" }],
    },
  });
  const gEdits = Array.isArray(glossaryResult["edits"]) ? glossaryResult["edits"] as Dict[] : [];
  check("词典别名确定性替换", glossaryResult["ok"] === true
    && glossaryResult["text"] === "因为之前的流式模型准确率不够高"
    && glossaryResult["status"] === "applied"
    && gEdits.length === 1 && gEdits[0]?.["source"] === "deterministic"
    && stubState.lastMessages.includes("流式模型"),
  JSON.stringify(glossaryResult));

  const glossaryEmpty = await get(base, "/api/stt/glossary");
  check("词典初始为空", glossaryEmpty["__status"] === 200 && glossaryEmpty["ok"] === true
    && Array.isArray(glossaryEmpty["entries"]) && (glossaryEmpty["entries"] as unknown[]).length === 0,
  JSON.stringify(glossaryEmpty));

  const glossaryBad = await put(base, "/api/stt/glossary", { entries: "not-array" });
  check("词典非法请求返回 400", glossaryBad["__status"] === 400 && glossaryBad["ok"] === false,
    JSON.stringify(glossaryBad));

  const glossarySaved = await put(base, "/api/stt/glossary", {
    entries: [
      { term: "流式模型", aliases: ["流失模型", "流式模型", ""], locked: true },
      { term: "   ", aliases: ["无效"] },
      { term: "网关", aliases: "bad", type: "term" },
    ],
  });
  const savedEntries = Array.isArray(glossarySaved["entries"]) ? glossarySaved["entries"] as Dict[] : [];
  check("词典保存并规整条目", glossarySaved["__status"] === 200 && glossarySaved["ok"] === true
    && savedEntries.length === 2
    && savedEntries[0]?.["term"] === "流式模型"
    && savedEntries[0]?.["locked"] === true
    && Array.isArray(savedEntries[0]?.["aliases"])
    && (savedEntries[0]?.["aliases"] as string[]).length === 1
    && (savedEntries[0]?.["aliases"] as string[])[0] === "流失模型"
    && savedEntries[1]?.["term"] === "网关"
    && Array.isArray(savedEntries[1]?.["aliases"])
    && (savedEntries[1]?.["aliases"] as string[]).length === 0,
  JSON.stringify(glossarySaved));

  const glossaryReloaded = await get(base, "/api/stt/glossary");
  check("词典回读一致", glossaryReloaded["__status"] === 200
    && Array.isArray(glossaryReloaded["entries"])
    && (glossaryReloaded["entries"] as Dict[]).length === 2
    && (glossaryReloaded["entries"] as Dict[])[0]?.["term"] === "流式模型",
  JSON.stringify(glossaryReloaded));

  stubState.mode = "emptyEdits";
  const fileGlossaryResult = await post(base, "/api/stt/polish", {
    mode: "standard",
    raw_text: "因为之前的流失模型准确率不够高",
  });
  const fileGlossaryEdits = Array.isArray(fileGlossaryResult["edits"])
    ? fileGlossaryResult["edits"] as Dict[] : [];
  check("文件词典别名确定性替换", fileGlossaryResult["ok"] === true
    && fileGlossaryResult["text"] === "因为之前的流式模型准确率不够高"
    && fileGlossaryResult["status"] === "applied"
    && fileGlossaryEdits.length === 1 && fileGlossaryEdits[0]?.["source"] === "deterministic",
  JSON.stringify(fileGlossaryResult));

  stubState.mode = "slow";
  const timeoutResult = await post(base, "/api/stt/polish", { text: "超时原文" });
  check("超时回退原文", timeoutResult["ok"] === true && timeoutResult["text"] === "超时原文"
    && timeoutResult["status"] === "fallback" && timeoutResult["fallback_reason"] === "timeout",
  JSON.stringify(timeoutResult));

  if (failures.length) {
    console.log("FAIL stt-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   stt-api");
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

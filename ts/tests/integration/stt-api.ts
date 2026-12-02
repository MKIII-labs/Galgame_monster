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

const offline = join(models, "sherpa-onnx-paraformer-zh-small-2024-03-09");
const stream = join(models, "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30");
const final = join(models, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17");
for (const d of [offline, stream, final]) mkdirSync(d, { recursive: true });
for (const [d, names] of [
  [offline, ["tokens.txt", "model.int8.onnx"]],
  [stream, ["tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"]],
  [final, ["tokens.txt", "model.int8.onnx"]],
] as Array<[string, string[]]>) {
  for (const n of names) writeFileSync(join(d, n), "");
}
writeFileSync(join(models, "dpdfnet_baseline.onnx"), "");

const configPath = resolve(dataDir, "config.json");
writeFileSync(configPath, JSON.stringify({}), "utf8");

const stubState = { mode: "normal" as "normal" | "empty" | "fail" };
const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    await req.json();
    if (stubState.mode === "fail") return new Response("boom", { status: 500 });
    return Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: stubState.mode === "empty" ? "" : "修正后的文本。",
        },
      }],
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

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const status = await get(base, "/api/stt/status");
  const speech = (status["speech"] as Dict) ?? {};
  check("模型状态", status["__status"] === 200 && status["ok"] === true
    && speech["ready"] === true && speech["offline"] === true
    && speech["stream"] === true && speech["denoise"] === true
    && speech["final"] === true
    && String(speech["model_dir"]).includes("sherpa-onnx-paraformer")
    && String(speech["stream_dir"]).includes("streaming-zipformer"),
  JSON.stringify(status).slice(0, 400));

  const noKey = await post(base, "/api/stt/polish", { text: "  你好  " });
  check("无密钥原样返回", noKey["ok"] === true && noKey["text"] === "你好",
    JSON.stringify(noKey));

  const chunkNoSid = await postRaw(base, "/api/stt/chunk", new Uint8Array([0, 0]));
  check("chunk 缺少 sid", chunkNoSid["__status"] === 400 && chunkNoSid["error"] === "缺少 sid",
    JSON.stringify(chunkNoSid));

  const finishNoSid = await post(base, "/api/stt/finish", {});
  check("finish 缺少 sid", finishNoSid["__status"] === 400
    && finishNoSid["error"] === "缺少 sid", JSON.stringify(finishNoSid));

  const noAudio = await postRaw(base, "/api/stt", new Uint8Array([0]));
  check("离线识别没有音频数据", noAudio["__status"] === 400
    && noAudio["error"] === "没有收到音频数据", JSON.stringify(noAudio));

  rmSync(join(models, "dpdfnet_baseline.onnx"));
  const noDenoise = await post(base, "/api/stt/start", { denoise: true });
  check("降噪模型未就绪", noDenoise["__status"] === 400
    && String(noDenoise["error"]).includes("降噪模型未就绪"), JSON.stringify(noDenoise));
  writeFileSync(join(models, "dpdfnet_baseline.onnx"), "");

  const empty = await post(base, "/api/stt/polish", { text: "   " });
  check("空文本", empty["ok"] === true && empty["text"] === "", JSON.stringify(empty));

  writeFileSync(configPath, JSON.stringify({
    chat_api_key: "stub-key",
    chat_url: `http://127.0.0.1:${stub.port}/v1`,
    chat_model: "stub-model",
  }, null, 2));

  const polished = await post(base, "/api/stt/polish", { text: "嗯那个你好" });
  check("模型矫正", polished["ok"] === true && polished["text"] === "修正后的文本。",
    JSON.stringify(polished));

  stubState.mode = "empty";
  const emptyReply = await post(base, "/api/stt/polish", { text: "原文" });
  check("空回复回退原文", emptyReply["text"] === "原文", JSON.stringify(emptyReply));

  stubState.mode = "fail";
  const failed = await post(base, "/api/stt/polish", { text: "原文二" });
  check("请求失败回退原文", failed["text"] === "原文二", JSON.stringify(failed));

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

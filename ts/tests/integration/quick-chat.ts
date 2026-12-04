/**
 * 非流式轻量调用的功能验证（TS 单侧，不需要 Python）：
 * openai / anthropic / 空正文 / 5xx 重试 / 4xx 抛错（含超长判定）/ 缓存命中 / 停止。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/quick-chat.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-quick-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });

const { quickChat, QuickChatError } = await import("../../apps/server/src/domain/llm/quick.ts");
const { isContextOverflowError } = await import("../../apps/server/src/domain/context.ts");
const { loadUsage } = await import("../../apps/server/src/domain/usage.ts");

type Dict = Record<string, unknown>;

const hits: Record<string, number> = { ok: 0, empty: 0, retry: 0, bad: 0 };

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.includes("/fail")) {
      return new Response(JSON.stringify({ error: "light down" }), { status: 500 });
    }
    const body = (await req.json().catch(() => ({}))) as Dict;
    const messages = Array.isArray(body["messages"]) ? (body["messages"] as Dict[]) : [];
    const first = String(messages[0]?.["content"] ?? "");
    const marker = first.split(":")[0] || "ok";
    const n = (hits[marker] ?? 0) + 1;
    hits[marker] = n;
    if (normalizePath(url.pathname)) {
      return Response.json({
        content: [{ type: "text", text: "pong-an" }],
        usage: { input_tokens: 5, output_tokens: 1 },
        stop_reason: "end_turn",
      });
    }
    if (marker === "retry" && n === 1) {
      return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    }
    if (marker === "bad") {
      return new Response(
        JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens." } }),
        { status: 400 },
      );
    }
    const text = marker === "empty" ? "" : `pong-${marker}`;
    return Response.json({
      choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
  },
});

function normalizePath(path: string): boolean {
  return path.endsWith("/messages");
}

const base = `http://127.0.0.1:${stub.port}`;
const cfg = { chat_kind: "openai", hybrid_mode: "off" } as Dict;

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

function usageRows(): Dict[] {
  return loadUsage();
}

async function main(): Promise<void> {
  // 1) openai 正常
  const t1 = await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "ok:1" }],
    maxTokens: 32, source: "summary", cfg,
  });
  check("openai 正文", t1 === "pong-ok", t1);
  const rows = usageRows();
  check("usage 已记录", rows.length === 1 && rows[0]["source"] === "summary"
    && rows[0]["api"] === "chat" && rows[0]["prompt"] === 10
    && rows[0]["completion"] === 2, JSON.stringify(rows));

  // 2) 缓存命中：同样消息不再打服务端
  const before = hits["ok"];
  await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "ok:1" }],
    maxTokens: 32, source: "summary", cfg,
  });
  check("缓存命中", hits["ok"] === before, String(hits["ok"]));

  // 3) 空正文
  const t3 = await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "empty:1" }],
    maxTokens: 32, source: "gal", cfg,
  });
  check("空正文返回空串", t3 === "", JSON.stringify(t3));
  check("空正文也记账", usageRows().length >= 2);

  // 4) 5xx 重试
  const t4 = await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "retry:1" }],
    maxTokens: 32, source: "gal", tries: 2, useCache: false, cfg,
  });
  check("5xx 后重试成功", t4 === "pong-retry" && hits["retry"] === 2,
    `${t4} / ${hits["retry"]}`);

  // 5) 4xx 抛错且可识别上下文超长
  let err: unknown = null;
  try {
    await quickChat({
      apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "bad:1" }],
      maxTokens: 32, source: "gal", useCache: false, cfg,
    });
  } catch (e) {
    err = e;
  }
  check("4xx 抛出 QuickChatError", err instanceof QuickChatError
    && (err as InstanceType<typeof QuickChatError>).status === 400, String(err));
  check("超长错误可识别", isContextOverflowError(err), String(err));

  // 6) anthropic 协议
  const t6 = await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "anthropic:1" }],
    maxTokens: 32, source: "summary", useCache: false,
    cfg: { chat_kind: "anthropic", hybrid_mode: "off" },
  });
  check("anthropic 正文", t6 === "pong-an", t6);
  check("anthropic usage", usageRows().some((r) => r["prompt"] === 5 && r["completion"] === 1),
    JSON.stringify(usageRows().slice(-2)));

  // 7) 停止：不发请求
  const stop = { isSet: () => true };
  const beforeOk = hits["ok"];
  const t7 = await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m", messages: [{ role: "user", content: "ok:2" }],
    maxTokens: 32, source: "gal", stop, cfg,
  });
  check("停止返回空串", t7 === "" && hits["ok"] === beforeOk);

  // 8) 轻量模型 5xx：回退主模型
  const t8 = await quickChat({
    apiKey: "k", apiUrl: base, apiModel: "m",
    messages: [{ role: "user", content: "fallback:1" }],
    maxTokens: 32, source: "summary", tries: 1, useCache: false,
    cfg: {
      chat_kind: "openai", hybrid_mode: "off",
      light_model: "lm", light_url: `${base}/fail`, light_api_key: "k", light_kind: "openai",
    },
  });
  check("轻量模型失败回退主模型", t8 === "pong-fallback", t8);
  check("回退后按主模型记账",
    usageRows().some((r) => r["model"] === "m" && r["source"] === "summary"),
    JSON.stringify(usageRows().slice(-2)));

  if (failures.length) {
    console.log("FAIL quick-chat");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   quick-chat");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    stub.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});

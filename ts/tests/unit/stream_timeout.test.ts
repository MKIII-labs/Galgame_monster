/**
 * 流式看门狗：idle / stall 超时分支。
 *
 * 用本地 SSE 服务模拟上游：控制「发不发数据」「发什么」，
 * 验证 90s/45s 那类误杀不会再出现（尤其是正文刚开始后仍按思考模型放宽）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { streamChat } from "../../apps/server/src/domain/llm/stream.ts";

const enc = new TextEncoder();
const sse = (obj: unknown): Uint8Array => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let server: ReturnType<typeof Bun.serve> | null = null;

afterEach(() => {
  try { server?.stop(true); } catch { /* 已停 */ }
  server = null;
});

function serve(handler: (c: ReadableStreamDefaultController<Uint8Array>) => void): string {
  server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { handler(c); },
        cancel() { /* client abort */ },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return `http://127.0.0.1:${server.port}/v1/chat/completions`;
}

const tick = (c: ReadableStreamDefaultController<Uint8Array>, data: Uint8Array) => {
  try { c.enqueue(data); } catch { /* 已关闭 */ }
};

describe("streamChat 看门狗", () => {
  test("idle：完全没有任何数据，超时后返回 idle", async () => {
    // 只发 SSE 注释（不是 data 行）：连接保持打开，但没有有效数据 → 应判 idle
    const url = serve((c) => tick(c, enc.encode(":\n\n")));
    const t0 = Date.now();
    const res = await streamChat("k", url, "m", [{ role: "user", content: "hi" }], {
      idleTimeout: 0.1,
      stallTimeout: 0,
    });
    expect(res.stream_state).toBe("idle");
    expect(res.failed).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("正常：收到 reasoning + 正文 + [DONE] 后结束", async () => {
    const url = serve((c) => {
      tick(c, sse({ choices: [{ delta: { reasoning_content: "先想一下" } }] }));
      tick(c, sse({ choices: [{ delta: { content: "答案" }, finish_reason: "stop" }] }));
      tick(c, enc.encode("data: [DONE]\n\n"));
      c.close();
    });
    const res = await streamChat("k", url, "m", [{ role: "user", content: "hi" }], {
      idleTimeout: 5,
      stallTimeout: 5,
    });
    expect(res.stream_state).not.toBe("idle");
    expect(res.reasoning).toContain("先想一下");
    expect(res.visible).toContain("答案");
  });

  test("stall：正文开始后仍按思考模型放宽，不会被短阈值误杀（回归）", async () => {
    // 上游先给 reasoning + 正文，然后只发空心跳（保持连接但无增量），最后正常结束。
    // 旧逻辑：正文一旦开始，stallCap 回落到 stallTimeout=100ms，必然被误杀。
    // 新逻辑：出现过 reasoning → stallCap=max(stall, idle)=600ms，能安全等到结束。
    const url = serve((c) => {
      tick(c, sse({ choices: [{ delta: { reasoning_content: "推理" } }] }));
      tick(c, sse({ choices: [{ delta: { content: "答" } }] }));
      const timer = setInterval(() => tick(c, sse({ choices: [{ delta: {} }] })), 120);
      setTimeout(() => {
        clearInterval(timer);
        tick(c, enc.encode("data: [DONE]\n\n"));
        try { c.close(); } catch { /* 已关闭 */ }
      }, 500);
    });
    const res = await streamChat("k", url, "m", [{ role: "user", content: "hi" }], {
      idleTimeout: 0.6,
      stallTimeout: 0.1,
    });
    expect(res.stream_state).not.toBe("idle");
    expect(res.visible).toContain("答");
  });
});

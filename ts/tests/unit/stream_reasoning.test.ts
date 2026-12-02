/**
 * 流式分片 / 编码回归：多字节中文被 TCP 从中间切断时，正文与思考都不能
 * 出现丢字、重复或替换字符（U+FFFD）。对应「流式输出杂乱」的传输层根因。
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sse(obj: unknown): Uint8Array {
  return enc.encode("data: " + JSON.stringify(obj) + "\n\n");
}
function piece(delta: Record<string, unknown>, finish: string | null = null): Uint8Array {
  return sse({ choices: [{ index: 0, delta, finish_reason: finish }] });
}

test("中文跨分片：思考与正文不丢字、不重复、无 U+FFFD", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "gm-stream-"));
  process.env.GM_DATA_DIR = dataDir;

  const reasoning = "**第一段**：先核对 `ts/apps/server` 的分片逻辑。\n\n";
  const content = "## 结论\n\n这是**正文**与 `inline code`，中文必须完整。\n\n";
  const chunks: Uint8Array[] = [
    piece({ role: "assistant", content: "" }),
    piece({ reasoning_content: reasoning }),
    piece({ content }),
    piece({}, "stop"),
    enc.encode("data: [DONE]\n\n"),
  ];

  const stub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      let i = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (i >= chunks.length) { controller.close(); return; }
          const bytes = chunks[i++];
          // 故意从 1/3 处切断：多字节汉字经常正好跨在两个 TCP 分片之间
          const at = Math.max(1, Math.floor(bytes.length / 3));
          controller.enqueue(bytes.slice(0, at));
          await sleep(2);
          controller.enqueue(bytes.slice(at));
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    },
  });

  try {
    const { streamChat } = await import("../../apps/server/src/domain/llm/stream.ts");
    const deltas: string[] = [];
    const reasons: string[] = [];
    const res = await streamChat("k", `http://127.0.0.1:${stub.port}/v1/chat/completions`,
      "mock-model", [{ role: "user", content: "hi" }], {
        onVisible: (t: string) => deltas.push(t),
        emit: (ev: Record<string, unknown>) => {
          if (ev["type"] === "reasoning") reasons.push(String(ev["text"] ?? ""));
        },
        allowTool: true,
        tools: [],
      });

    const visible = deltas.join("");
    expect(visible).toBe(content);
    expect(reasons.join("")).toBe(reasoning);
    expect(res.visible).toBe(content);
    expect(res.reasoning).toBe(reasoning);
    expect(visible.includes("\uFFFD")).toBe(false);
    expect(reasons.join("").includes("\uFFFD")).toBe(false);
    // 同一段不能因分片重放出现两次
    expect(visible.split("## 结论").length - 1).toBe(1);
    expect(reasons.join("").split("第一段").length - 1).toBe(1);
  } finally {
    stub.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

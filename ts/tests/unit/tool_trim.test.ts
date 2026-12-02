/**
 * 工具结果折叠（trim_tool_results / _fold_summary）。
 *
 * 文件名必须排在 core.test.ts 之后：core 在模块加载时设置 GM_DATA_DIR，
 * 若本文件先加载并 import 到 @gm/shared/paths，会把 DATA_DIR 固定成真实目录。
 */
import { describe, expect, test } from "bun:test";

type Ctx = typeof import("../../apps/server/src/domain/context.ts");

async function load(): Promise<Ctx> {
  return await import("../../apps/server/src/domain/context.ts");
}

describe("context 工具结果折叠", () => {
  test("foldSummary 保留工具名 / 目标 / 首尾 / 关键行", async () => {
    const { TOOL_MSG_PREFIX, foldSummary } = await load();
    const text = TOOL_MSG_PREFIX + "\n【read_file】\n文件：a.txt\n开头一行\n错误：boom\n"
      + "中间\n结尾一行";
    const out = foldSummary(text);
    expect(out).toContain("【read_file】已折叠");
    expect(out).toContain("文件：a.txt");
    expect(out).toContain("关键：错误：boom");
    expect(out).toContain("开头：");
    expect(out).toContain("结尾：");
  });

  test("foldSummary web_search 保留来源", async () => {
    const { TOOL_MSG_PREFIX, foldSummary } = await load();
    const text = TOOL_MSG_PREFIX + "\n【web_search】\n[1] https://a\n[2] https://b\n其它";
    const out = foldSummary(text, 400);
    expect(out).toContain("已折叠");
    expect(out).toContain("[1] https://a；[2] https://b");
  });

  test("trimToolResults 只折较早的、保留最近 N 条", async () => {
    const { TOOL_MSG_PREFIX, FOLDED_MARK, trimToolResults } = await load();
    const mk = (tag: string): Record<string, unknown> => ({
      role: "user",
      content: TOOL_MSG_PREFIX + `\n【read_file】\n文件：${tag}\n` + "x".repeat(2000),
    });
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: "sys" },
      mk("a.txt"),
      mk("b.txt"),
      mk("c.txt"),
    ];
    const stats: { cursor?: number } = {};
    const dropped = trimToolResults(messages, 10, 1, 240, null, 0, stats);
    expect(dropped).toBe(2);
    expect(String(messages[1]["content"])).toContain(FOLDED_MARK);
    expect(String(messages[2]["content"])).toContain(FOLDED_MARK);
    expect(String(messages[3]["content"])).toContain("c.txt");
    expect(stats.cursor).toBe(3);
    expect(trimToolResults(messages, 1, 1)).toBe(0);
  });

  test("startIndex 之前的消息不处理", async () => {
    const { TOOL_MSG_PREFIX, FOLDED_MARK, trimToolResults } = await load();
    const mk = (): Record<string, unknown> => ({
      role: "user",
      content: TOOL_MSG_PREFIX + "\n【read_file】\n" + "x".repeat(2000),
    });
    const messages = [mk(), mk()];
    expect(trimToolResults(messages, 1, 0, 240, null, 1)).toBe(1);
    expect(String(messages[0]["content"])).not.toContain(FOLDED_MARK);
    expect(String(messages[1]["content"])).toContain(FOLDED_MARK);
  });
});

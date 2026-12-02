/**
 * 正文清理 / 文本工具协议 / 流式摘除的离线 parity：
 * 期望值由 ts/tools/dump_text_cases.py 从 Python 导出。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import fixture from "../parity/fixtures/llm_text.json";
import {
  detailMessage,
  extractBareCalls,
  extractTextCalls,
  fenceSpans,
  httpFailure,
  looksLikeBilling,
  looksLikeContextOverflow,
  looksLikeRateLimit,
  parseRetryAfter,
  pseudoCallTagged,
  shortError,
  stripControlMarkers,
  stripUnknownTags,
} from "../../apps/server/src/domain/llm/text.ts";
import {
  ToolExtractor,
} from "../../apps/server/src/domain/agent/memoryExtractor.ts";

type Case = { input: any; out: any };
const f = fixture as unknown as Record<string, Case[]>;

test("text: stripControlMarkers / stripUnknownTags", () => {
  for (const c of f["strip_control_markers"]) expect(stripControlMarkers(c.input)).toBe(c.out);
  for (const c of f["strip_unknown_tags"]) expect(stripUnknownTags(c.input)).toBe(c.out);
});

test("text: pseudoCallTagged / fenceSpans", () => {
  for (const c of f["pseudo_call_tagged"]) expect(pseudoCallTagged(c.input)).toBe(c.out);
  for (const c of f["fence_spans"]) {
    expect(fenceSpans(String(c.input)).map((x) => [x.start, x.bodyStart, x.bodyEnd, x.end, x.lang]))
      .toEqual(c.out);
  }
});

test("text: extractTextCalls / extractBareCalls", () => {
  for (const c of f["extract_text_calls"]) expect(extractTextCalls(c.input)).toEqual(c.out);
  for (const c of f["extract_bare_calls"]) expect(extractBareCalls(c.input)).toEqual(c.out);
});

test("extractor: tool 流式摘除与 Python 一致", () => {
  for (const c of f["tool_feeds"]) {
    const mx = ToolExtractor();
    const steps = (c.input as string[]).map((chunk) => mx.feed(chunk));
    const finish = mx.finish();
    expect({
      steps,
      visible: mx.visibleText(),
      block: mx.blockText,
      closed: mx.closed,
      finish,
    }).toEqual(c.out);
  }
});

test("text: 上游错误分类与 Python 一致", () => {
  for (const c of f["looks_like_context_overflow"]) expect(looksLikeContextOverflow(c.input)).toBe(c.out);
  for (const c of f["looks_like_billing"]) expect(looksLikeBilling(c.input)).toBe(c.out);
  for (const c of f["looks_like_rate_limit"]) expect(looksLikeRateLimit(c.input)).toBe(c.out);
  for (const c of f["short_error"]) {
    const [text, n] = c.input as [string, number];
    expect(shortError(text, n)).toBe(c.out);
  }
  for (const c of f["detail_message"]) expect(detailMessage(c.input)).toBe(c.out);
  for (const c of f["parse_retry_after"]) expect(parseRetryAfter(c.input)).toBe(c.out);
  for (const c of f["http_failure"]) {
    const [status, detail] = c.input as [number, string];
    expect(httpFailure(status, detail)).toEqual(c.out);
  }
});

test("text: DeepSeek DSML invoke / parameter 能识别并摘除", () => {
  // 新版 DSML：invoke + parameter（string="true" 取原文，否则按 JSON 解析）
  const raw = "先看目录。\n\n"
    + '<｜｜DSML｜｜ invoke name="list_dir">\n'
    + '<｜｜DSML｜｜ parameter name="path" string="true">.</｜｜DSML｜｜ parameter>\n'
    + "</｜｜DSML｜｜ invoke>\n"
    + '<｜｜DSML｜｜ invoke name="read_file">\n'
    + '<｜｜DSML｜｜ parameter name="path" string="true">a.md</｜｜DSML｜｜ parameter>\n'
    + '<｜｜DSML｜｜ parameter name="start" string="false">3</｜｜DSML｜｜ parameter>\n'
    + "</｜｜DSML｜｜ invoke>\n"
    + "</｜｜DSML｜｜ calls>";
  expect(pseudoCallTagged(raw)).toBe(true);
  const [visibleRaw, block] = extractTextCalls(raw);
  // 流式收尾还会过一遍 stripControlMarkers：残缺的 DSML 标签不能留在正文里
  expect(stripControlMarkers(visibleRaw).trim()).toBe("先看目录。");
  expect(JSON.parse(block).calls).toEqual([
    { tool: "list_dir", args: { path: "." } },
    { tool: "read_file", args: { path: "a.md", start: 3 } },
  ]);
  // 带 <｜｜DSML｜｜ calls> 包裹时整块摘除
  const wrapped = '看看。\n<｜｜DSML｜｜ calls>\n'
    + '<｜｜DSML｜｜ invoke name="list_dir">\n'
    + '<｜｜DSML｜｜ parameter name="path" string="true">ts</｜｜DSML｜｜ parameter>\n'
    + "</｜｜DSML｜｜ invoke>\n"
    + "</｜｜DSML｜｜ calls>";
  const [wv, wb] = extractTextCalls(wrapped);
  expect(wv.trim()).toBe("看看。");
  expect(JSON.parse(wb).calls).toEqual([{ tool: "list_dir", args: { path: "ts" } }]);
  // 残块兜底：标签本身绝不进正文
  expect(stripControlMarkers('<｜｜DSML｜｜ invoke name="x">')).not.toContain("DSML");
});

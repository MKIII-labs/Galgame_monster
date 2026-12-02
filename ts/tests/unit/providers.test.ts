/**
 * providers / thinking 的离线 parity：期望值由 Python 版导出
 * （ts/tools/dump_provider_cases.py → fixtures/providers.json）。
 * 改了协议层后重新导出一次即可发现差异。
 */
import { expect, test } from "bun:test";
import fixture from "../parity/fixtures/providers.json";
import * as providers from "../../apps/server/src/domain/llm/providers.ts";
import { effectiveThinkMode, thinkingPayload } from "../../apps/server/src/domain/config.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Case = { input: any; out: any };
const f = fixture as unknown as Record<string, Case[]>;

test("providers: anthropic_body 与 Python 一致", () => {
  for (const c of f["anthropic_body"]) {
    const inp = c.input as Record<string, unknown>;
    const out = providers.anthropicBody(String(inp["model"]), inp["messages"], {
      max_tokens: inp["max_tokens"] as number | undefined,
      think: inp["think"],
      stream: inp["stream"] as boolean | undefined,
      tools: inp["tools"],
      tool_choice: inp["tool_choice"],
      temperature: (inp["temperature"] as number | undefined) ?? null,
      cache: Boolean(inp["cache"]),
    });
    expect(out).toEqual(c.out);
  }
});

test("providers: kind_of / anthropic_url / headers", () => {
  for (const c of f["kind_of"]) {
    const [url, kind] = c.input as [string, string];
    expect(providers.kindOf(url, kind)).toBe(c.out);
  }
  for (const c of f["anthropic_url"]) {
    expect(providers.anthropicUrl(c.input)).toBe(c.out);
  }
  expect(providers.anthropicHeaders("k")).toEqual({
    "x-api-key": "k",
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json; charset=utf-8",
  });
});

test("providers: 流式事件解析与 Python 一致", () => {
  for (const c of f["anthropic_tool_event"]) {
    expect(providers.anthropicToolEvent(c.input)).toEqual(c.out);
  }
  for (const c of f["delta"]) {
    expect(providers.delta(c.input)).toEqual(c.out);
  }
  for (const c of f["is_done"]) {
    expect(providers.isDone(c.input)).toBe(c.out);
  }
});

test("providers: usage / text 与 Python 一致", () => {
  for (const c of f["usage_of"]) {
    const [raw, hint] = c.input as [unknown, number];
    expect(providers.usageOf(raw, hint)).toEqual(c.out);
  }
  for (const c of f["text_of"]) {
    expect(providers.textOf(c.input)).toBe(c.out);
  }
});

test("config: thinking_payload 与 Python 一致", () => {
  for (const c of f["thinking_payload"]) {
    const [mode, enabled, level] = c.input as [string, boolean, unknown];
    expect(thinkingPayload(mode, enabled, level)).toEqual(c.out);
  }
});

test("config: effectiveThinkMode 按配置 / 地址判断", () => {
  expect(effectiveThinkMode("https://api.deepseek.com/v1/chat/completions", { chat_think_mode: "" }))
    .toBe("deepseek");
  expect(effectiveThinkMode("https://api.openai.com/v1/chat/completions", { chat_think_mode: "" }))
    .toBe("openai");
  expect(effectiveThinkMode("http://127.0.0.1:11434/v1", { chat_think_mode: "" })).toBe("ollama");
  expect(effectiveThinkMode("http://127.0.0.1:11434/v1", { chat_think_mode: "openai" })).toBe("openai");
  expect(effectiveThinkMode("https://x", { chat_think_mode: "off" })).toBe("off");
});

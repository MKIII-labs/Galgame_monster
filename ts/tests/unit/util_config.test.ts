import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, defaultConfig, effectiveOutputCap } from "../../apps/server/src/domain/config.ts";

describe("chat_max_tokens 默认与输出上限", () => {
  test("默认单次输出上限为 65536", () => {
    expect(DEFAULT_CONFIG["chat_max_tokens"]).toBe(65536);
    expect(defaultConfig()["chat_max_tokens"]).toBe(65536);
  });

  test("大窗口下仍按 chat_max_tokens 生效，且超出窗口 25% 时被比例钳制", () => {
    const cfg = defaultConfig();
    expect(effectiveOutputCap(null, cfg)).toBe(65536);
    const huge = { ...cfg, chat_max_tokens: 999999, chat_context_limit: 100000 };
    expect(effectiveOutputCap(null, huge)).toBe(25000);
  });
});

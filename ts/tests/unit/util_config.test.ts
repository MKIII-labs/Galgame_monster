import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, defaultConfig, effectiveOutputCap, requestBudget } from "../../apps/server/src/domain/config.ts";
import { COMPRESS_KEEP_RATIO } from "../../apps/server/src/domain/context.ts";

describe("chat_max_tokens 默认与输出上限", () => {
  test("默认单次输出上限为 128000", () => {
    expect(DEFAULT_CONFIG["chat_max_tokens"]).toBe(128000);
    expect(defaultConfig()["chat_max_tokens"]).toBe(128000);
  });

  test("大窗口下仍按 chat_max_tokens 生效，且超出窗口 25% 时被比例钳制", () => {
    const cfg = defaultConfig();
    expect(effectiveOutputCap(null, cfg)).toBe(128000);
    const huge = { ...cfg, chat_max_tokens: 999999, chat_context_limit: 100000 };
    expect(effectiveOutputCap(null, huge)).toBe(25000);
  });
});

test("原生视觉工具附图上限默认可配置为 8", () => {
  expect(DEFAULT_CONFIG["agent_native_vision_max"]).toBe(8);
  expect(defaultConfig()["agent_native_vision_max"]).toBe(8);
});

describe("上下文预算精简公式", () => {
  test("预算 = min(窗口 × compress_ratio, 窗口 − 输出上限)，不再受 reserve / headroom 影响", () => {
    const cfg = defaultConfig();
    // 默认窗口 1,000,000；输出 128,000；0.8×窗口=800,000；窗口−输出=872,000 → 800,000
    expect(requestBudget(cfg)).toBe(800000);
    const noCap = { ...cfg, chat_max_tokens: 0, chat_output_window_ratio: 0.25 };
    // 输出 = 250,000；0.8×窗口=800,000；窗口−输出=750,000 → 750,000
    expect(requestBudget(noCap)).toBe(750000);
    const small = { ...cfg, chat_context_limit: 128000, chat_max_tokens: 128000 };
    // 输出 = min(128000, 32000) = 32000；0.8×128000=102400；128000−32000=96000 → 96000
    expect(requestBudget(small)).toBe(96000);
    // 旧键不再影响预算
    const legacy = { ...small, chat_reserve_output: 99999, chat_output_headroom: 99999 };
    expect(requestBudget(legacy)).toBe(96000);
  });

  test("不限窗口时预算为 0", () => {
    expect(requestBudget({ ...defaultConfig(), chat_context_limit: 0 })).toBe(0);
  });
});

test("压缩保留比例默认值统一为 0.16", () => {
  expect(defaultConfig()["compress_keep_ratio"]).toBe(0.16);
  expect(COMPRESS_KEEP_RATIO).toBe(0.16);
});

test("通知默认配置：事件 × 通道矩阵全开，免打扰 / 静默时段默认关闭", () => {
  const cfg = defaultConfig();
  for (const ev of ["done", "ask", "error", "remind"]) {
    for (const ch of ["banner", "sound", "center"]) {
      expect(cfg["notify_" + ev + "_" + ch]).toBe(true);
    }
  }
  expect(cfg["notify_dnd"]).toBe(false);
  expect(cfg["notify_quiet_enabled"]).toBe(false);
  expect(cfg["notify_quiet_start"]).toBe("22:00");
  expect(cfg["notify_quiet_end"]).toBe("08:00");
});

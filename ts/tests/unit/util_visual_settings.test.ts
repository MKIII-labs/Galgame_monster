/**
 * 视觉舒适度配置：默认值 + 校验规则。
 *
 * 锁定「跟随系统主题、全局字号 / 行高、界面密度、护眼色温」四个键，
 * 防止后续改默认值时把前端已经落地的开关丢掉。
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../../apps/server/src/domain/config.ts";
import { validatePatch } from "../../apps/server/src/domain/settings.ts";

describe("视觉舒适度配置", () => {
  test("默认值：字号 / 行高为 1，密度舒适，护眼关闭", () => {
    expect(DEFAULT_CONFIG["ui_font_scale"]).toBe(1);
    expect(DEFAULT_CONFIG["ui_line_scale"]).toBe(1);
    expect(DEFAULT_CONFIG["ui_density"]).toBe("comfortable");
    expect(DEFAULT_CONFIG["eye_care"]).toBe("off");
    expect(DEFAULT_CONFIG["ui_contrast"]).toBe("normal");
    expect(DEFAULT_CONFIG["eye_care_night_enabled"]).toBe(false);
    expect(DEFAULT_CONFIG["reader_auto_eye_care"]).toBe(false);
    expect(DEFAULT_CONFIG["reader_follow_global_font"]).toBe(false);
    expect(DEFAULT_CONFIG["eye_break_reminder"]).toBe(false);
  });

  test("theme 允许三态（含跟随系统）", () => {
    expect(validatePatch({ theme: "auto" })).toEqual([]);
    expect(validatePatch({ theme: "light" })).toEqual([]);
    expect(validatePatch({ theme: "dark" })).toEqual([]);
    expect(validatePatch({ theme: "aurora" }).length).toBe(1);
  });

  test("字号 / 行高有范围，密度与护眼只收枚举值", () => {
    expect(validatePatch({ ui_font_scale: 1.2, ui_line_scale: 1.08 })).toEqual([]);
    expect(validatePatch({ ui_font_scale: 1.4 }).length).toBe(1);
    expect(validatePatch({ ui_line_scale: 0.8 }).length).toBe(1);
    expect(validatePatch({ ui_density: "compact" })).toEqual([]);
    expect(validatePatch({ ui_density: "tight" }).length).toBe(1);
    expect(validatePatch({ eye_care: "strong" })).toEqual([]);
    expect(validatePatch({ eye_care: "warm" }).length).toBe(1);
  });

  test("P2：高对比度与场景化开关", () => {
    expect(validatePatch({ ui_contrast: "high" })).toEqual([]);
    expect(validatePatch({ ui_contrast: "higher" }).length).toBe(1);
    expect(validatePatch({
      eye_care_night_enabled: true,
      reader_auto_eye_care: true,
      reader_follow_global_font: true,
      eye_break_reminder: true,
    })).toEqual([]);
    expect(validatePatch({ eye_break_reminder: "yes please" }).length).toBe(1);
  });
});

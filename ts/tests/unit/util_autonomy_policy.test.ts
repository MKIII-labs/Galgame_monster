/**
 * 提问策略：对齐 app/autonomy_policy.py 的分类与三档决策。
 * 文件名必须排在 core.test.ts 之后：core 在模块加载时设置 GM_DATA_DIR。
 */
import { describe, expect, test } from "bun:test";
import {
  classify, decide, normalizeMode, splitAskPolicy,
} from "../../apps/server/src/domain/autonomyPolicy.ts";

describe("autonomy policy", () => {
  test("normalizeMode：非法值回落 smart", () => {
    expect(normalizeMode("auto")).toBe("auto");
    expect(normalizeMode("SMART")).toBe("smart");
    expect(normalizeMode("ask")).toBe("ask");
    expect(normalizeMode("")).toBe("smart");
    expect(normalizeMode("whatever")).toBe("smart");
  });

  test("classify：高风险 / 缺信息 / 偏好", () => {
    expect(classify("要删除这个目录吗？", ["是", "否"]))
      .toEqual(["high", "涉及删除 / 覆盖 / 发布 / 付款 / 凭据等不可逆操作"]);
    expect(classify("请提供生产环境的 API key", [])[0]).toBe("high");
    expect(classify("请提供外部的数据文件", [])[0]).toBe("info");
    expect(classify("选哪个配色？", ["深色", "浅色"])[0]).toBe("low");
    expect(classify("", [])[0]).toBe("low");
  });

  test("decide：ask 一律弹卡，smart 高风险弹卡", async () => {
    const a = await decide("删除吗？", ["是", "否"], "", "ask");
    expect(a.action).toBe("ask");
    expect(a.answer).toBe("");
    const b = await decide("删除吗？", ["是", "否"], "", "smart");
    expect(b.action).toBe("ask");
  });

  test("decide：auto 高风险也给可回滚方案，且不调模型", async () => {
    const d = await decide("要执行 rm -rf 吗？", [], "", "auto");
    expect(d.action).toBe("auto");
    expect(d.risk).toBe("high");
    expect(d.answer).toContain("不要执行删除");
  });

  test("splitAskPolicy：ask 模式全部保留；action 永不代答", async () => {
    const qs = [
      { question: "配色选哪个？", options: [{ label: "深色" }, { label: "浅色" }] },
      { question: "请点击确认", action: true },
      { question: "" },
    ];
    const [lines, askQs, logged] = await splitAskPolicy(qs, "ask", "", "目标");
    expect(lines).toEqual([]);
    expect(logged).toEqual([]);
    expect(askQs.length).toBe(2);
    expect(askQs[1]["action"]).toBe(true);
  });
});

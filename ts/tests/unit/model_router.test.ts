/**
 * 辅助任务模型路由：轻量模型优先、失败回退主模型、去重与开关。
 */
import { expect, test } from "bun:test";
import { auxTargets, pickLightModel } from "../../apps/server/src/domain/llm/modelRouter.ts";

type Dict = Record<string, unknown>;

const MAIN = { apiKey: "mk", apiUrl: "https://main.example/v1/chat/completions", apiModel: "main-m" };

test("没有轻量模型时只返回主模型", () => {
  const targets = auxTargets({}, MAIN);
  expect(targets).toHaveLength(1);
  expect(targets[0]?.name).toBe("chat");
  expect(targets[0]?.model).toBe("main-m");
});

test("远程轻量模型优先，主模型作为回退", () => {
  const cfg: Dict = {
    hybrid_mode: "off",
    light_model: "light-m",
    light_url: "https://light.example/v1",
    light_api_key: "lk",
  };
  const targets = auxTargets(cfg, MAIN);
  expect(targets.map((t) => t.name)).toEqual(["light", "chat"]);
  expect(targets[0]?.model).toBe("light-m");
  expect(targets[0]?.url).toBe("https://light.example/v1/chat/completions");
  expect(targets[0]?.key).toBe("lk");
});

test("本地 light 在混合模式关闭时不参与", () => {
  const cfg: Dict = {
    hybrid_mode: "off",
    light_model: "light-m",
    light_url: "http://127.0.0.1:11434/v1",
  };
  expect(pickLightModel(cfg)).toBe("");
  expect(auxTargets(cfg, MAIN).map((t) => t.name)).toEqual(["chat"]);
});

test("quick_fallback_main=false 时只保留轻量模型", () => {
  const cfg: Dict = {
    hybrid_mode: "on",
    light_model: "light-m",
    light_url: "https://light.example/v1",
    quick_fallback_main: false,
  };
  expect(auxTargets(cfg, MAIN).map((t) => t.name)).toEqual(["light"]);
});

test("轻量与主模型相同会去重", () => {
  const cfg: Dict = {
    hybrid_mode: "on",
    light_model: "main-m",
    light_url: "https://main.example/v1/chat/completions",
  };
  const targets = auxTargets(cfg, MAIN);
  expect(targets).toHaveLength(1);
});

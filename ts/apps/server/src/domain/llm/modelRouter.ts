/**
 * 辅助任务模型路由：摘要 / 压缩 / 记忆挑选 / GAL 判定等「要快、要不打扰」的请求
 * 优先用轻量模型（成本低），失败后回退主模型；主聊天链路的 fallback 仍由
 * config.providerChain 负责。
 */
import {
  apiKind, hybridOn, isLocalUrl, resolveEndpoint,
} from "../config.ts";

type Dict = Record<string, unknown>;

export interface MainModel {
  apiKey: string;
  apiUrl: string;
  apiModel: string;
}

export interface ModelTarget {
  name: "chat" | "light";
  kind: "openai" | "anthropic";
  key: string;
  url: string;
  model: string;
}

/**
 * 轻量模型选择：混合关闭时指向本地服务的 light 不参与；
 * ide-complete 默认不切本地（350ms 防抖 + 3–5s 超时容易被拖慢）。
 */
export function pickLightModel(cfg: Dict, useLight = true, source = ""): string {
  const lm = useLight ? String(cfg["light_model"] ?? "").trim() : "";
  if (!lm) return "";
  if (!hybridOn(cfg) && isLocalUrl(cfg["light_url"])) return "";
  if (source === "ide-complete" && isLocalUrl(cfg["light_url"])
    && !cfg["hybrid_ide_complete"]) {
    return "";
  }
  return lm;
}

/**
 * 辅助任务的候选模型，按优先级返回：轻量模型（若可用）→ 主模型。
 * 同 url + model 的目标会去重；`quick_fallback_main=false` 时只保留轻量模型。
 */
export function auxTargets(
  cfg: Dict,
  main: MainModel,
  opts: { useLight?: boolean; source?: string } = {},
): ModelTarget[] {
  const out: ModelTarget[] = [];
  const lm = pickLightModel(cfg, opts.useLight !== false, opts.source ?? "");
  if (lm) {
    const rawUrl = String(cfg["light_url"] ?? "").trim() || main.apiUrl;
    const key = String(cfg["light_api_key"] ?? "").trim() || main.apiKey;
    const kind = apiKind("light", cfg);
    out.push({
      name: "light",
      kind,
      key,
      url: kind === "openai" ? resolveEndpoint(rawUrl) : rawUrl,
      model: lm,
    });
  }
  out.push({
    name: "chat",
    kind: apiKind("chat", cfg),
    key: main.apiKey,
    url: main.apiUrl,
    model: main.apiModel,
  });
  const deduped = out.filter(
    (t, i) => out.findIndex((x) => x.url === t.url && x.model === t.model) === i,
  );
  return cfg["quick_fallback_main"] === false ? deduped.slice(0, 1) : deduped;
}

/** 模型能力注册表：对齐 app/model_caps.py 的 caps_for（只做判断，不发请求）。 */
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

const DEFAULT = (legacy.model_caps as { default: Dict }).default;
const BUILTIN = (legacy.model_caps as { builtin: Record<string, Dict> }).builtin;

function merge(base: Dict, extra: Dict | undefined): Dict {
  const out: Dict = { ...base };
  for (const [k, v] of Object.entries(extra ?? {})) {
    out[k] = typeof out[k] === "boolean" ? Boolean(v) : v;
  }
  return out;
}

export function capsFor(model: unknown, cfg: Dict = loadConfig()): Dict {
  const name = String(model ?? "").trim().toLowerCase();
  const table: Dict = { ...BUILTIN, ...((cfg["model_caps"] as Dict) ?? {}) };
  let bestKey = "";
  let best: Dict = {};
  for (const [k, v] of Object.entries(table)) {
    const kk = String(k ?? "").trim().toLowerCase();
    if (kk && name.includes(kk) && kk.length > bestKey.length && v && typeof v === "object") {
      bestKey = kk;
      best = v as Dict;
    }
  }
  const cap = merge(DEFAULT, best);
  const mo = Number.parseInt(String(cap["max_output"] ?? 0), 10);
  cap["max_output"] = Number.isFinite(mo) && mo > 0 ? mo : DEFAULT["max_output"];
  return cap;
}

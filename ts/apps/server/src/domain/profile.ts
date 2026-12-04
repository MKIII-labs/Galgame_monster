/** 用户画像：对齐 app/profile.py 的 DEFAULT_PROFILE / load_profile / clean_rules。 */
import { randomUUID } from "node:crypto";
import { PROFILE_FILE, readJson, writeJson } from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json" with { type: "json" };

type Dict = Record<string, unknown>;
const DEFAULT_PROFILE = legacy.default_profile as Dict;
const MAX_RULES = 50;
const MAX_RULE_CHARS = 4000;

/** 设置页可以整体回写的用户画像字段（rules 另外做 cleanRules）。 */
export const PROFILE_COPY_KEYS = [
  "manual", "auto", "auto_learn_enabled", "learning_prompt_custom",
] as const;

export function loadProfile(): Dict {
  const data = readJson<unknown>(PROFILE_FILE, null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ...DEFAULT_PROFILE };
  const out = data as Dict;
  for (const [key, val] of Object.entries(DEFAULT_PROFILE)) {
    if (!(key in out)) out[key] = val;
  }
  return out;
}

/** 把前端 / 旧数据里的规则列表整理成 [{id,text,enabled}]。 */
export function cleanRules(raw: unknown): Array<{ id: string; text: string; enabled: boolean }> {
  const out: Array<{ id: string; text: string; enabled: boolean }> = [];
  if (!Array.isArray(raw)) return out;
  for (const it of raw.slice(0, MAX_RULES)) {
    let text: unknown;
    let enabled: unknown;
    let rid = "";
    if (typeof it === "string") {
      text = it;
      enabled = true;
    } else if (it && typeof it === "object" && !Array.isArray(it)) {
      const row = it as Dict;
      text = row["text"];
      enabled = row["enabled"] === undefined ? true : row["enabled"];
      rid = String(row["id"] ?? "").trim().slice(0, 40);
      if (["false", "0", "no", "off"].includes(String(enabled).trim().toLowerCase())) enabled = false;
      enabled = Boolean(enabled);
    } else {
      continue;
    }
    const body = String(text ?? "").trim();
    if (!body) continue;
    out.push({
      id: rid || "r_" + randomUUID().replace(/-/g, "").slice(0, 10),
      text: body.slice(0, MAX_RULE_CHARS),
      enabled: Boolean(enabled),
    });
  }
  return out;
}

export function saveProfile(profile: Dict): void {
  writeJson(PROFILE_FILE, profile);
}

/** 对齐 app/profile.py manual_block：有 rules 就只拼启用项，否则退回旧 manual 字段。 */
export function manualBlock(profile: Dict | null | undefined): string {
  const p = profile ?? {};
  const rules = p["rules"];
  if (Array.isArray(rules) && rules.length) {
    return rules
      .filter((r): r is Dict => !!r && typeof r === "object" && !Array.isArray(r) && (r as Dict)["enabled"] !== false)
      .map((r) => String(r["text"] ?? "").trim())
      .filter(Boolean)
      .join("\n\n");
  }
  return String(p["manual"] ?? "").trim();
}

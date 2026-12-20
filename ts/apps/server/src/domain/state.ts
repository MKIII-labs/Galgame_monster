/**
 * /api/state 的数据装配：对齐 app/api/misc.py 的 _api_state。
 *
 * 聊天流的内存态已随 /api/chat 迁移到 TS：streaming 用当前租约列表；
 * 审批 / 待办仍在 Python 侧，pending 暂为空。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
import { getApiConf, loadConfig } from "./config.ts";
import { capsFor } from "./modelCaps.ts";
import { currentContext } from "./context.ts";
import { loadKbIndex } from "./kb.ts";
import { loadProfile } from "./profile.ts";
import { loadSessions, slimSessions } from "./sessions.ts";
import { redact } from "./settings.ts";
import { winContextMenuStatus } from "./winContextMenu.ts";
import { activeSids } from "./chat/runtime.ts";
type Dict = Record<string, unknown>;
const OPEN_REQUEST_FILE = resolve(DATA_DIR, "open_request.json");
const OPEN_REQUEST_TTL = 180;
/** 对齐 app/open_request.py pending（只读；过期的直接当没有，不删文件）。 */
function pendingOpen(): string {
  let obj: unknown;
  try {
    obj = JSON.parse(readFileSync(OPEN_REQUEST_FILE, "utf8"));
  } catch {
    return "";
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
  const row = obj as Dict;
  if (!String(row["path"] ?? "").trim()) return "";
  const age = Date.now() / 1000 - Number(row["ts"] ?? 0);
  if (!Number.isFinite(age) || age > OPEN_REQUEST_TTL) return "";
  return String(row["path"] ?? "");
}
function chatSearchAvailable(cfg: Dict): boolean {
  try {
    const [key, url, model] = getApiConf("chat", cfg);
    if (!key || !url.toLowerCase().includes("deepseek")) return false;
    return Boolean(capsFor(model, cfg)["web_search"]);
  } catch {
    return false;
  }
}
function chatVisionAvailable(cfg: Dict): boolean {
  try {
    return Boolean(getApiConf("chat", cfg)[0]);
  } catch {
    return false;
  }
}
function effectiveSearchProvider(cfg: Dict): string {
  let provider = String(cfg["search_provider"] ?? "auto").trim() || "auto";
  if (provider === "auto") {
    if (Boolean(cfg["search_modsearch_enabled"] ?? true)) return "auto";
    provider = "bocha";
  }
  if (!Boolean(cfg["search_prefer_api"]) && chatSearchAvailable(cfg)) return "deepseek";
  return provider;
}
export function buildState(cfg: Dict = loadConfig()): Dict {
  // 只读装配：不克隆整个聚合（大会话几十 MB），slimSessions 自己产出客户端窗口。
  const data = loadSessions(false);
  return {
    // 密钥只回 "***"：主页面只需要「是否已配置」，不要把明文送进前端内存。
    config: redact(cfg), profile: loadProfile(), sessions: slimSessions(data), context: currentContext(data),
    kbs: loadKbIndex().kbs, builtin_presets: legacy.builtin_learning_presets,
    builtin_preset_label: legacy.builtin_preset_label, search_providers: legacy.search_providers,
    chat_search_available: chatSearchAvailable(cfg), chat_vision_available: chatVisionAvailable(cfg),
    search_effective: effectiveSearchProvider(cfg), relations: legacy.relations, streaming: activeSids(),
    pending: {} as Record<string, string>, pending_open: pendingOpen(), context_menu: winContextMenuStatus(),
  };
}

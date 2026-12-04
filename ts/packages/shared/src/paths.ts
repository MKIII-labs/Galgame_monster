/**
 * 路径常量：与 Python 版 app/store.py 保持一致。
 *
 * ROOT 默认按本文件位置推导（ts/packages/shared/src → 上溯四级 = 仓库根），
 * 可用环境变量 GM_ROOT 覆盖（测试 / 打包后使用）。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_ROOT = resolve(import.meta.dir, "../../../..");

export const ROOT: string = resolve(process.env.GM_ROOT || DEFAULT_ROOT);
export const WEB_DIR = resolve(ROOT, "web");
export const DATA_DIR: string = resolve(process.env.GM_DATA_DIR || resolve(ROOT, "data"));
export const RESOURCES_DIR = resolve(ROOT, "resources");

export const CONFIG_FILE = resolve(DATA_DIR, "config.json");
export const PROFILE_FILE = resolve(DATA_DIR, "user_profile.json");
export const SESSION_FILE = resolve(DATA_DIR, "sessions.json");
export const CURRENT_FILE = resolve(DATA_DIR, "current_session.json");
export const STORE_DIR = resolve(DATA_DIR, "session_store");
export const SESSIONS_ROOT = resolve(DATA_DIR, "sessions");
export const INDEX_FILE = resolve(SESSIONS_ROOT, "index.json");
export const NOTES_DIR = resolve(DATA_DIR, "notes");
export const NOTE_LINK_FILE = resolve(DATA_DIR, "note_links.json");
export const KB_DIR = resolve(DATA_DIR, "knowledge");
export const KB_INDEX = resolve(KB_DIR, "index.json");
export const USAGE_FILE = resolve(DATA_DIR, "token_usage.jsonl");

/** 版本唯一源：仓库根目录 version.json（读不到时用兜底值）。 */
function readAppVersion(): string {
  // GM_ROOT 可能指向测试 / 打包数据目录；再回退到代码所在仓库根。
  for (const file of [resolve(ROOT, "version.json"), resolve(DEFAULT_ROOT, "version.json")]) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
      const v = String(raw?.version ?? "").trim();
      if (/^\d+\.\d+\.\d+/.test(v)) return v;
    } catch {
      /* 继续尝试下一个位置 */
    }
  }
  return "3.7.2";
}

export const APP_VERSION = readAppVersion();

/**
 * 设置中心：对齐 app/settings_center.py 的校验 / 保存 / 历史快照 / 差异 / 回滚。
 *
 * 历史快照里的密钥脱敏；回滚时密钥沿用当前值（历史里是 ***）。
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  CONFIG_FILE, DATA_DIR, cloneContainers, readJson, writeJson,
} from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
import { DEFAULT_CONFIG, loadConfig, saveConfig, saveConfigAsync } from "./config.ts";

type Dict = Record<string, unknown>;

const S = legacy.settings as {
  version: number;
  history_limit: number;
  levels: string[];
  rules: Record<string, Dict>;
};
const HISTORY_DIR = resolve(DATA_DIR, "settings_history");
export const SETTINGS_VERSION = S.version;
export const HISTORY_LIMIT = S.history_limit;
const RULES = S.rules;
const SECRET_RE = /(^|_)(api_key|sessdata)$/i;

function isPlainObject(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function isSecret(key: unknown): boolean {
  return SECRET_RE.test(String(key ?? ""));
}

function redactValue(key: string, value: unknown): unknown {
  if (isSecret(key)) return "***";
  // 搜索引擎 key 是「按引擎名」的映射，键名不是 api_key，需要单独脱敏。
  if (key === "search_engine_keys" && isPlainObject(value)) {
    const out: Dict = {};
    for (const [k, v] of Object.entries(value)) out[k] = v ? "***" : "";
    return out;
  }
  if (isPlainObject(value)) {
    const out: Dict = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(k, v);
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue("", v));
  return cloneContainers(value);
}

export function redact(cfg: Dict | null | undefined): Dict {
  const out: Dict = {};
  for (const [k, v] of Object.entries(cfg ?? {})) out[k] = redactValue(k, v);
  return out;
}

// ---------------- 校验 ----------------

function asNumber(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function checkRule(value: unknown, rule: Dict): string {
  const kind = rule["type"];
  if (kind === "choice") {
    const choices = (rule["choices"] as string[]) ?? [];
    return choices.includes(String(value)) ? "" : `只能是：${choices.join(" / ")}`;
  }
  if (kind === "int" || kind === "num") {
    const num = asNumber(value);
    if (num === null) return "必须是数字";
    if (kind === "int" && Math.abs(num - Math.round(num)) > 1e-9) return "必须是整数";
    if ("min" in rule && num < Number(rule["min"])) return `不能小于 ${String(rule["min"])}`;
    if ("max" in rule && num > Number(rule["max"])) return `不能大于 ${String(rule["max"])}`;
  }
  return "";
}

function checkLikeDefault(value: unknown, def: unknown): string {
  if (def === null || def === undefined) return "";
  if (typeof def === "boolean") {
    if (typeof value === "boolean") return "";
    if (value === 0 || value === 1 || value === "0" || value === "1") return "";
    if (typeof value === "string"
        && ["true", "false", "yes", "no", "on", "off"].includes(value.trim().toLowerCase())) {
      return "";
    }
    return "必须是布尔值";
  }
  if (typeof def === "number") {
    const num = asNumber(value);
    if (num === null) return "必须是数字";
    if (Number.isInteger(def) && Math.abs(num - Math.round(num)) > 1e-9) return "必须是整数";
    return "";
  }
  if (isPlainObject(def)) return isPlainObject(value) ? "" : "必须是对象";
  if (Array.isArray(def)) {
    return Array.isArray(value) || typeof value === "string" ? "" : "必须是数组";
  }
  if (typeof def === "string") {
    return (typeof value === "string" || typeof value === "number") && typeof value !== "boolean"
      ? ""
      : "必须是字符串";
  }
  return "";
}

/** 校验一份增量配置；未知键不报错。 */
export function validatePatch(patch: unknown): Array<{ key: string; message: string }> {
  if (!isPlainObject(patch)) return [{ key: "", message: "配置必须是一个对象" }];
  const errors: Array<{ key: string; message: string }> = [];
  for (const [key, value] of Object.entries(patch)) {
    const rule = RULES[key];
    const msg = rule
      ? checkRule(value, rule)
      : (key in DEFAULT_CONFIG ? checkLikeDefault(value, DEFAULT_CONFIG[key]) : "");
    if (msg) errors.push({ key, message: msg });
  }
  return errors;
}

// ---------------- 历史快照 ----------------

function historyFiles(): string[] {
  try {
    return readdirSync(HISTORY_DIR)
      .filter((n) => n.endsWith(".json"))
      .sort()
      .map((n) => resolve(HISTORY_DIR, n));
  } catch {
    return [];
  }
}

function writeHistory(cfg: Dict, changed: string[]): string {
  try {
    mkdirSync(HISTORY_DIR, { recursive: true });
  } catch {
    /* 下面写文件会再报错 */
  }
  const hid = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const payload = {
    id: hid,
    ts: Date.now() / 1000,
    changed: [...changed].map(String).sort(),
    config: redact(cfg),
  };
  if (!writeJson(resolve(HISTORY_DIR, hid + ".json"), payload, null, false)) {
    console.log("[设置] 历史快照写入失败");
    return "";
  }
  const files = historyFiles();
  for (const path of files.slice(0, Math.max(0, files.length - HISTORY_LIMIT))) {
    try {
      rmSync(path);
    } catch {
      /* ignore */
    }
  }
  return hid;
}

// ---------------- 保存 ----------------

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => k in b && jsonEqual(a[k], b[k]));
  }
  return false;
}

export interface SaveResult {
  ok: boolean;
  errors: Array<{ key: string; message: string }>;
  history_id: string;
  changed: string[];
  source?: string;
}

/** 前端拿到的脱敏值 "***" 表示「保持不变」：不要把它写回 config。 */
function mergeRedactedSecrets(patch: Dict, current: Dict): void {
  for (const key of Object.keys(patch)) {
    if (isSecret(key) && patch[key] === "***") {
      delete patch[key];
      continue;
    }
    if (!key.endsWith("_presets")) continue;
    const incoming = patch[key];
    if (!isPlainObject(incoming)) continue;
    const cur = isPlainObject(current[key]) ? current[key] as Dict : {};
    const merged: Dict = { ...cur };
    for (const [name, preset] of Object.entries(incoming)) {
      if (!isPlainObject(preset)) { merged[name] = preset; continue; }
      const old = isPlainObject(cur[name]) ? cur[name] as Dict : {};
      const next: Dict = { ...old, ...preset };
      if (next["api_key"] === "***") next["api_key"] = old["api_key"] ?? "";
      merged[name] = next;
    }
    patch[key] = merged;
  }
  if (isPlainObject(patch["search_engine_keys"])) {
    const cur = isPlainObject(current["search_engine_keys"])
      ? current["search_engine_keys"] as Dict : {};
    const merged: Dict = { ...cur };
    for (const [name, value] of Object.entries(patch["search_engine_keys"] as Dict)) {
      if (value !== "***") merged[name] = value;
    }
    patch["search_engine_keys"] = merged;
  }
}

/** 串行化配置的「读→合并→写」：并发保存不会互相覆盖，也不会阻塞事件循环。 */
let configWriteQueue: Promise<unknown> = Promise.resolve();

function enqueueConfigWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = configWriteQueue.then(fn, fn);
  configWriteQueue = run.then(() => undefined, () => undefined);
  return run;
}

export function savePatch(patch: unknown, source = "api"): Promise<SaveResult> {
  return enqueueConfigWrite(() => savePatchNow(patch, source));
}

async function savePatchNow(patch: unknown, source: string): Promise<SaveResult> {
  const body: Dict = isPlainObject(patch) ? patch : {};
  const current = loadConfig();
  mergeRedactedSecrets(body, current);
  const before = cloneContainers(current) as Dict;
  const merged: Dict = { ...current, ...body };
  const changed = Object.keys(body).filter((k) => {
    const b = before[k] ?? null;
    const m = merged[k] ?? null;
    return !jsonEqual(b, m);
  });
  const effective: Dict = {};
  for (const k of changed) effective[k] = merged[k];
  const errors = validatePatch(effective);
  if (errors.length) {
    return { ok: false, errors, history_id: "", changed: [] };
  }
  const hid = changed.length ? writeHistory(before, changed) : "";
  try {
    await saveConfigAsync(merged);
  } catch (err) {
    return {
      ok: false,
      errors: [{ key: "", message: `写入失败：${(err as Error).message}` }],
      history_id: "",
      changed: [],
    };
  }
  return { ok: true, errors: [], history_id: hid, changed, source };
}

// ---------------- 历史 / 差异 / 回滚 ----------------

function readVersion(versionId: unknown): Dict | null {
  const safe = String(versionId ?? "").replace(/[^0-9A-Za-z_-]/g, "");
  if (!safe) return null;
  const data = readJson<unknown>(resolve(HISTORY_DIR, safe + ".json"), null);
  return isPlainObject(data) ? data : null;
}

/** 读取某个历史快照（对齐 settings_center.load_version）；找不到返回 null。 */
export function loadVersion(versionId: unknown): Dict | null {
  return readVersion(versionId);
}

/** 最近的保存前快照（新 → 旧），只含元信息，不含配置正文。 */
export function historyList(limit: unknown = HISTORY_LIMIT): Dict[] {
  const out: Dict[] = [];
  const raw = Number.parseInt(String(limit ?? HISTORY_LIMIT), 10);
  const lim = Math.max(1, Number.isFinite(raw) ? raw : HISTORY_LIMIT);
  for (const path of [...historyFiles()].reverse()) {
    const data = readJson<unknown>(path, null);
    if (!isPlainObject(data)) continue;
    out.push({
      id: data["id"] || basename(path).replace(/\.json$/, ""),
      ts: data["ts"] || 0,
      changed: data["changed"] || [],
    });
    if (out.length >= lim) break;
  }
  return out;
}

/** 某个历史快照与当前配置的差异（值已脱敏）。 */
export function diffVersion(versionId: unknown): Dict | null {
  const ver = readVersion(versionId);
  if (!ver) return null;
  const snap = isPlainObject(ver["config"]) ? ver["config"] : {};
  const cur = redact(loadConfig());
  const rows: Dict[] = [];
  for (const key of (ver["changed"] as unknown[]) ?? []) {
    const k = String(key);
    rows.push({ key: k, before: snap[k] ?? null, after: cur[k] ?? null });
  }
  return { id: ver["id"], ts: ver["ts"], changed: rows };
}

/** 回滚时递归恢复密钥：历史里是 ***，必须用当前值覆盖（没有就清空）。 */
function mergeSecretTree(target: unknown, current: unknown): void {
  if (isPlainObject(target) && isPlainObject(current)) {
    for (const key of Object.keys(target)) {
      if (isSecret(key)) {
        target[key] = current[key] ?? "";
      } else if (isPlainObject(target[key]) || Array.isArray(target[key])) {
        mergeSecretTree(target[key], current[key]);
      }
    }
    for (const [key, value] of Object.entries(current)) {
      if (isSecret(key) && !(key in target)) target[key] = value;
    }
  } else if (Array.isArray(target) && Array.isArray(current)) {
    target.forEach((item, i) => {
      if (i < current.length) mergeSecretTree(item, current[i]);
    });
  }
}

/** 恢复到一个历史快照；密钥沿用当前值。 */
export function rollback(versionId: unknown): Promise<{
  ok: boolean;
  config?: Dict;
  changed?: string[];
  errors: Array<{ key: string; message: string }>;
}> {
  return enqueueConfigWrite(async () => {
    const ver = readVersion(versionId);
    if (!ver) {
      return { ok: false, errors: [{ key: "", message: "找不到这个历史版本" }] };
    }
    const current = loadConfig();
    const target = (isPlainObject(ver["config"])
      ? cloneContainers(ver["config"]) : {}) as Dict;
    mergeSecretTree(target, current);
    const keys = new Set<string>([...Object.keys(current), ...Object.keys(target)]);
    const changed = [...keys].filter((k) => !jsonEqual(current[k], target[k]));
    const effective: Dict = {};
    for (const k of changed) {
      if (k in target) effective[k] = target[k];
    }
    const errors = validatePatch(effective);
    if (errors.length) return { ok: false, errors };
    writeHistory(current, changed); // 回滚本身也可撤销
    try {
      await saveConfigAsync(target);
    } catch (err) {
      return {
        ok: false,
        errors: [{ key: "", message: `写入失败：${(err as Error).message}` }],
      };
    }
    return { ok: true, config: loadConfig(), changed, errors: [] };
  });
}

// ---------------- 旧配置迁移 ----------------

export interface MigrateDeps {
  /** 默认 CONFIG_FILE；测试可注入临时文件 */
  configFile?: string;
  load?: () => Dict;
  save?: (cfg: Dict) => void;
  now?: Date;
}

export interface MigrateResult {
  migrated: boolean;
  created?: boolean;
  from?: number;
  to?: number;
  backup: string;
}

/** 备份文件名里的本地时间戳（对齐 time.strftime("%Y%m%d-%H%M%S")）。 */
function backupStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * 启动时迁移一次：备份 config.json → 补默认 / 旧键改名 → 写 config_version。
 * 未知键原样保留；已经是当前版本时不做任何写入（幂等）。
 */
export function ensureMigrated(deps: MigrateDeps = {}): MigrateResult {
  const configFile = deps.configFile ?? CONFIG_FILE;
  const load = deps.load ?? loadConfig;
  const save = deps.save ?? saveConfig;
  const raw = readJson<unknown>(configFile, null);
  if (!isPlainObject(raw)) {
    const data = load();
    data["config_version"] = SETTINGS_VERSION;
    save(data);
    return { migrated: false, created: true, backup: "" };
  }
  const rawVer = Number.parseInt(String(raw["config_version"] ?? 1), 10);
  const ver = Number.isFinite(rawVer) ? rawVer : 1;
  if (ver >= SETTINGS_VERSION) return { migrated: false, created: false, backup: "" };
  let backup = `${configFile}.backup-${backupStamp(deps.now ?? new Date())}`;
  try {
    copyFileSync(configFile, backup);
  } catch (e) {
    console.log(`[设置] 迁移备份失败（继续写入）：${(e as Error).message}`);
    backup = "";
  }
  const data = load(); // 补默认值 + 旧键改名
  data["config_version"] = SETTINGS_VERSION;
  save(data);
  return { migrated: true, from: ver, to: SETTINGS_VERSION, backup };
}

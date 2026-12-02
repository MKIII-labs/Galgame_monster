/**
 * 表达复盘：把「用户在纠正上一轮」的现场记下来，供输入预检复用。
 * 对齐 app/expression.py：只存原话 + 纠正语，不做模型总结。
 */
import { renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, readJson } from "@gm/shared";

type Dict = Record<string, unknown>;

/** Python 版落在项目 data/ 下；TS 统一跟随 GM_DATA_DIR，便于测试隔离。 */
export const EXPRESSION_FILE = resolve(DATA_DIR, "expression_tips.json");
export const MAX_TIPS = 20;

const CORRECT_RE = /不是(?:这个|这|我(?:说|要|指)的)|我没说|理解错|误解|搞错|改错|弄错|我是说|我的意思|不是让你|不要(?:动|改|碰)|别(?:动|改|碰)|重(?:来|新做)/;
const MIN_FIX = 4;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function load(): Dict {
  const data = readJson<unknown>(EXPRESSION_FILE, {});
  return isDict(data) ? data : {};
}

function save(data: Dict): void {
  const tmp = EXPRESSION_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 1), "utf8");
  renameSync(tmp, EXPRESSION_FILE);
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function prevUserMsg(s: unknown): string {
  const row = isDict(s) ? s : {};
  const msgs = (Array.isArray(row["messages"]) ? row["messages"] : []) as unknown[];
  for (const m of [...msgs].reverse()) {
    if (!isDict(m) || m["role"] !== "user") continue;
    const text = String(m["content"] ?? "").trim();
    if (text) return text;
  }
  return "";
}

/** 这次的消息像在纠正上一轮 → 记一条（上次原话, 这次的纠正）。 */
export function noteCorrection(text: unknown, s: unknown): boolean {
  const fix = String(text ?? "").trim();
  if (fix.length < MIN_FIX || !CORRECT_RE.test(fix)) return false;
  const prev = prevUserMsg(s);
  if (prev.length < 6) return false;
  const data = load();
  const tips = (Array.isArray(data["tips"]) ? data["tips"] : []) as Dict[];
  let hit = false;
  for (const t of tips) {
    if (!isDict(t)) continue;
    if (t["prev"] === prev && t["fix"] === fix) {
      t["count"] = (Number(t["count"]) || 1) + 1;
      t["at"] = stamp();
      hit = true;
      break;
    }
  }
  if (!hit) {
    tips.push({
      at: stamp(), prev: prev.slice(0, 800), fix: fix.slice(0, 400), count: 1,
    });
  }
  data["tips"] = tips.slice(-MAX_TIPS);
  try {
    save(data);
  } catch {
    return false;
  }
  return true;
}

/** 最近 n 条复盘（旧的在前），给预检当上下文。 */
export function recent(n = 3): Dict[] {
  const data = load();
  const tips = (Array.isArray(data["tips"]) ? data["tips"] : []) as Dict[];
  const lim = Math.max(1, Math.trunc(Number(n) || 3));
  return tips.slice(-lim)
    .filter((t) => isDict(t) && t["prev"] && t["fix"]);
}

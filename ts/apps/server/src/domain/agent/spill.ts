/**
 * 工具结果落盘（spill）：对齐 app/spill.py。
 *
 * 超长结果存到 data/spills/<locator>.txt，只回灌头尾 + 关键行 + 跨轮有效的 locator。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";

export const DEFAULT_MAX = 50000;
export const DEFAULT_KEEP = 400;
export const DEFAULT_MB = 256;

const LOC_RE = /^sp_[0-9a-f]{10}$/;

function spillDir(dataDir?: string): string {
  const d = join(dataDir || DATA_DIR, "spills");
  mkdirSync(d, { recursive: true });
  return d;
}

function paths(locator: string, dataDir?: string): [string, string] {
  const d = spillDir(dataDir);
  return [join(d, locator + ".txt"), join(d, locator + ".json")];
}

export function valid(locator: unknown): boolean {
  return LOC_RE.test(String(locator ?? "").trim());
}

/** 把一份工具结果落盘，返回 locator；失败返回空串。 */
export function save(
  sessionId: string,
  tool: string,
  text: string,
  dataDir?: string,
  keep = DEFAULT_KEEP,
  maxMb = DEFAULT_MB,
): string {
  try {
    const body = String(text ?? "");
    const loc = "sp_" + randomBytes(5).toString("hex");
    const [p, m] = paths(loc, dataDir);
    writeFileSync(p, body, { encoding: "utf8" });
    writeFileSync(m, JSON.stringify({
      tool: String(tool ?? ""),
      chars: body.length,
      session: String(sessionId ?? ""),
      ts: Date.now() / 1000,
    }), { encoding: "utf8" });
    gc(dataDir, keep, maxMb);
    return loc;
  } catch (e) {
    console.log(`[spill] 落盘失败（退回头尾截断）：${(e as Error).message ?? e}`);
    return "";
  }
}

/** 按 locator 取回全文；不存在 / 非法返回 null。 */
export function load(locator: unknown, dataDir?: string): string | null {
  const loc = String(locator ?? "").trim();
  if (!valid(loc)) return null;
  try {
    return readFileSync(paths(loc, dataDir)[0], "utf8");
  } catch {
    return null;
  }
}

export function meta(locator: unknown, dataDir?: string): Record<string, unknown> | null {
  const loc = String(locator ?? "").trim();
  if (!valid(loc)) return null;
  try {
    return JSON.parse(readFileSync(paths(loc, dataDir)[1], "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 挑出报错 / 失败 / 警告行（给落盘预览用）。 */
export function keyLines(text: string, limit = 20, maxChars = 200): string[] {
  const cap = Math.max(1, Math.min(Math.trunc(limit || 20), 60));
  // Python 的 \b 是 Unicode 边界；JS 的 \b 只认 ASCII，所以中文关键词单独列出
  const KEY_RE = /\b(error|exception|traceback|failed|failure|fatal|panic|assertionerror|errno|warning|cannot|denied|not found)\b|超时|失败|错误/i;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of String(text ?? "").split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    if (!KEY_RE.test(line)) continue;
    seen.add(line);
    out.push(line.slice(0, maxChars));
    if (out.length >= cap) break;
  }
  return out;
}

export interface SpillHit {
  line: number;
  offset: number;
  text: string;
  before: string[];
  after: string[];
}

/** 在超长结果里按行搜索；返回 [命中总数, 命中块]。 */
export function findOffsets(
  text: string,
  query: string,
  regex = false,
  ignoreCase = false,
  context = 2,
  maxHits = 20,
): [number, SpillHit[]] {
  const body = String(text ?? "");
  let q = String(query ?? "");
  if (!body || !q) return [0, []];
  if (q.length > 200) q = q.slice(0, 200);
  const ctx = Math.max(0, Math.min(Math.trunc(context || 0), 5));
  const cap = Math.max(1, Math.min(Math.trunc(maxHits || 0) || 20, 50));
  let pat: RegExp | null = null;
  if (regex) {
    try {
      pat = new RegExp(q, ignoreCase ? "i" : "");
    } catch (e) {
      throw new Error("正则非法：" + ((e as Error).message ?? e));
    }
  }
  const needle = ignoreCase ? q.toLowerCase() : q;
  const lines = body.split(/(?<=\r\n)|(?<=\n)|(?<=\r)/);
  const starts: number[] = [];
  let off = 0;
  for (const ln of lines) {
    starts.push(off);
    off += ln.length;
  }
  const hits: SpillHit[] = [];
  let total = 0;
  lines.forEach((raw, i) => {
    const line = raw.replace(/[\r\n]+$/, "");
    let pos = -1;
    if (pat) {
      const m = pat.exec(line);
      pos = m ? m.index : -1;
    } else {
      const hay = ignoreCase ? line.toLowerCase() : line;
      pos = hay.indexOf(needle);
    }
    if (pos < 0) return;
    total += 1;
    if (hits.length >= cap) return;
    hits.push({
      line: i + 1,
      offset: starts[i] + pos,
      text: line.trim().slice(0, 300),
      before: lines.slice(Math.max(0, i - ctx), i)
        .map((x) => x.replace(/[\r\n]+$/, "").trim().slice(0, 200)),
      after: lines.slice(i + 1, i + 1 + ctx)
        .map((x) => x.replace(/[\r\n]+$/, "").trim().slice(0, 200)),
    });
  });
  return [total, hits];
}

/** 按最旧优先清理：文件数超过 keep 或总量超过 maxMb。 */
export function gc(dataDir?: string, keep = DEFAULT_KEEP, maxMb = DEFAULT_MB): void {
  if (keep <= 0 && maxMb <= 0) return;
  const d = spillDir(dataDir);
  let names: string[] = [];
  try {
    names = readdirSync(d).filter((n) => n.endsWith(".txt"));
  } catch {
    return;
  }
  const entries: Array<[number, number, string]> = [];
  let total = 0;
  for (const n of names) {
    const p = join(d, n);
    try {
      const st = statSync(p);
      entries.push([st.mtimeMs, st.size, p]);
      total += st.size;
    } catch {
      /* ignore */
    }
  }
  entries.sort((a, b) => a[0] - b[0]);
  while (entries.length
    && ((keep > 0 && entries.length > keep)
      || (maxMb > 0 && total > maxMb * 1024 * 1024))) {
    const [, size, p] = entries.shift()!;
    for (const x of [p, p.slice(0, -4) + ".json"]) {
      if (existsSync(x)) {
        try {
          rmSync(x, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
    total -= size;
  }
}

/**
 * Computer Use · 动作轨迹（对齐 app/computer/trace.py）。
 *
 * 每次动作都留一条：谁（工具）、对什么（编号 + 文本）、前后 URL。
 * 出问题时能回答「它当时看到什么、点了哪里」。
 */
type Dict = Record<string, unknown>;

const MAX_ENTRIES = 200;

interface TraceEntry {
  ts: number;
  tool: string;
  args: Dict;
  result: string;
  url_before: string;
  url_after: string;
}

const entries: TraceEntry[] = [];

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localClock(ts: number): string {
  const d = new Date(ts * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 记一条轨迹。 */
export function add(
  tool: unknown, args: unknown, result: unknown,
  urlBefore = "", urlAfter = "",
): void {
  entries.push({
    ts: Math.round(Date.now() / 1000 * 1000) / 1000,
    tool: String(tool ?? ""),
    args: isDict(args) ? args : {},
    result: String(result ?? "").slice(0, 300),
    url_before: String(urlBefore ?? ""),
    url_after: String(urlAfter ?? ""),
  });
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
}

/** 动作参数摘要：只保留模型真正关心的字段。 */
function argsBrief(args: Dict): string {
  const bits: string[] = [];
  for (const key of ["action", "ref", "value", "url"]) {
    const value = args[key];
    if (value === null || value === undefined || value === "") continue;
    bits.push(`${key}=${String(value).slice(0, 40)}`);
  }
  return bits.join(" ");
}

/** 最近 n 条动作的人话摘要。 */
export function recent(n = 12): string {
  const count = Math.max(1, Math.trunc(Number(n) || 12));
  const items = entries.slice(-count);
  if (!items.length) return "（还没有动作记录）";
  return items.map((it) => (
    `${localClock(it.ts)} · ${it.tool} ${argsBrief(it.args)} → `
    + `${(it.url_after || it.url_before || "").slice(0, 80)}`
  )).join("\n");
}

/** 测试用：清空轨迹。 */
export function reset(): void {
  entries.length = 0;
}

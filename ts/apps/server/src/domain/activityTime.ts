/**
 * 使用时长的纯计算：分类、时间范围、本地日期、导出格式。
 *
 * 这里不碰数据库、不读环境变量，方便单元测试单独引用；
 * 持久化与聚合逻辑在 activity.ts。
 */

export const ACTIVITY_CATEGORIES = [
  "chat", "code", "learn", "work", "hall", "system", "other",
] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export const ACTIVITY_CATEGORY_LABELS: Record<ActivityCategory, string> = {
  chat: "对话与问答",
  code: "写代码",
  learn: "阅读与知识",
  work: "日程与任务",
  hall: "功能大厅",
  system: "设置与维护",
  other: "其他",
};

export const ACTIVITY_RANGES = ["day", "week", "month", "all"] as const;
export type ActivityRange = (typeof ACTIVITY_RANGES)[number];

export const WEEK_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function hourOf(ms: number): number {
  return new Date(ms).getHours();
}

function startOfDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function startOfWeekMs(ms: number): number {
  const start = startOfDayMs(ms);
  const d = new Date(start);
  // 周一为一周起点（(getDay()+6)%7：周日 0 → 6，周一 1 → 0）。
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function startOfMonthMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

export function normalizeCategory(value: unknown): ActivityCategory {
  const key = String(value ?? "").trim().toLowerCase();
  return (ACTIVITY_CATEGORIES as readonly string[]).includes(key)
    ? (key as ActivityCategory) : "other";
}

export function normalizeRange(value: unknown): ActivityRange {
  const key = String(value ?? "").trim().toLowerCase();
  return (ACTIVITY_RANGES as readonly string[]).includes(key)
    ? (key as ActivityRange) : "day";
}

export interface ActivityBounds {
  range: ActivityRange;
  /** 含起始日；all 时为空字符串（表示不设下限） */
  from: string;
  /** 不含结束日；all 时为空字符串 */
  to: string;
  startMs: number;
  endMs: number;
}

export function activityBounds(rangeInput: unknown, nowMs = Date.now()): ActivityBounds {
  const range = normalizeRange(rangeInput);
  let startMs: number;
  let endMs: number;
  if (range === "week") {
    startMs = startOfWeekMs(nowMs);
    const d = new Date(startMs);
    endMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7).getTime();
  } else if (range === "month") {
    startMs = startOfMonthMs(nowMs);
    const d = new Date(startMs);
    endMs = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  } else if (range === "all") {
    startMs = 0;
    endMs = nowMs + 1;
  } else {
    startMs = startOfDayMs(nowMs);
    const d = new Date(startMs);
    endMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  }
  return {
    range,
    from: range === "all" ? "" : dayKey(startMs),
    to: range === "all" ? "" : dayKey(endMs),
    startMs,
    endMs,
  };
}

export interface ActivityPoint {
  key: string;
  label: string;
  short: string;
  seconds: number;
}

export interface ActivityCategoryRow {
  key: ActivityCategory;
  label: string;
  seconds: number;
  pct: number;
}

export interface ActivityRow {
  key: string;
  label: string;
  seconds: number;
  top_key: ActivityCategory;
  top_label: string;
}

export interface ActivityStats {
  range: ActivityRange;
  generated_at: number;
  totals: { today: number; week: number; month: number; all: number };
  series: { granularity: "hour" | "day" | "month"; points: ActivityPoint[] };
  categories: ActivityCategoryRow[];
  rows: ActivityRow[];
}

export interface ActivityExportRow {
  date: string;
  hour: number;
  category: ActivityCategory;
  label: string;
  seconds: number;
}

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function activityCsv(rows: ActivityExportRow[]): string {
  const lines = ["日期,小时,分类,秒数,分钟"];
  for (const row of rows) {
    lines.push([
      csvCell(row.date),
      csvCell(pad2(row.hour)),
      csvCell(row.label),
      (Math.round(row.seconds * 10) / 10).toFixed(1),
      (Math.round((row.seconds / 60) * 10) / 10).toFixed(1),
    ].join(","));
  }
  // BOM：让 Excel 直接按 UTF-8 打开中文表头。
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

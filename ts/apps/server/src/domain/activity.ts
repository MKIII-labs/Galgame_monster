/**
 * 使用时长统计：只累计「应用在前台且用户仍活跃」的秒数。
 *
 * - 前端每 10 秒发一次心跳；切后台 / 失焦 / 2 分钟无操作时立即发暂停事件。
 * - 后端按「本地日期 + 小时 + 界面分类」聚合到 SQLite，重启不丢。
 * - 只记录时长与界面分类，不采集内容、按键、文件路径或窗口标题。
 *
 * 纯计算（日期范围、分类、CSV）在 activityTime.ts，本文件只负责存储与聚合。
 */
import { getDb, initDb } from "./db.ts";
import {
  ACTIVITY_CATEGORY_LABELS,
  WEEK_NAMES,
  activityBounds,
  dayKey,
  hourOf,
  normalizeCategory,
  pad2,
  type ActivityBounds,
  type ActivityCategory,
  type ActivityCategoryRow,
  type ActivityExportRow,
  type ActivityPoint,
  type ActivityRange,
  type ActivityRow,
  type ActivityStats,
} from "./activityTime.ts";

export * from "./activityTime.ts";

type Dict = Record<string, unknown>;

const ACTIVITY_STATES = new Set(["active", "idle", "hidden", "blur"]);
/** 正常心跳 10 秒；超过这个上限说明中间休眠 / 长卡顿，不把空档算进使用时长。 */
const MAX_INTERVAL_SEC = 60;
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 500;

interface SessionState {
  lastTs: number;
  state: string;
  category: ActivityCategory;
  seq: number;
  touched: number;
}

const sessions = new Map<string, SessionState>();
let pingCount = 0;

function db() {
  initDb();
  return getDb();
}

function addSeconds(
  day: string, hour: number, category: ActivityCategory, seconds: number,
): void {
  db().query(
    "INSERT INTO activity_buckets(day,hour,category,seconds,updated_at) VALUES(?,?,?,?,?) "
    + "ON CONFLICT(day,hour,category) DO UPDATE SET "
    + "seconds=seconds+excluded.seconds, updated_at=excluded.updated_at",
  ).run(day, hour, category, seconds, Date.now() / 1000);
}

/** 把一段活跃时间按整点切开，跨小时 / 跨天时不会全部记到某一侧。 */
function addInterval(startMs: number, endMs: number, category: ActivityCategory): void {
  let cursor = startMs;
  let guard = 0;
  while (cursor < endMs && guard < 4) {
    const d = new Date(cursor);
    const nextHour = new Date(
      d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0,
    ).getTime();
    const segEnd = Math.min(endMs, nextHour);
    const seconds = (segEnd - cursor) / 1000;
    if (seconds > 0) addSeconds(dayKey(cursor), hourOf(cursor), category, seconds);
    if (segEnd <= cursor) break;
    cursor = segEnd;
    guard += 1;
  }
}

function cleanupSessions(): void {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [key, value] of sessions) {
    if (value.touched < cutoff) sessions.delete(key);
  }
  if (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.entries()]
      .sort((a, b) => a[1].touched - b[1].touched)
      .slice(0, sessions.size - MAX_SESSIONS);
    for (const [key] of oldest) sessions.delete(key);
  }
}

export interface ActivityPing {
  session: string;
  state: string;
  category?: unknown;
  ts?: number;
  stop_at?: number;
  seq?: number;
}

/**
 * 处理一次心跳 / 状态变化。
 * 只有「上一次是 active、且两次间隔不超过 60 秒」的区间才计时；
 * 状态不是 active 时，用 stop_at 把计时截止到真正停止的时刻。
 */
export function recordActivity(input: ActivityPing): { counted: number } {
  const session = String(input.session ?? "").slice(0, 96).trim();
  const state = String(input.state ?? "").trim().toLowerCase();
  if (!session || !ACTIVITY_STATES.has(state)) return { counted: 0 };

  initDb();
  pingCount += 1;
  if (pingCount % 64 === 0) cleanupSessions();

  const category = normalizeCategory(input.category);
  const realNow = Date.now();
  const rawTs = Number(input.ts);
  // 客户端与服务在同一台机器；允许 10 分钟内的回拨，避免测试和时钟微调被误判。
  const ts = Number.isFinite(rawTs) && Math.abs(rawTs - realNow) <= 10 * 60 * 1000
    ? rawTs : realNow;
  const seq = Number(input.seq) || 0;
  const prev = sessions.get(session);

  // 重复或乱序的上报直接忽略，避免同一段被算两次。
  if (prev && seq > 0 && prev.seq >= seq) return { counted: 0 };

  let counted = 0;
  if (prev && prev.state === "active" && ts > prev.lastTs) {
    let end = ts;
    if (state !== "active") {
      const stop = Number(input.stop_at);
      if (Number.isFinite(stop) && stop > prev.lastTs && stop < end) end = stop;
    }
    const raw = (end - prev.lastTs) / 1000;
    if (raw > 0 && raw <= MAX_INTERVAL_SEC) {
      counted = raw;
      addInterval(prev.lastTs, end, prev.category);
    }
  }

  sessions.set(session, {
    lastTs: ts,
    state,
    category,
    seq: Math.max(seq, prev?.seq ?? 0),
    touched: realNow,
  });
  return { counted };
}

function sumSeconds(from: string, to: string): number {
  const row = from
    ? db().query(
      "SELECT COALESCE(SUM(seconds),0) AS s FROM activity_buckets WHERE day>=? AND day<?",
    ).get(from, to)
    : db().query("SELECT COALESCE(SUM(seconds),0) AS s FROM activity_buckets").get();
  return Math.max(0, Number((row as Dict | null)?.["s"] ?? 0) || 0);
}

function totalsFor(nowMs: number): ActivityStats["totals"] {
  const today = activityBounds("day", nowMs);
  const week = activityBounds("week", nowMs);
  const month = activityBounds("month", nowMs);
  return {
    today: sumSeconds(today.from, today.to),
    week: sumSeconds(week.from, week.to),
    month: sumSeconds(month.from, month.to),
    all: sumSeconds("", ""),
  };
}

function seriesFor(range: ActivityRange, nowMs: number): ActivityStats["series"] {
  if (range === "day") {
    const b = activityBounds("day", nowMs);
    const rows = db().query(
      "SELECT hour, SUM(seconds) AS s FROM activity_buckets "
      + "WHERE day>=? AND day<? GROUP BY hour",
    ).all(b.from, b.to) as Array<Dict>;
    const map = new Map<number, number>();
    for (const row of rows) map.set(Number(row["hour"]), Number(row["s"]) || 0);
    return {
      granularity: "hour",
      points: Array.from({ length: 24 }, (_, hour) => ({
        key: `${b.from}T${pad2(hour)}`,
        label: `${pad2(hour)}:00`,
        short: hour % 3 === 0 ? `${hour}时` : "",
        seconds: map.get(hour) || 0,
      })),
    };
  }

  if (range === "week" || range === "month") {
    const b = activityBounds(range, nowMs);
    const rows = db().query(
      "SELECT day, SUM(seconds) AS s FROM activity_buckets "
      + "WHERE day>=? AND day<? GROUP BY day",
    ).all(b.from, b.to) as Array<Dict>;
    const map = new Map<string, number>();
    for (const row of rows) map.set(String(row["day"]), Number(row["s"]) || 0);
    const points: ActivityPoint[] = [];
    const cursor = new Date(b.startMs);
    while (cursor.getTime() < b.endMs) {
      const key = dayKey(cursor.getTime());
      const week = WEEK_NAMES[cursor.getDay()];
      points.push({
        key,
        label: range === "week" ? `${week} ${cursor.getMonth() + 1}/${cursor.getDate()}`
          : `${cursor.getMonth() + 1}/${cursor.getDate()}`,
        short: range === "week" ? week : String(cursor.getDate()),
        seconds: map.get(key) || 0,
      });
      cursor.setDate(cursor.getDate() + 1);
    }
    return { granularity: "day", points };
  }

  // all：展示最近 12 个月，累计总量仍包含更早的数据。
  const now = new Date(nowMs);
  const months: string[] = [];
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}`);
  }
  const from = `${months[0]}-01`;
  const rows = db().query(
    "SELECT substr(day,1,7) AS k, SUM(seconds) AS s FROM activity_buckets "
    + "WHERE day>=? GROUP BY k",
  ).all(from) as Array<Dict>;
  const map = new Map<string, number>();
  for (const row of rows) map.set(String(row["k"]), Number(row["s"]) || 0);
  return {
    granularity: "month",
    points: months.map((key) => {
      const [year, month] = key.split("-");
      return {
        key,
        label: `${year}年${Number(month)}月`,
        short: `${Number(month)}月`,
        seconds: map.get(key) || 0,
      };
    }),
  };
}

function categoryRowsFor(b: ActivityBounds): ActivityCategoryRow[] {
  const rows = b.range === "all"
    ? db().query(
      "SELECT category, SUM(seconds) AS s FROM activity_buckets GROUP BY category",
    ).all()
    : db().query(
      "SELECT category, SUM(seconds) AS s FROM activity_buckets "
      + "WHERE day>=? AND day<? GROUP BY category",
    ).all(b.from, b.to);
  const list: ActivityCategoryRow[] = [];
  let total = 0;
  for (const row of rows as Array<Dict>) {
    const seconds = Number(row["s"]) || 0;
    if (seconds <= 0) continue;
    total += seconds;
    const key = normalizeCategory(row["category"]);
    list.push({
      key,
      label: ACTIVITY_CATEGORY_LABELS[key],
      seconds,
      pct: 0,
    });
  }
  for (const item of list) {
    item.pct = total > 0 ? Math.round((item.seconds * 1000) / total) / 10 : 0;
  }
  list.sort((a, b) => b.seconds - a.seconds);
  return list;
}

interface GroupAgg {
  seconds: number;
  topKey: ActivityCategory;
  topSeconds: number;
}

function groupRows(
  rows: Array<Dict>, keyOf: (row: Dict) => string, labelOf: (key: string) => string,
): ActivityRow[] {
  const groups = new Map<string, GroupAgg>();
  for (const row of rows) {
    const key = keyOf(row);
    const category = normalizeCategory(row["category"]);
    const seconds = Number(row["s"]) || 0;
    if (seconds <= 0) continue;
    const group = groups.get(key) || { seconds: 0, topKey: "other", topSeconds: -1 };
    group.seconds += seconds;
    if (seconds > group.topSeconds) {
      group.topSeconds = seconds;
      group.topKey = category;
    }
    groups.set(key, group);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, group]) => ({
      key,
      label: labelOf(key),
      seconds: group.seconds,
      top_key: group.topKey,
      top_label: ACTIVITY_CATEGORY_LABELS[group.topKey],
    }));
}

function rowsFor(b: ActivityBounds): ActivityRow[] {
  if (b.range === "day") {
    const rows = db().query(
      "SELECT hour, category, SUM(seconds) AS s FROM activity_buckets "
      + "WHERE day>=? AND day<? GROUP BY hour, category",
    ).all(b.from, b.to) as Array<Dict>;
    return groupRows(
      rows,
      (row) => String(Number(row["hour"]) || 0),
      (key) => {
        const hour = Number(key);
        return `${pad2(hour)}:00–${pad2((hour + 1) % 24)}:00`;
      },
    );
  }
  if (b.range === "all") {
    const rows = db().query(
      "SELECT substr(day,1,7) AS k, category, SUM(seconds) AS s FROM activity_buckets "
      + "GROUP BY k, category",
    ).all() as Array<Dict>;
    return groupRows(
      rows,
      (row) => String(row["k"] ?? ""),
      (key) => {
        const [year, month] = key.split("-");
        return `${year}年${Number(month)}月`;
      },
    );
  }
  const rows = db().query(
    "SELECT day, category, SUM(seconds) AS s FROM activity_buckets "
    + "WHERE day>=? AND day<? GROUP BY day, category",
  ).all(b.from, b.to) as Array<Dict>;
  return groupRows(
    rows,
    (row) => String(row["day"] ?? ""),
    (key) => {
      const d = new Date(`${key}T00:00:00`);
      return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEK_NAMES[d.getDay()]}`;
    },
  );
}

export function activityStats(rangeInput: unknown, nowMs = Date.now()): ActivityStats {
  initDb();
  const bounds = activityBounds(rangeInput, nowMs);
  return {
    range: bounds.range,
    generated_at: nowMs,
    totals: totalsFor(nowMs),
    series: seriesFor(bounds.range, nowMs),
    categories: categoryRowsFor(bounds),
    rows: rowsFor(bounds),
  };
}

export function activityExportRows(
  rangeInput: unknown, nowMs = Date.now(),
): { range: ActivityRange; from: string; to: string; rows: ActivityExportRow[] } {
  initDb();
  const bounds = activityBounds(rangeInput, nowMs);
  const rows = bounds.range === "all"
    ? db().query(
      "SELECT day, hour, category, seconds FROM activity_buckets "
      + "ORDER BY day, hour, category",
    ).all()
    : db().query(
      "SELECT day, hour, category, seconds FROM activity_buckets "
      + "WHERE day>=? AND day<? ORDER BY day, hour, category",
    ).all(bounds.from, bounds.to);
  return {
    range: bounds.range,
    from: bounds.from,
    to: bounds.to,
    rows: (rows as Array<Dict>).map((row) => {
      const category = normalizeCategory(row["category"]);
      return {
        date: String(row["day"] ?? ""),
        hour: Number(row["hour"]) || 0,
        category,
        label: ACTIVITY_CATEGORY_LABELS[category],
        seconds: Number(row["seconds"]) || 0,
      };
    }),
  };
}

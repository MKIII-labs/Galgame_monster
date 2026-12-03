/**
 * 个人日程：事件 CRUD、重复规则展开、冲突检测、ICS 导入导出。
 * 对齐 app/calendar.py。
 *
 * 时间统一用 epoch 秒（REAL）；重复规则只支持 DAILY / WEEKLY / MONTHLY 常用子集。
 * 到点提醒由 dueReminders() 提供，scheduler.tick() 每轮调用；
 * Windows 计划任务同步在 scheduler.ts / notify.ts（程序关着也能弹通知）。
 */
import { randomBytes } from "node:crypto";
import { getDb, initDb } from "./db.ts";
import { publish } from "./eventsBus.ts";
import * as notify from "./notify.ts";
import { systemRemindersOn } from "./reminderSwitches.ts";

type Dict = Record<string, unknown>;

const WEEKDAY: Record<string, number> = {
  MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6,
};
const REV_WEEKDAY: Record<number, string> = {
  0: "MO", 1: "TU", 2: "WE", 3: "TH", 4: "FR", 5: "SA", 6: "SU",
};
const MAX_OCCURRENCES = 500;

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function db() {
  initDb();
  return getDb();
}

function rowList(sql: string, params: unknown[] = []): Dict[] {
  return db().query(sql).all(...(params as never[])) as Dict[];
}

function rowOne(sql: string, params: unknown[] = []): Dict | null {
  return (db().query(sql).get(...(params as never[])) as Dict | undefined) ?? null;
}

// ------------------------------------------------------------
// 时间
// ------------------------------------------------------------

function localTs(
  y: number, mo: number, d: number, hh = 0, mi = 0, ss = 0,
): number | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh < 0 || hh > 23
    || mi < 0 || mi > 59 || ss < 0 || ss > 59) {
    return null;
  }
  const dt = new Date(y, mo - 1, d, hh, mi, ss, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
    return null;
  }
  return dt.getTime() / 1000;
}

/** 把 epoch 或常见字符串解析成 epoch 秒；失败返回 null。 */
export function parseTime(v: unknown): number | null {
  if (typeof v === "boolean") return null;
  if (typeof v === "number") return v > 0 ? v : null;
  const s = String(v ?? "").trim();
  if (!s) return null;
  const stripped = s.replace(".", "");
  if (/^\d+$/.test(stripped) && (s.match(/\./g) ?? []).length <= 1) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const pats = [
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/,
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/,
    /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/,
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/,
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/,
    /^(\d{4})-(\d{2})-(\d{2})$/,
  ];
  for (const re of pats) {
    const m = re.exec(s);
    if (!m) continue;
    const ts = localTs(
      Number(m[1]), Number(m[2]), Number(m[3]),
      m[4] ? Number(m[4]) : 0, m[5] ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0,
    );
    if (ts !== null) return ts;
  }
  return null;
}

export function fmtTime(ts: unknown): string {
  const n = Number(ts);
  if (!Number.isFinite(n)) return "?";
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return "?";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function dayStart(ts: number): number {
  const d = new Date(ts * 1000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
}

// ------------------------------------------------------------
// 自然语言快速添加
// ------------------------------------------------------------

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function cnInt(sIn: unknown): number {
  const s = String(sIn ?? "").trim();
  if (!s) return -1;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s === "十") return 10;
  if (s.includes("十")) {
    const [a, b] = s.split("十", 2);
    const tens = a ? (CN_DIGITS[a] ?? 1) : 1;
    const ones = b ? (CN_DIGITS[b] ?? 0) : 0;
    return tens * 10 + ones;
  }
  if (s.length === 1 && s in CN_DIGITS) return CN_DIGITS[s];
  return -1;
}

function pyWeekday(d: Date): number {
  return (d.getDay() + 6) % 7; // Monday = 0
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n,
    d.getHours(), d.getMinutes(), d.getSeconds());
}

/** 从一句话里抽出时间，返回 [start_ts, title]；没识别出时间返回 [null, 原文]。 */
export function parseNaturalTime(
  text: unknown,
  nowIn?: number,
): [number | null, string] {
  const raw = String(text ?? "").trim();
  if (!raw) return [null, ""];
  const now = num(nowIn, Date.now() / 1000);
  const base = new Date(now * 1000);
  let day: Date | null = null;
  let weekdayGiven = false;
  let hour: number | null = null;
  let minute: number | null = null;
  let rest = raw;

  let ampm = "";
  let m = /(下午|晚上|傍晚|夜里|中午)/.exec(rest);
  if (m) {
    ampm = "pm";
    rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
  } else {
    m = /(上午|早上|早晨|凌晨)/.exec(rest);
    if (m) {
      ampm = "am";
      rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
    }
  }

  for (const [word, delta] of [["大后天", 3], ["后天", 2], ["明天", 1],
    ["今天", 0], ["今晚", 0]] as Array<[string, number]>) {
    if (rest.includes(word)) {
      rest = rest.replace(word, " ");
      day = addDays(base, delta);
      break;
    }
  }

  if (day === null) {
    m = /(下)?(?:周|星期|礼拜)([一二三四五六日天1-7])/.exec(rest);
    if (m) {
      rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
      const ch = m[2];
      let idx = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 }[ch];
      if (idx === undefined) idx = parseInt(ch, 10) - 1;
      let delta = ((idx - pyWeekday(base)) % 7 + 7) % 7;
      if (m[1]) delta += 7;
      day = addDays(base, delta);
      weekdayGiven = true;
    }
  }

  if (day === null) {
    m = /(\d{1,2}|[一二三四五六七八九十]+)\s*月\s*(\d{1,2}|[一二三四五六七八九十]+)\s*[日号]?/.exec(rest);
    if (m) {
      rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
      const mon = cnInt(m[1]);
      const dd = cnInt(m[2]);
      if (mon >= 1 && mon <= 12 && dd >= 1 && dd <= 31) {
        const ts = localTs(base.getFullYear(), mon, dd);
        day = ts === null ? null : new Date(ts * 1000);
      }
    }
  }

  m = /(?<!\d)(\d{1,2})\s*[:：]\s*(\d{2})(?!\d)/.exec(rest);
  if (m) {
    hour = parseInt(m[1], 10);
    minute = parseInt(m[2], 10);
    rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
  } else {
    m = /(?<!\d)([0-2]?\d|[一二三四五六七八九十]+)\s*[点時时](半|[0-5]?\d\s*分?)?/.exec(rest);
    if (m) {
      hour = cnInt(m[1]);
      const mm = (m[2] ?? "").replace(/ /g, "");
      if (mm.startsWith("半")) minute = 30;
      else if (mm) minute = parseInt(mm.replace(/\D/g, "") || "0", 10);
      else minute = 0;
      rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
    }
  }

  if (hour !== null) {
    if (hour < 0 || hour > 23 || minute === null || minute < 0 || minute > 59) {
      hour = null;
      minute = null;
    } else if (ampm === "pm" && hour < 12) {
      hour += 12;
    } else if (ampm === "am" && hour === 12) {
      hour = 0;
    }
  }

  if (day === null && hour === null) return [null, raw];
  if (hour === null) {
    hour = 9;
    minute = 0;
  }

  let cand: Date;
  if (day === null) {
    cand = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute!, 0, 0);
    if (cand.getTime() / 1000 <= now + 60) cand = addDays(cand, 1);
  } else {
    cand = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute!, 0, 0);
    if (weekdayGiven && cand.getTime() / 1000 <= now + 60) cand = addDays(cand, 7);
  }

  let title = rest.replace(/\s+/g, " ").trim();
  title = title.replace(/^[\s,，。;；:：\-—]+/, "");
  title = title.replace(/^(在|于)\s*/, "");
  if (!title) title = "新日程";
  return [cand.getTime() / 1000, title];
}

/** 按自然语言创建一条 1 小时的日程（默认提前 10 分钟提醒）。 */
export function createQuickEvent(text: unknown, nowIn?: number): Dict {
  const [start, title] = parseNaturalTime(text, nowIn);
  if (start === null) throw new Error("没识别出时间，试试「明天 10 点 开会」");
  return createEvent({ title, start_at: start, end_at: start + 3600, remind_before: 600 });
}

// ------------------------------------------------------------
// 重复规则
// ------------------------------------------------------------

interface Rule {
  freq: string;
  interval: number;
  byday: number[];
  bymonthday: number[];
  until: number;
}

function parseUntil(v: unknown): number {
  const s = String(v ?? "").trim().toUpperCase();
  const utc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (utc) {
    return Date.UTC(Number(utc[1]), Number(utc[2]) - 1, Number(utc[3]),
      Number(utc[4]), Number(utc[5]), Number(utc[6])) / 1000;
  }
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (day) {
    const ts = localTs(Number(day[1]), Number(day[2]), Number(day[3]));
    return ts === null ? 0 : ts + 86399;
  }
  const full = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(s);
  if (full) {
    const ts = localTs(Number(full[1]), Number(full[2]), Number(full[3]),
      Number(full[4]), Number(full[5]), Number(full[6]));
    return ts ?? 0;
  }
  return 0;
}

export function parseRRule(rawIn: unknown): Rule | null {
  let s = String(rawIn ?? "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === "daily" || low === "weekly" || low === "monthly") {
    s = "FREQ=" + low.toUpperCase();
  }
  const out: Rule = { freq: "", interval: 1, byday: [], bymonthday: [], until: 0 };
  for (const part of s.toUpperCase().split(";")) {
    if (!part.includes("=")) continue;
    const idx = part.indexOf("=");
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "FREQ") out.freq = v;
    else if (k === "INTERVAL") {
      const n = parseInt(v, 10);
      out.interval = Number.isFinite(n) ? Math.max(1, n) : 1;
    } else if (k === "BYDAY") {
      out.byday = v.split(",").filter((x) => x in WEEKDAY).map((x) => WEEKDAY[x]);
    } else if (k === "BYMONTHDAY") {
      for (const x of v.split(",")) {
        const d = parseInt(x, 10);
        if (Number.isFinite(d) && d >= 1 && d <= 31) out.bymonthday.push(d);
      }
    } else if (k === "UNTIL") {
      out.until = parseUntil(v);
    }
  }
  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(out.freq)) return null;
  return out;
}

function addMonths(y: number, m: number, n: number): [number, number] {
  const total = y * 12 + (m - 1) + n;
  return [Math.floor(total / 12), (total % 12) + 1];
}

/** 生成 [range_start, range_end) 内的重复起始时间。 */
function iterStarts(
  dtstart: Date,
  rule: Rule,
  rangeStart: number,
  rangeEnd: number,
): number[] {
  const freq = rule.freq;
  const step = rule.interval;
  const out: number[] = [];

  if (freq === "DAILY") {
    let cur = new Date(dtstart);
    const curTs = cur.getTime() / 1000;
    if (rangeStart > curTs) {
      const days = Math.floor((rangeStart - curTs) / 86400);
      cur = addDays(cur, Math.max(0, Math.floor(days / step)) * step);
    }
    while (cur.getTime() / 1000 < rangeEnd && out.length < MAX_OCCURRENCES) {
      const ts = cur.getTime() / 1000;
      if (ts >= rangeStart) out.push(ts);
      cur = addDays(cur, step);
    }
    return out;
  }

  if (freq === "WEEKLY") {
    const byday = rule.byday.length ? rule.byday : [pyWeekday(dtstart)];
    let anchor = addDays(dtstart, -pyWeekday(dtstart));
    let weeks = 0;
    if (rangeStart > anchor.getTime() / 1000) {
      weeks = Math.floor((rangeStart - anchor.getTime() / 1000) / (7 * 86400));
      weeks = Math.max(0, Math.floor(weeks / step)) * step;
    }
    let cur = addDays(anchor, weeks * 7);
    while (cur.getTime() / 1000 < rangeEnd && out.length < MAX_OCCURRENCES) {
      for (const wd of byday) {
        const d = addDays(cur, wd);
        const ts = d.getTime() / 1000;
        if (ts < dtstart.getTime() / 1000) continue;
        if (rangeStart <= ts && ts < rangeEnd) out.push(ts);
      }
      cur = addDays(cur, step * 7);
    }
    return [...new Set(out)].sort((a, b) => a - b);
  }

  // MONTHLY
  const day = rule.bymonthday.length ? rule.bymonthday[0] : dtstart.getDate();
  let y = dtstart.getFullYear();
  let m = dtstart.getMonth() + 1;
  const rsYear = new Date(rangeStart * 1000).getFullYear();
  const rsMonth = new Date(rangeStart * 1000).getMonth() + 1;
  const diff = (rsYear - y) * 12 + (rsMonth - m);
  if (diff > 0) {
    [y, m] = addMonths(y, m, Math.max(0, Math.floor(diff / step)) * step);
  }
  const reYear = new Date(rangeEnd * 1000).getFullYear();
  const reMonth = new Date(rangeEnd * 1000).getMonth() + 1;
  while (out.length < MAX_OCCURRENCES) {
    const ts = localTs(y, m, day, dtstart.getHours(), dtstart.getMinutes(), dtstart.getSeconds());
    if (ts !== null) {
      if (ts >= rangeEnd) break;
      if (ts >= rangeStart && ts >= dtstart.getTime() / 1000) out.push(ts);
    }
    [y, m] = addMonths(y, m, step);
    if (y > reYear || (y === reYear && m > reMonth)) break;
  }
  return out;
}

// ------------------------------------------------------------
// 存取
// ------------------------------------------------------------

export function getEvent(eid: unknown): Dict | null {
  return rowOne("SELECT * FROM events WHERE id=?", [String(eid ?? "")]);
}

function exdates(eid: unknown): Set<number> {
  const rows = rowList(
    "SELECT occurrence_at FROM event_exdates WHERE event_id=?",
    [String(eid ?? "")],
  );
  return new Set(rows.map((r) => num(r["occurrence_at"])));
}

function occurrences(ev: Dict, rangeStart: number, rangeEnd: number): number[] {
  const start = num(ev["start_at"]);
  const end = num(ev["end_at"], start) || start;
  const duration = Math.max(1, end - start);
  const rule = parseRRule(ev["rrule"]);
  let starts: number[];
  if (rule) {
    starts = iterStarts(new Date(start * 1000), rule, rangeStart, rangeEnd);
    const until = rule.until || 0;
    if (until) starts = starts.filter((s) => s <= until);
  } else {
    starts = start < rangeEnd ? [start] : [];
  }
  const ex = exdates(ev["id"]);
  return starts.filter((s) => !ex.has(s) && s + duration > rangeStart);
}

/** 列出区间内的日程（重复事件会展开成多条 occurrence）。 */
export function listEvents(rangeStart: number, rangeEnd: number): Dict[] {
  if (rangeEnd <= rangeStart) return [];
  const rows = rowList(
    "SELECT * FROM events WHERE status='active' AND start_at < ? ORDER BY start_at",
    [rangeEnd],
  );
  const out: Dict[] = [];
  for (const ev of rows) {
    const duration = Math.max(
      1,
      (num(ev["end_at"], 0) || num(ev["start_at"])) - num(ev["start_at"]),
    );
    for (const occ of occurrences(ev, rangeStart, rangeEnd)) {
      const item: Dict = { ...ev };
      item["occurrence_at"] = occ;
      item["occurrence_end"] = occ + duration;
      out.push(item);
    }
  }
  out.sort((a, b) => num(a["occurrence_at"]) - num(b["occurrence_at"]));
  return out;
}

/** 返回与 [start_at, end_at) 重叠的日程（最多 5 条）。 */
export function findConflicts(startAt: number, endAt: number, excludeId = ""): Dict[] {
  const items = listEvents(startAt - 7 * 86400, endAt + 7 * 86400);
  const hits: Dict[] = [];
  for (const it of items) {
    if (excludeId && it["id"] === excludeId) continue;
    if (num(it["occurrence_at"]) < endAt && num(it["occurrence_end"]) > startAt) {
      hits.push(it);
      if (hits.length >= 5) break;
    }
  }
  return hits;
}

export interface CreateEventInput {
  title: unknown;
  start_at: unknown;
  end_at?: unknown;
  all_day?: boolean;
  location?: unknown;
  notes?: unknown;
  rrule?: unknown;
  remind_before?: unknown;
  check_conflict?: boolean;
  source?: unknown;
  source_id?: unknown;
  session_id?: unknown;
}

export function createEvent(input: CreateEventInput): Dict {
  const title = String(input.title ?? "").trim();
  if (!title) throw new Error("标题不能为空");
  const start = parseTime(input.start_at);
  if (start === null) throw new Error("开始时间无法识别");
  const allDay = Boolean(input.all_day);
  let end = input.end_at ? parseTime(input.end_at) : null;
  if (end === null) end = start + (allDay ? 86400 : 3600);
  if (end <= start) throw new Error("结束时间必须晚于开始时间");

  const conflict = input.check_conflict === false ? [] : findConflicts(start, end);
  const eid = "e_" + randomBytes(6).toString("hex");
  const now = Date.now() / 1000;
  db().query(
    "INSERT INTO events (id,title,notes,start_at,end_at,all_day,location,"
    + "rrule,remind_before,status,source,source_id,session_id,created_at,updated_at) "
    + "VALUES (?,?,?,?,?,?,?,?,?, 'active', ?,?,?, ?,?)",
  ).run(
    eid, title, String(input.notes ?? ""), start, end, allDay ? 1 : 0,
    String(input.location ?? ""), String(input.rrule ?? ""),
    Math.max(0, Math.trunc(num(input.remind_before))),
    String(input.source || "calendar"), String(input.source_id ?? ""),
    String(input.session_id ?? ""), now, now,
  );
  const ev = getEvent(eid)!;
  ev["_conflicts"] = conflict.map((c) => ({
    id: c["id"], title: c["title"], start_at: c["occurrence_at"],
  }));
  if (ev["source"] === "legacy_reminder") syncLegacyNotify(ev);
  publish({ type: "calendar_update" });
  return ev;
}

/** 修改日程；字段非法时忽略该字段。返回更新后的行，找不到返回 null。 */
export function updateEvent(eidIn: unknown, fields: Dict): Dict | null {
  const eid = String(eidIn ?? "");
  const ev = getEvent(eid);
  if (!ev) return null;
  const allowed = new Set(["title", "notes", "start_at", "end_at", "all_day",
    "location", "rrule", "remind_before", "status"]);
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, raw] of Object.entries(fields)) {
    if (!allowed.has(k)) continue;
    let v: unknown = raw;
    if (k === "start_at" || k === "end_at") {
      v = parseTime(raw);
      if (v === null) continue;
    } else if (k === "all_day") {
      v = raw ? 1 : 0;
    } else if (k === "remind_before") {
      v = Math.max(0, Math.trunc(num(raw)));
    } else if (["title", "notes", "location", "rrule", "status"].includes(k)) {
      v = String(raw ?? "");
    }
    sets.push(`${k}=?`);
    vals.push(v);
  }
  if (!sets.length) return ev;
  vals.push(Date.now() / 1000);
  vals.push(eid);
  db().query(`UPDATE events SET ${sets.join(", ")}, updated_at=? WHERE id=?`)
    .run(...(vals as never[]));
  const ev2 = getEvent(eid);
  // 旧提醒改了时间 / 重复规则 / 状态后，让 Windows 计划任务跟着变；
  // 否则删了还会弹、改时间仍按旧时间弹。
  if (ev2 && ev2["source"] === "legacy_reminder") syncLegacyNotify(ev2);
  publish({ type: "calendar_update" });
  return ev2;
}

export function deleteEvent(eidIn: unknown): boolean {
  const eid = String(eidIn ?? "");
  const ev = getEvent(eid);
  const res = db().query("DELETE FROM events WHERE id=?").run(eid);
  if (Number(res.changes) > 0) {
    if (ev && ev["source"] === "legacy_reminder") {
      const key = String(ev["source_id"] || ev["id"]);
      notify.unregister(key);
      notify.cleanupPayload(key);
    }
    publish({ type: "calendar_update" });
    return true;
  }
  return false;
}

/** 把某一次重复日程标为排除（EXDATE），不影响整个系列。 */
export function deleteOccurrence(eid: unknown, occurrenceAt: unknown): boolean {
  if (!getEvent(eid)) return false;
  const key = String(eid ?? "");
  const occ = num(occurrenceAt);
  db().query("INSERT OR IGNORE INTO event_exdates (event_id, occurrence_at) VALUES (?,?)")
    .run(key, occ);
  db().query("DELETE FROM event_fired WHERE event_id=? AND occurrence_at=?")
    .run(key, occ);
  publish({ type: "calendar_update" });
  return true;
}

/** 改「仅这一次」：重复日程挖掉原 occurrence 后建独立的一条；一次性日程直接改时间。 */
export function moveOccurrence(
  eidIn: unknown,
  occurrenceAt: unknown,
  startAt: unknown,
  endAt?: unknown,
): Dict | null {
  const ev = getEvent(eidIn);
  if (!ev) return null;
  const occ = num(occurrenceAt);
  const start = parseTime(startAt);
  if (start === null) throw new Error("开始时间无法识别");
  const duration = Math.max(60, num(ev["end_at"]) - num(ev["start_at"]));
  const end = endAt ? parseTime(endAt) : start + duration;
  if (end === null || end <= start) throw new Error("结束时间必须晚于开始时间");
  if (String(ev["rrule"] ?? "").trim()) {
    deleteOccurrence(eidIn, occ);
    return createEvent({
      title: ev["title"],
      start_at: start,
      end_at: end,
      all_day: Boolean(ev["all_day"]),
      location: ev["location"] ?? "",
      notes: ev["notes"] ?? "",
      rrule: "",
      remind_before: ev["remind_before"] ?? 0,
      source: String(ev["source"] || "calendar"),
      source_id: String(ev["source_id"] ?? ""),
      session_id: String(ev["session_id"] ?? ""),
      check_conflict: false,
    });
  }
  return updateEvent(eidIn, { start_at: start, end_at: end });
}

/** 改「仅这一次」并套用标题 / 地点 / 提醒等字段。 */
export function updateOccurrence(
  eidIn: unknown,
  occurrenceAt: unknown,
  fields: Dict,
): Dict | null {
  const ev = getEvent(eidIn);
  if (!ev) return null;
  const occ = num(occurrenceAt);
  let newStart = fields["start_at"] !== undefined && fields["start_at"] !== null
    ? parseTime(fields["start_at"]) : occ;
  if (newStart === null) newStart = occ;
  const duration = Math.max(60, num(ev["end_at"]) - num(ev["start_at"]));
  const endRaw = fields["end_at"];
  const newEnd = endRaw ? parseTime(endRaw) : newStart + duration;
  const base = moveOccurrence(eidIn, occ, newStart, newEnd);
  if (!base) return null;
  const patch: Dict = {};
  for (const k of ["title", "notes", "location", "remind_before", "all_day"]) {
    if (fields[k] !== undefined && fields[k] !== null) patch[k] = fields[k];
  }
  return Object.keys(patch).length ? updateEvent(base["id"], patch) : base;
}

// ------------------------------------------------------------
// ICS
// ------------------------------------------------------------

function icsEsc(s: unknown): string {
  return String(s ?? "").replace(/\\/g, "\\\\").replace(/\r\n/g, "\\n")
    .replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

function icsUnesc(s: unknown): string {
  return String(s ?? "").replace(/\\n/g, "\n").replace(/\\,/g, ",")
    .replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

function icsFold(line: string): string {
  const data = Buffer.from(line, "utf8");
  const out: string[] = [];
  let start = 0;
  while (data.length - start > 75) {
    let cut = start + 75;
    while (cut > start && (data[cut] & 0xc0) === 0x80) cut -= 1;
    out.push(data.subarray(start, cut).toString("utf8"));
    start = cut;
  }
  out.push(data.subarray(start).toString("utf8"));
  return out.join("\r\n ");
}

function icsDt(ts: unknown, allDay = false): string {
  const d = new Date(num(ts) * 1000);
  const date = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  if (allDay) return date;
  return date + `T${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

/** 导出全部 active 日程；重复日程保留 RRULE + EXDATE。 */
export function exportIcs(limit = 5000): string {
  const rows = rowList(
    "SELECT * FROM events WHERE status='active' ORDER BY start_at LIMIT ?",
    [Math.trunc(limit)],
  );
  const exMap = new Map<string, number[]>();
  for (const r of rowList("SELECT event_id, occurrence_at FROM event_exdates")) {
    const key = String(r["event_id"]);
    const arr = exMap.get(key) ?? [];
    arr.push(num(r["occurrence_at"]));
    exMap.set(key, arr);
  }
  const nowUtc = new Date();
  const stamp = `${nowUtc.getUTCFullYear()}${pad2(nowUtc.getUTCMonth() + 1)}`
    + `${pad2(nowUtc.getUTCDate())}T${pad2(nowUtc.getUTCHours())}`
    + `${pad2(nowUtc.getUTCMinutes())}${pad2(nowUtc.getUTCSeconds())}Z`;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0",
    "PRODID:-//Galgame Monster//Workbench//CN", "CALSCALE:GREGORIAN"];
  for (const ev of rows) {
    const allDay = Boolean(ev["all_day"]);
    const start = num(ev["start_at"]);
    const end = num(ev["end_at"], start) || start;
    lines.push("BEGIN:VEVENT", `UID:${String(ev["id"])}@galgame-monster`,
      "DTSTAMP:" + stamp);
    if (allDay) {
      lines.push("DTSTART;VALUE=DATE:" + icsDt(start, true));
      lines.push("DTEND;VALUE=DATE:" + icsDt(end, true));
    } else {
      lines.push("DTSTART:" + icsDt(start));
      lines.push("DTEND:" + icsDt(end));
    }
    lines.push("SUMMARY:" + icsEsc(ev["title"]));
    if (ev["location"]) lines.push("LOCATION:" + icsEsc(ev["location"]));
    if (ev["notes"]) lines.push("DESCRIPTION:" + icsEsc(ev["notes"]));
    if (ev["rrule"]) lines.push("RRULE:" + String(ev["rrule"]).toUpperCase());
    for (const ex of exMap.get(String(ev["id"])) ?? []) {
      lines.push("EXDATE" + (allDay ? ";VALUE=DATE:" : ":") + icsDt(ex, allDay));
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(icsFold).join("\r\n") + "\r\n";
}

function icsUnfold(text: string): string[] {
  let s = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  s = s.replace(/\n[ \t]/g, "");
  return s.split("\n");
}

function icsProp(line: string): [string, Dict, string] {
  const idx = line.indexOf(":");
  const head = idx >= 0 ? line.slice(0, idx) : line;
  const value = idx >= 0 ? line.slice(idx + 1) : "";
  const parts = head.split(";");
  const params: Dict = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).trim();
  }
  return [parts[0].trim().toUpperCase(), params, value];
}

function icsTime(value: unknown): number | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (v.toUpperCase().endsWith("Z")) {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v);
    if (!m) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6])) / 1000;
  }
  if (v.length === 8) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
    return m ? localTs(Number(m[1]), Number(m[2]), Number(m[3])) : null;
  }
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(v);
  if (m) {
    return localTs(Number(m[1]), Number(m[2]), Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6]));
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})$/.exec(v);
  if (m) {
    return localTs(Number(m[1]), Number(m[2]), Number(m[3]),
      Number(m[4]), Number(m[5]), 0);
  }
  return null;
}

function icsRRule(raw: unknown): string {
  const rule = parseRRule(raw);
  if (!rule) return "";
  let out = "FREQ=" + rule.freq;
  if (rule.interval > 1) out += `;INTERVAL=${rule.interval}`;
  if (rule.byday.length) out += ";BYDAY=" + rule.byday.map((d) => REV_WEEKDAY[d]).join(",");
  if (rule.bymonthday.length) out += ";BYMONTHDAY=" + rule.bymonthday.join(",");
  if (rule.until) out += ";UNTIL=" + icsDt(rule.until);
  return out;
}

type IcsTuple = [string, Dict];

interface IcsEvent {
  SUMMARY?: IcsTuple;
  DTSTART?: IcsTuple;
  DTEND?: IcsTuple;
  DURATION?: IcsTuple;
  LOCATION?: IcsTuple;
  DESCRIPTION?: IcsTuple;
  RRULE?: IcsTuple;
  UID?: IcsTuple;
  EXDATE?: Array<[string, Dict]>;
}

function importOneIcs(ev: IcsEvent): boolean {
  const summary = ev.SUMMARY ?? ["", {}];
  const startRaw = ev.DTSTART;
  if (!startRaw) throw new Error("缺少 DTSTART");
  const start = icsTime(startRaw[0]);
  if (start === null) throw new Error("DTSTART 无法识别");
  const allDay = String(startRaw[1]?.["VALUE"] ?? "").toUpperCase() === "DATE";
  const endRaw = ev.DTEND;
  let end = endRaw ? icsTime(endRaw[0]) : null;
  if (end === null) {
    end = start + (allDay ? 86400 : 3600);
    const dur = String(ev.DURATION?.[0] ?? "");
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(dur);
    if (m) {
      end = start + (Number(m[1] ?? 0) * 86400
        + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60);
    }
  }
  if (end <= start) end = start + (allDay ? 86400 : 3600);
  const title = icsUnesc(summary[0]).trim() || "（未命名日程）";
  const exists = rowOne(
    "SELECT id FROM events WHERE status='active' AND title=? AND ABS(start_at-?)<1",
    [title, start],
  );
  if (exists) return false;
  createEvent({
    title,
    start_at: start,
    end_at: end,
    all_day: allDay,
    location: icsUnesc(ev.LOCATION?.[0]),
    notes: icsUnesc(ev.DESCRIPTION?.[0]),
    rrule: icsRRule(ev.RRULE?.[0]),
    remind_before: 600,
    check_conflict: false,
  });
  const newEv = rowOne(
    "SELECT id FROM events WHERE status='active' AND title=? AND ABS(start_at-?)<1",
    [title, start],
  );
  if (newEv) {
    for (const [value] of ev.EXDATE ?? []) {
      for (const piece of String(value ?? "").split(",")) {
        const t = icsTime(piece.trim());
        if (t !== null) deleteOccurrence(newEv["id"], t);
      }
    }
  }
  return true;
}

/** 导入 ICS 文本；返回 {created, skipped, errors}。 */
export function importIcs(text: unknown): Dict {
  let created = 0;
  let skipped = 0;
  const errors: string[] = [];
  let cur: IcsEvent | null = null;
  for (const raw of icsUnfold(String(text ?? ""))) {
    const line = raw.trim();
    const up = line.toUpperCase();
    if (up === "BEGIN:VEVENT") {
      cur = {};
      continue;
    }
    if (up === "END:VEVENT") {
      if (cur !== null) {
        try {
          if (importOneIcs(cur)) created += 1;
          else skipped += 1;
        } catch (err) {
          errors.push((err as Error).message);
        }
      }
      cur = null;
      continue;
    }
    if (cur === null || !line.includes(":")) continue;
    const [name, params, value] = icsProp(line);
    if (name === "EXDATE") {
      (cur.EXDATE ??= []).push([value, params]);
    } else if (["SUMMARY", "DTSTART", "DTEND", "DURATION",
      "LOCATION", "DESCRIPTION", "RRULE", "UID"].includes(name)) {
      (cur as Record<string, unknown>)[name] = [value, params];
    }
  }
  return { created, skipped, errors: errors.slice(0, 5) };
}

// ------------------------------------------------------------
// 任务截止日程
// ------------------------------------------------------------

/** 给任务建一条截止日程。 */
export function bindTaskEvent(
  taskId: unknown,
  title: unknown,
  dueAt: unknown,
  remindBefore = 600,
  sessionId = "",
  notes = "",
): Dict | null {
  const start = parseTime(dueAt);
  if (start === null) return null;
  return createEvent({
    title: "任务截止：" + String(title ?? "").trim(),
    start_at: start,
    end_at: start + 60,
    notes: String(notes || `任务：${String(title ?? "")}`),
    remind_before: Math.max(0, Math.trunc(num(remindBefore))),
    source: "task",
    source_id: String(taskId ?? ""),
    session_id: String(sessionId ?? ""),
    check_conflict: false,
  });
}

/** 任务完成 / 取消后关掉对应日程，避免到期还提醒。 */
export function closeTaskEvent(taskId: unknown): number {
  const res = db().query(
    "UPDATE events SET status='done', updated_at=? "
    + "WHERE source='task' AND source_id=? AND status='active'",
  ).run(Date.now() / 1000, String(taskId ?? ""));
  return Number(res.changes) || 0;
}

/** 删除任务时连带删掉它的截止日程。 */
export function deleteTaskEvent(taskId: unknown): number {
  const rows = rowList(
    "SELECT id FROM events WHERE source='task' AND source_id=?",
    [String(taskId ?? "")],
  );
  for (const row of rows) deleteEvent(row["id"]);
  return rows.length;
}

/** 手动清理：删除已经结束的一次性日程（重复日程保留）。 */
export function purgeExpired(before?: unknown): number {
  const cutoff = String(before ?? "").trim()
    ? (parseTime(before) ?? Date.now() / 1000)
    : Date.now() / 1000;
  const rows = rowList("SELECT id FROM events WHERE rrule='' AND end_at <= ?", [cutoff]);
  for (const row of rows) deleteEvent(row["id"]);
  return rows.length;
}

/** 旧提醒下一次触发时间；没有下一次（一次性且已过）返回 0。 */
export function nextOccurrenceAt(ev: Dict, after: number): number {
  const occ = occurrences(ev, after + 1, after + 370 * 86400);
  return occ.length ? occ[0] : 0;
}

function legacyRepeat(ev: Dict): "" | "daily" | "weekly" {
  const rule = String(ev["rrule"] ?? "").toUpperCase();
  if (rule.includes("FREQ=DAILY")) return "daily";
  if (rule.includes("FREQ=WEEKLY")) return "weekly";
  return "";
}

/**
 * 把一条旧提醒同步成 Windows 计划任务；关掉系统通知 / 已过期时注销。
 * 新增、修改、删除、启动清理都走这里，避免「删了还弹、改时间按旧时间弹」。
 */
export function syncLegacyNotify(ev: Dict): boolean {
  if (!notify.available() || ev["source"] !== "legacy_reminder") return false;
  const key = String(ev["source_id"] || ev["id"]);
  const next = ev["status"] === "active" ? nextOccurrenceAt(ev, Date.now() / 1000) : 0;
  if (!systemRemindersOn() || !next) {
    notify.unregister(key);
    notify.cleanupPayload(key);
    return false;
  }
  const [ok] = notify.register(
    key, new Date(next * 1000), String(ev["title"] ?? "提醒"),
    String(ev["notes"] ?? ""), legacyRepeat(ev),
  );
  return ok;
}

/**
 * 提醒总开关 / 系统通知开关变化后，同步旧提醒的 Windows 计划任务。
 * 返回仍然保留的提醒 key（供启动清理使用）。批量注册只起一次 PowerShell。
 */
export async function applySystemSwitch(): Promise<Set<string>> {
  const keep = new Set<string>();
  if (!notify.available()) return keep;
  const on = systemRemindersOn();
  const rows = rowList(
    "SELECT * FROM events WHERE status='active' AND source='legacy_reminder'",
  );
  const drop: string[] = [];
  const items: notify.RegisterItem[] = [];
  rows.forEach((ev) => {
    const key = String(ev["source_id"] || ev["id"]);
    const next = nextOccurrenceAt(ev, Date.now() / 1000);
    if (!on || !next) {
      if (!next) updateEvent(ev["id"], { status: "done" });
      drop.push(key);
      return;
    }
    items.push({
      id: key,
      at: new Date(next * 1000),
      title: String(ev["title"] ?? "提醒"),
      text: String(ev["notes"] ?? ""),
      repeat: legacyRepeat(ev),
    });
    // 注册失败也保留：启动清理不该把可能仍然有效的旧任务删掉。
    keep.add(key);
  });
  await notify.registerMany(items);
  await notify.unregisterMany(drop);
  return keep;
}

export interface DueReminder {
  event_id: string;
  title: string;
  text: string;
  session_id: string;
  source_id: string;
  occurrence_at: number;
  legacy: boolean;
}

/**
 * 找出该提醒、且还没提醒过的日程（由调度器每 15 秒调用）。
 *
 * 提醒窗口：occurrence - remind_before <= now < occurrence；
 * 没有提前量的旧提醒 / 设置页提醒：occurrence <= now < occurrence + 900。
 * 用 event_fired 去重；程序关着时错过的提醒不补。
 */
export function dueReminders(nowIn?: number): DueReminder[] {
  const now = Number(nowIn) || Date.now() / 1000;
  const conn = db();
  const rows = conn.query(
    "SELECT * FROM events WHERE status='active' AND "
    + "(remind_before > 0 OR source='legacy_reminder' OR session_id != '')",
  ).all() as Dict[];
  const out: DueReminder[] = [];
  for (const ev of rows) {
    const isLegacy = ev["source"] === "legacy_reminder";
    const before = Math.max(0, Math.trunc(num(ev["remind_before"])));
    for (const occ of occurrences(ev, now - 86400, now + 86400)) {
      if (before > 0 && !isLegacy) {
        if (!(occ - before <= now && now < occ)) continue;
      } else if (!(occ <= now && now < occ + 900)) {
        continue;
      }
      const ins = conn.query(
        "INSERT OR IGNORE INTO event_fired (event_id,occurrence_at,fired_at) VALUES (?,?,?)",
      ).run(String(ev["id"]), occ, now);
      if (!Number(ins.changes)) continue;

      let text: string;
      if (isLegacy) {
        text = String(ev["notes"] ?? "").trim() || "时间到了";
        if (!String(ev["rrule"] ?? "").trim()) {
          updateEvent(ev["id"], { status: "done" });
        }
      } else {
        text = `${String(ev["title"] ?? "")}（${fmtTime(occ)}）`;
        const loc = String(ev["location"] ?? "").trim();
        if (loc) text += ` @${loc}`;
        const notes = String(ev["notes"] ?? "").trim();
        if (notes) text += `\n${notes}`;
      }
      out.push({
        event_id: String(ev["id"]),
        title: String(ev["title"] ?? "提醒"),
        text,
        session_id: String(ev["session_id"] ?? ""),
        source_id: String(ev["source_id"] ?? ""),
        occurrence_at: occ,
        legacy: isLegacy,
      });
    }
  }
  return out;
}

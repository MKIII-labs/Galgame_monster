/**
 * 轨迹（Trajectory）：模型视角的追加式事件账本 + 只读投影（对齐 app/trajectory.py）。
 *
 * - 事件：turn/step、request/header、user/message、assistant/message、tool/call、
 *   tool/result、subagent、todo/write、review、compact。
 * - 投影：turn -> group（输入 / 第 N 步）-> cell；列表只带预览与 refs，详情按需取。
 * - 旁路写入：任何异常都吞掉，不影响聊天主流程；旧会话没日志时回退到 messages。
 * - 与 Python 版的差异：不做增量投影缓存（按文件 revision 整份重建）。
 * - 详情里的工具结果优先从 tool_trace 取全文（对齐 Python），取不到再用事件副本。
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { loadConfig } from "./config.ts";
import { TOOL_MSG_PREFIX } from "./context.ts";
import { pyDumps } from "./llm/providers.ts";
import { findSession, loadSessions } from "./sessions.ts";
import * as toolTrace from "./toolTrace.ts";
import { logStorageFailure } from "./logger.ts";
import { databaseFile, getDb, initDb } from "./db.ts";

type Dict = Record<string, unknown>;

const DEFAULT_FIELD_CAP = 200000;
const MAX_SUBAGENTS = 20;
const MAX_SUB_TRANSCRIPT = 20000;
const MAX_PARTS = 40;
const PART_PREVIEW = 240;
const DIFF_MAX = 20000;

const HEAD_RE = /^(?:#{1,4}\s+\S|【[^】\n]{1,60}】)/;
const SID_RE = /[^A-Za-z0-9_-]/g;
const BATCH_RE = /ex_[A-Za-z0-9]{4,}/;
const SUBAGENT_TOOLS = new Set(["explore", "delegate"]);

export interface TrajEvent {
  v: number;
  seq: string;
  ts: number;
  type: string;
  data: Dict;
}

interface EventCache {
  key: string;
  events: TrajEvent[];
  bySeq: Map<string, TrajEvent>;
}

interface ProjCache {
  proj: Proj;
}

const EV_CACHE = new Map<string, EventCache>();
const PROJ_CACHE = new Map<string, ProjCache>();
const EV_MAX = 2;
const PROJ_MAX = 2;
const SEARCH_CACHE = new Map<string, Dict[]>();

function trimCache<T>(m: Map<string, T>, max: number, keep: string): void {
  while (m.size > max) {
    const first = m.keys().next();
    if (first.done) break;
    if (first.value === keep) break;
    m.delete(first.value);
  }
}

// ---------------------------------------------------------------- 配置 / 路径

const CFG = { at: 0, enabled: true, cap: DEFAULT_FIELD_CAP };

function cfg(): typeof CFG {
  const nowMs = Date.now();
  if (nowMs - CFG.at < 5000) return CFG;
  try {
    const c = loadConfig() ?? {};
    CFG.enabled = c["trajectory_enabled"] === undefined ? true : Boolean(c["trajectory_enabled"]);
    const raw = c["trajectory_max_field"];
    CFG.cap = raw === undefined || raw === null ? DEFAULT_FIELD_CAP : toInt(raw, 0);
  } catch {
    /* 读配置失败按开启处理 */
  }
  CFG.at = nowMs;
  return CFG;
}

function enabled(): boolean {
  return Boolean(cfg().enabled);
}

export function safeSid(sid: unknown): string {
  const s = String(sid ?? "").trim().replace(SID_RE, "_");
  return s.slice(0, 80) || "unknown";
}

const LEGACY_MARK = "legacy_jsonl_imported";
let legacyCheckedFor = "";

function db() {
  initDb();
  return getDb();
}

/** 旧文件跟数据库同目录：测试用 configureDatabase 切库时也能读到对应夹具。 */
function trajDir(): string {
  return resolve(dirname(databaseFile()), "trajectory");
}

/** 旧版 JSONL 路径（仅用于一次性导入 / 清理）。 */
export function pathOf(sid: unknown): string {
  return resolve(trajDir(), safeSid(sid) + ".jsonl");
}

function legacySidOf(name: string): string {
  return name.replace(/\.jsonl\.1$/i, "").replace(/\.1\.jsonl$/i, "").replace(/\.jsonl$/i, "");
}

/** 首次调用把 data/trajectory/*.jsonl 一次性导入 SQLite；文件保留作只读备份。 */
export function importLegacyTrajectory(): void {
  try {
    const d = db();
    if (d.query("SELECT value FROM trajectory_meta WHERE key=?").get(LEGACY_MARK)) return;
    const count = d.query("SELECT COUNT(*) AS n FROM trajectory_events").get() as Dict | null;
    if (Number(count?.["n"] ?? 0) === 0) {
      let names: string[] = [];
      try {
        names = readdirSync(trajDir());
      } catch {
        names = [];
      }
      const ins = d.prepare(
        "INSERT INTO trajectory_events(sid,seq,ts,type,data) VALUES(?,?,?,?,?)",
      );
      d.transaction(() => {
        for (const name of names) {
          if (!/\.jsonl(\.1)?$/i.test(name)) continue;
          const sid = legacySidOf(name);
          if (!sid) continue;
          let text = "";
          try {
            text = readFileSync(resolve(trajDir(), name), "utf8");
          } catch {
            continue;
          }
          for (const line of text.split(/\r?\n/)) {
            const body = line.trim();
            if (!body) continue;
            try {
              const ev = JSON.parse(body) as Dict;
              if (!ev || typeof ev !== "object" || Array.isArray(ev)) continue;
              const seq = String(ev["seq"] ?? "").replace(/[^\d]/g, "");
              if (!seq) continue;
              ins.run(
                sid, seq, Number(ev["ts"] ?? 0) || 0,
                String(ev["type"] ?? ""), JSON.stringify(ev["data"] ?? {}),
              );
            } catch {
              /* 坏行跳过 */
            }
          }
        }
      })();
    }
    d.query("INSERT OR REPLACE INTO trajectory_meta(key,value) VALUES(?,?)")
      .run(LEGACY_MARK, String(Date.now() / 1000));
  } catch (e) {
    logStorageFailure("trajectory", e);
  }
}

function ensureLegacy(): void {
  const file = databaseFile();
  if (legacyCheckedFor === file) return;
  legacyCheckedFor = file;
  importLegacyTrajectory();
}

export function clip(text: unknown, cap?: number): string {
  const t = String(text ?? "");
  const limit = cap === undefined ? toInt(cfg().cap, 0) : cap;
  if (limit && t.length > limit) return t.slice(0, limit) + `\n…（轨迹已截断，共 ${t.length} 字）`;
  return t;
}

let seqCounter = 0;

function genSeq(): string {
  const ms = Date.now();
  seqCounter = (seqCounter + 1) % 1_000_000;
  return (BigInt(ms) * BigInt(1_000_000) + BigInt(seqCounter)).toString();
}

/** 追加一条事件；失败静默。返回 seq 或空串。 */
function append(sid: unknown, typ: string, data?: Dict): string {
  if (!enabled()) return "";
  try {
    ensureLegacy();
    const seq = genSeq();
    db().query(
      "INSERT INTO trajectory_events(sid,seq,ts,type,data) VALUES(?,?,?,?,?)",
    ).run(
      safeSid(sid), seq, Math.trunc(Date.now()), String(typ), JSON.stringify(data ?? {}),
    );
    return seq;
  } catch (e) {
    logStorageFailure("trajectory", e, { sid: String(sid ?? "") });
    return "";
  }
}

// ---------------------------------------------------------------- 读事件

function dbKey(sid: unknown): string {
  try {
    const row = db().query(
      "SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS m FROM trajectory_events WHERE sid=?",
    ).get(safeSid(sid)) as Dict | null;
    return `${Number(row?.["n"] ?? 0)}:${Number(row?.["m"] ?? 0)}`;
  } catch {
    return "0:0";
  }
}

/** 读本会话全部事件，按 seq 升序。 */
export function iterEvents(sid: unknown): TrajEvent[] {
  ensureLegacy();
  const sidKey = safeSid(sid);
  const key = dbKey(sid);
  const cached = EV_CACHE.get(sidKey);
  if (cached && cached.key === key) return cached.events;
  let rows: Dict[] = [];
  try {
    rows = db().query(
      "SELECT seq,ts,type,data FROM trajectory_events WHERE sid=? "
      + "ORDER BY CAST(seq AS INTEGER) ASC, id ASC",
    ).all(sidKey) as Dict[];
  } catch {
    rows = [];
  }
  const events: TrajEvent[] = rows.map((r) => {
    let data: Dict = {};
    try {
      const parsed = JSON.parse(String(r["data"] ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Dict;
    } catch {
      /* 坏数据按空对象处理 */
    }
    return {
      v: 1,
      seq: String(r["seq"] ?? "0"),
      ts: toInt(r["ts"], 0),
      type: String(r["type"] ?? ""),
      data,
    };
  });
  const bySeq = new Map<string, TrajEvent>();
  for (const ev of events) bySeq.set(ev.seq, ev);
  EV_CACHE.set(sidKey, { key, events, bySeq });
  trimCache(EV_CACHE, EV_MAX, sidKey);
  PROJ_CACHE.delete(sidKey);
  return events;
}

function eventBySeq(sid: unknown, seq: unknown): TrajEvent | null {
  const s = String(seq ?? "").trim();
  if (!/^\d+$/.test(s) || BigInt(s) <= 0n) return null;
  iterEvents(sid);
  return EV_CACHE.get(safeSid(sid))?.bySeq.get(s) ?? null;
}

export function drop(sid: unknown): void {
  const s = String(sid ?? "").trim();
  if (!s) return;
  const key = safeSid(s);
  EV_CACHE.delete(key);
  PROJ_CACHE.delete(key);
  TURN_LAST.delete(key);
  HEADER_LAST.delete(key);
  try {
    db().query("DELETE FROM trajectory_events WHERE sid=?").run(key);
  } catch {
    /* ignore */
  }
  // 旧版文件一并清理
  const base = pathOf(s);
  for (const p of [base, base + ".1", base.replace(/\.jsonl$/, ".1.jsonl")]) {
    try {
      rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function scanLastTurn(sid: unknown): number {
  let last = 0;
  for (const ev of iterEvents(sid)) {
    if (ev.type !== "turn/start") continue;
    last = Math.max(last, toInt(ev.data["turn"], 0));
  }
  return last;
}

// ---------------------------------------------------------------- 写入接口

const TURN_LAST = new Map<string, number>();

export function ensureTurn(sid: unknown): number {
  const key = safeSid(sid);
  let n = TURN_LAST.get(key);
  if (n === undefined) n = scanLastTurn(sid);
  if (n <= 0) {
    n = 1;
    TURN_LAST.set(key, n);
    append(sid, "turn/start", { turn: n });
  }
  return n;
}

export function newTurn(sid: unknown): number {
  const key = safeSid(sid);
  let n = TURN_LAST.get(key);
  if (n === undefined) n = scanLastTurn(sid);
  n += 1;
  TURN_LAST.set(key, n);
  append(sid, "turn/start", { turn: n });
  return n;
}

export function lastTurn(sid: unknown): number {
  return ensureTurn(sid);
}

export function turnEnd(sid: unknown, turn: unknown, reason = "completed"): void {
  append(sid, "turn/end", { turn: toInt(turn, 0), reason: String(reason ?? "") });
}

/** 审批请求 / 决定：进入事件账本，便于回放与事后审计。 */
export function approval(sid: unknown, turn: unknown, data: Dict): void {
  append(sid, "approval", { turn: toInt(turn, 0), ...data });
}

/** 提问请求 / 回答：进入事件账本，便于回放与事后审计。 */
export function question(sid: unknown, turn: unknown, data: Dict): void {
  append(sid, "question", { turn: toInt(turn, 0), ...data });
}

export interface UnfinishedTurn {
  turn: number;
  started_at: number;
  last_event_at: number;
}

/**
 * 只有 turn/start、没有 turn/end 的轮次：进程中断后的恢复提示用。
 * 只返回最近 20 个，按轮次升序。
 */
export function unfinishedTurns(sid: unknown): UnfinishedTurn[] {
  const open = new Map<number, { started: number; last: number }>();
  for (const ev of iterEvents(sid)) {
    const turn = toInt(ev.data["turn"], 0);
    if (turn <= 0) continue;
    if (ev.type === "turn/start") {
      open.set(turn, { started: ev.ts, last: ev.ts });
    } else if (ev.type === "turn/end") {
      open.delete(turn);
    } else {
      const cur = open.get(turn);
      if (cur) cur.last = ev.ts;
    }
  }
  return [...open.entries()]
    .map(([turn, v]) => ({ turn, started_at: v.started, last_event_at: v.last }))
    .sort((a, b) => a.turn - b.turn)
    .slice(-20);
}

export function stepStart(sid: unknown, turn: unknown, step: unknown): void {
  append(sid, "step/start", { turn: toInt(turn, 0), step: toInt(step, 0) });
}

export function stepEnd(sid: unknown, turn: unknown, step: unknown): void {
  append(sid, "step/end", { turn: toInt(turn, 0), step: toInt(step, 0) });
}

function oneLine(text: unknown, n = PART_PREVIEW): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(0, n) + "…";
}

/** 把系统提示按标题切成 [label, start, end]。 */
export function sections(textIn: unknown): Array<[string, number, number]> {
  const text = String(textIn ?? "");
  if (!text.trim()) return [];
  const marks: Array<[string, number]> = [];
  let pos = 0;
  for (const line of text.split("\n")) {
    const raw = line.replace(/\r$/, "");
    if (HEAD_RE.test(raw)) {
      const label = raw.replace(/^#+\s*/, "").trim()
        .replace(/^[【】 ]+/, "").replace(/[【】 ]+$/, "");
      marks.push([label.slice(0, 60) || "段落", pos]);
    }
    pos += line.length + 1;          // split 丢掉了换行符，手动补回
  }
  if (!marks.length) return [["提示正文", 0, text.length]];
  if (marks[0][1] > 0) marks.unshift(["前言", 0]);
  let out: Array<[string, number, number]> = [];
  for (let i = 0; i < marks.length; i += 1) {
    const [label, start] = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1][1] : text.length;
    if (end > start) out.push([label, start, end]);
  }
  if (out.length > MAX_PARTS) {
    const keep = out.slice(0, MAX_PARTS - 1);
    const rest = out.length - keep.length;
    keep.push([`其余 ${rest} 段`, keep[keep.length - 1][2], text.length]);
    out = keep;
  }
  return out;
}

/** 两版系统提示的 unified diff（按行）。 */
export function diffText(oldIn: unknown, newIn: unknown, maxChars = DIFF_MAX): string {
  const toLines = (v: unknown): string[] => String(v ?? "").split(/\r?\n/);
  const left = toLines(oldIn);
  const right = toLines(newIn);
  const a = left.slice();
  const b = right.slice();
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Array<{ op: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ op: " ", line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: "-", line: a[i] });
      i += 1;
    } else {
      ops.push({ op: "+", line: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ op: "-", line: a[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ op: "+", line: b[j] });
    j += 1;
  }
  const changed = ops
    .map((x, idx) => ({ ...x, idx }))
    .filter((x) => x.op !== " ");
  if (!changed.length) return "";
  const groups: Array<{ start: number; end: number }> = [];
  for (const c of changed) {
    const s = Math.max(0, c.idx - 2);
    const e = Math.min(ops.length, c.idx + 3);
    const last = groups[groups.length - 1];
    if (last && s <= last.end) last.end = Math.max(last.end, e);
    else groups.push({ start: s, end: e });
  }
  const out: string[] = ["--- 上一版", "+++ 当前"];
  for (const g of groups) {
    let ai = 0;
    let bi = 0;
    for (let k = 0; k < g.start; k += 1) {
      if (ops[k].op !== "+") ai += 1;
      if (ops[k].op !== "-") bi += 1;
    }
    const alen = ops.slice(g.start, g.end).filter((x) => x.op !== "+").length;
    const blen = ops.slice(g.start, g.end).filter((x) => x.op !== "-").length;
    out.push(`@@ -${ai + 1},${alen} +${bi + 1},${blen} @@`);
    for (let k = g.start; k < g.end; k += 1) out.push(ops[k].op + ops[k].line);
  }
  let text = out.join("\n");
  if (text.length > maxChars) text = text.slice(0, maxChars) + "\n…（差异已截断）";
  return text;
}

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

function sortedDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NaN";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(sortedDumps).join(", ") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v as Dict).sort()
      .map((k) => JSON.stringify(k) + ": " + sortedDumps((v as Dict)[k])).join(", ") + "}";
  }
  return JSON.stringify(v);
}

interface HeaderState {
  key: [string, string, string];
  th: string;
  sh: string;
  parts: Record<string, string>;
  from_log?: boolean;
}

const HEADER_LAST = new Map<string, HeaderState>();

function loadLastHeader(sid: unknown): HeaderState | null {
  const events = iterEvents(sid);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.type !== "request/header") continue;
    const data = ev.data;
    const h = (data["header"] as Dict | undefined) ?? {};
    const parts: Record<string, string> = {};
    for (const p of (Array.isArray(data["parts"]) ? data["parts"] as Dict[] : [])) {
      if (p && p["id"]) parts[String(p["id"])] = String(p["hash"] ?? "");
    }
    return {
      key: [String(h["systemHash"] ?? ""), String(h["toolsHash"] ?? ""), String(h["model"] ?? "")],
      th: String(h["toolsHash"] ?? ""),
      sh: String(h["systemHash"] ?? ""),
      parts,
      from_log: true,
    };
  }
  return null;
}

export interface HeaderInput {
  model?: unknown;
  provider?: unknown;
  system?: unknown;
  tools?: unknown;
  systems?: unknown;
  /** 提示词契约版本（来自 agent/prompt.ts），用于回溯行为变化。 */
  revision?: unknown;
}

/** 记录一次请求头；system / tools / model 没变就跳过。 */
export function header(sid: unknown, turn: unknown, step: unknown, input: HeaderInput = {}): void {
  try {
    const rawTools = Array.isArray(input.tools) ? input.tools : [];
    let system = String(input.system ?? "");
    if (Array.isArray(input.systems) && input.systems.length) {
      system = (input.systems as unknown[]).map((x) => {
        if (x && typeof x === "object" && !Array.isArray(x)) {
          return String((x as Dict)["text"] ?? "");
        }
        return String(x ?? "");
      }).join("\n\n");
    }
    const sh = sha1(system);
    const th = sha1(sortedDumps(rawTools));
    const key: [string, string, string] = [sh, th, String(input.model ?? "")];
    const keyStr = key.join("\u0000");
    let prev = HEADER_LAST.get(safeSid(sid)) ?? null;
    if (!prev) {
      prev = loadLastHeader(sid);
      if (prev) HEADER_LAST.set(safeSid(sid), prev);
    }
    if (prev && prev.key.join("\u0000") === keyStr) return;
    let reason: string;
    if (!prev) reason = "initial";
    else if (prev.from_log) reason = "resume";
    else reason = "change";

    const clipped = clip(system);
    const parts: Dict[] = [];
    const seen: Record<string, number> = {};
    for (const [label, start0, end0] of sections(system)) {
      if (start0 >= clipped.length) break;
      const end = Math.min(end0, clipped.length);
      const seg = clipped.slice(start0, end);
      const n = seen[label] ?? 0;
      seen[label] = n + 1;
      const pid = n === 0 ? label : `${label}#${n + 1}`;
      const h = sha1(seg);
      const old = prev?.parts[pid];
      parts.push({
        id: pid, label, chars: seg.length, hash: h, start: start0, end,
        preview: oneLine(seg), changed: !prev || old !== h,
      });
    }
    append(sid, "request/header", {
      turn: toInt(turn, 0), step: toInt(step, 0), reason,
      changedTools: Boolean(prev && prev.th !== th),
      parts,
      header: {
        model: String(input.model ?? ""), provider: String(input.provider ?? ""),
        system: clipped, tools: rawTools, systemHash: sh, toolsHash: th,
        revision: String(input.revision ?? ""),
      },
    });
    const state: HeaderState = {
      key, th, sh, parts: Object.fromEntries(parts.map((p) => [String(p["id"]), String(p["hash"])])),
    };
    HEADER_LAST.set(safeSid(sid), state);
  } catch (e) {
    console.log(`[轨迹] 请求头记录失败：${(e as Error).message}`);
  }
}

export function user(sid: unknown, turn: unknown, content: unknown, source?: Dict): void {
  append(sid, "user/message", {
    turn: toInt(turn, 0),
    content: clip(content),
    source: source && typeof source === "object" ? source : { kind: "human" },
  });
}

export function context(sid: unknown, turn: unknown, kind: unknown, content: unknown, label = ""): void {
  user(sid, turn, content, { kind: String(kind ?? "context"), label: String(label || kind || "") });
}

export function assistant(
  sid: unknown,
  turn: unknown,
  step: unknown,
  content = "",
  reasoning = "",
  usage?: Dict,
  timing?: Dict,
): void {
  append(sid, "assistant/message", {
    turn: toInt(turn, 0), step: toInt(step, 0),
    content: clip(content), reasoning: clip(reasoning),
    usage: usage && typeof usage === "object" ? usage : {},
    timing: timing && typeof timing === "object" ? timing : {},
  });
}

export interface ToolEntry {
  tool?: unknown;
  args?: unknown;
  result?: unknown;
  ok?: unknown;
  trace_id?: unknown;
  ms?: unknown;
  write?: unknown;
  error?: unknown;
  tokens?: unknown;
  /** 这次模型请求一共试了几次（含首次）。 */
  attempts?: unknown;
  /** 工具所属的模型轮次；缺省时沿用 step。 */
  round?: unknown;
}

/** 记录一次工具调用与结果；subagent 工具额外记录批次。 */
export function tool(sid: unknown, turn: unknown, step: unknown, entry: ToolEntry, full?: string): void {
  if (!entry || typeof entry !== "object") return;
  const name = String(entry.tool ?? "");
  const args = entry.args && typeof entry.args === "object" && !Array.isArray(entry.args)
    ? (entry.args as Dict) : {};
  const callId = String(entry.trace_id ?? `t_${toInt(step, 0)}_${Date.now()}`);
  let argsText = "";
  try {
    argsText = pyDumps(args);
  } catch {
    argsText = String(args);
  }
  append(sid, "tool/call", {
    turn: toInt(turn, 0), step: toInt(step, 0),
    callId, name, arguments: clip(argsText),
  });
  const text = full !== undefined ? String(full) : String(entry.result ?? "");
  const ok = entry.ok === undefined ? true : Boolean(entry.ok);
  append(sid, "tool/result", {
    turn: toInt(turn, 0), step: toInt(step, 0),
    round: toInt(entry.round ?? step, 0),
    callId, name, ok,
    result: clip(text), resultChars: text.length,
    traceId: String(entry.trace_id ?? ""),
    ms: toInt(entry.ms, 0),
    write: Boolean(entry.write),
    attempts: toInt(entry.attempts, 0),
    tokens: toInt(entry.tokens, 0),
    error: ok ? "" : String(entry.error || text.slice(0, 300)),
  });
  if (SUBAGENT_TOOLS.has(name)) {
    let batch = String(args["batch"] ?? "");
    if (!batch) {
      const m = BATCH_RE.exec(text) ?? BATCH_RE.exec(argsText);
      batch = m ? m[0] : "";
    }
    const agents = Array.isArray(args["agents"]) ? args["agents"] as unknown[] : [];
    const pipeline = Array.isArray(args["pipeline"]) ? args["pipeline"] as unknown[] : [];
    append(sid, "subagent", {
      turn: toInt(turn, 0), step: toInt(step, 0),
      callId, name, batch, agents, pipeline,
      ok, text: clip(text), tokens: toInt(entry.tokens, 0),
    });
  }
}

export function todo(sid: unknown, turn: unknown, plan: unknown): void {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return;
  append(sid, "todo/write", { turn: toInt(turn, 0), plan });
}

export function review(sid: unknown, turn: unknown, report: unknown): void {
  if (!report || typeof report !== "object" || Array.isArray(report)) return;
  append(sid, "review", { turn: toInt(turn, 0), report });
}

export function compact(sid: unknown, turn: unknown, before = 0, after = 0, chars = 0): void {
  append(sid, "compact", {
    turn: toInt(turn, 0), before: toInt(before, 0),
    after: toInt(after, 0), chars: toInt(chars, 0),
  });
}

// ---------------------------------------------------------------- 工具函数

function toInt(v: unknown, fb = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return Number.parseInt(v, 10);
  return fb;
}

function toFloat(v: unknown, fb = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function preview(text: unknown, n = 140): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(0, n) + "…";
}

function jsonDump(v: unknown): string {
  try {
    return pyDumps(v ?? null);
  } catch {
    return String(v);
  }
}

function indentDump(v: unknown, level = 0): string {
  const pad = "  ".repeat(level);
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NaN";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    const inner = v.map((x) => "  ".repeat(level + 1) + indentDump(x, level + 1));
    return "[\n" + inner.join(",\n") + "\n" + pad + "]";
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Dict);
    if (!entries.length) return "{}";
    const inner = entries.map(([k, x]) =>
      "  ".repeat(level + 1) + JSON.stringify(k) + ": " + indentDump(x, level + 1));
    return "{\n" + inner.join(",\n") + "\n" + pad + "}";
  }
  return JSON.stringify(v);
}

function toolSchema(headerIn: Dict, name: string): string {
  const tools = Array.isArray(headerIn["tools"]) ? headerIn["tools"] as unknown[] : [];
  for (const it of tools) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const fn = (it as Dict)["function"];
    if (fn && typeof fn === "object" && (fn as Dict)["name"] === name) {
      try {
        return pyDumps(it);
      } catch {
        return String(it);
      }
    }
  }
  return "";
}

function transcript(messages: unknown[]): string {
  const parts: string[] = [];
  for (const m of messages ?? []) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const msg = m as Dict;
    const role = msg["role"];
    if (role === "system") continue;
    const text = String(msg["content"] ?? "").trim();
    const tools = Array.isArray(msg["tools"]) ? msg["tools"] as unknown[] : [];
    if (role === "user" && text) parts.push("【用户/工具结果】\n" + text);
    else if (role === "assistant") {
      if (text) parts.push("【助手】\n" + text);
      for (const t of tools) {
        if (t && typeof t === "object" && !Array.isArray(t)) {
          const row = t as Dict;
          parts.push("【工具】" + String(row["tool"] ?? "?") + " "
            + preview(jsonDump(row["args"] ?? {}), 200));
        }
      }
    }
    if (parts.reduce((n, x) => n + x.length, 0) > MAX_SUB_TRANSCRIPT) {
      parts.push("…（转录已截断）");
      break;
    }
  }
  return clip(parts.join("\n\n"), MAX_SUB_TRANSCRIPT);
}

function subagentCells(batchIn: unknown, parentId: string): Dict[] {
  const batch = String(batchIn ?? "");
  if (!/^ex_[A-Za-z0-9]{4,}$/.test(batch)) return [];
  const p = resolve(DATA_DIR, "subagents", batch + ".jsonl");
  if (!existsSync(p)) return [];
  let lines: string[] = [];
  try {
    lines = readFileSync(p, "utf8").split(/\r?\n/).filter((x) => x.trim());
  } catch {
    return [];
  }
  let rec: Dict = {};
  try {
    rec = lines.length ? JSON.parse(lines[lines.length - 1]) as Dict : {};
  } catch {
    return [];
  }
  const items = (rec["items"] as Dict | undefined) ?? {};
  const out: Dict[] = [];
  for (const [key, item] of Object.entries(items).slice(0, MAX_SUBAGENTS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Dict;
    const role = String(row["role"] ?? key);
    const ask = String(row["ask"] ?? "");
    const msgs = Array.isArray(row["messages"]) ? row["messages"] as unknown[] : [];
    out.push({
      kind: "subtool",
      recordId: `${parentId}:${key}`,
      inline: true,
      text: `[${role}] ${preview(ask) || "子代理"}`,
      inputDetail: ask,
      outputDetail: transcript(msgs),
      source: { kind: "subagent", label: role },
      batch,
      subagent: true,
      messages: msgs.length,
      isError: !msgs.length,
    });
  }
  return out;
}

// ---------------------------------------------------------------- 投影

class Proj {
  sid: string;
  events: TrajEvent[];
  pos = 0;
  turns: Dict[] = [];
  byTurn = new Map<number, Dict>();
  calls = new Map<string, Dict>();
  rids = new Set<string>();
  header: Dict = {};
  headerSeq = "";
  prevSystem = "";
  no = 0;
  totalTurns = 0;
  kind: Dict = {};
  toolStats = new Map<string, Dict>();
  tokens = { prompt: 0, completion: 0, reasoning: 0, cached: 0 };
  peak = 0;
  errors = 0;
  steps = 0;
  series: unknown[][] = [];
  marks: Dict[] = [];
  started = 0;

  constructor(sid: string, events: TrajEvent[]) {
    this.sid = sid;
    this.events = events;
  }

  sync(events: TrajEvent[]): void {
    if (this.events !== events) {
      const fresh = new Proj(this.sid, events);
      Object.assign(this, fresh);
    }
    for (; this.pos < events.length; this.pos += 1) {
      try {
        this.one(events[this.pos]);
      } catch {
        /* 单条坏事件不影响整份 */
      }
    }
  }

  private turn(nIn: unknown, ts = 0): Dict {
    let n = toInt(nIn, 0);
    if (n <= 0) n = this.turns.length ? toInt(this.turns[this.turns.length - 1]["turn"], 0) + 1 : 1;
    let t = this.byTurn.get(n);
    if (!t) {
      t = {
        turn: n, start: toInt(ts, 0), end: null, reason: "",
        groups: [], _gi: -1,
        stats: {
          cells: 0, steps: 0, tools: 0, errors: 0, peakIn: 0,
          outTok: 0, inTok: 0, think: 0, cached: 0, secs: 0,
        },
      };
      this.byTurn.set(n, t);
      this.turns.push(t);
      this.totalTurns = this.turns.length;
      if (ts && !this.started) this.started = toInt(ts, 0);
    } else if (ts && !t["start"]) {
      t["start"] = toInt(ts, 0);
    }
    return t;
  }

  private group(t: Dict, title: string, step = 0): Dict {
    const gi = toInt(t["_gi"], -1);
    const groups = t["groups"] as Dict[];
    if (gi >= 0 && gi < groups.length && groups[gi]["title"] === title) {
      if (step) groups[gi]["step"] = step;
      return groups[gi];
    }
    for (let j = groups.length - 1; j >= 0; j -= 1) {
      if (groups[j]["title"] === title) {
        t["_gi"] = j;
        if (step) groups[j]["step"] = step;
        return groups[j];
      }
    }
    const g: Dict = { title, step: toInt(step, 0), cells: [] };
    groups.push(g);
    t["_gi"] = groups.length - 1;
    return g;
  }

  private cell(t: Dict, title: string, step: number, cell: Dict, ts = 0): Dict {
    const rid = String(cell["recordId"] ?? "");
    if (rid && this.rids.has(rid)) return cell;   // 子代理可能被展开两次
    this.no += 1;
    cell["index"] = this.no;
    if (!rid) cell["recordId"] = `c_${this.no}`;
    else this.rids.add(rid);
    if (ts && !cell["startedAt"]) cell["startedAt"] = toInt(ts, 0);
    (this.group(t, title, step)["cells"] as Dict[]).push(cell);
    const kind = String(cell["kind"] ?? "?");
    this.kind[kind] = toInt(this.kind[kind], 0) + 1;
    const st = t["stats"] as Dict;
    st["cells"] = toInt(st["cells"], 0) + 1;
    if (cell["isError"]) {
      st["errors"] = toInt(st["errors"], 0) + 1;
      this.errors += 1;
    }
    if (kind === "tool" || kind === "subtool") {
      st["tools"] = toInt(st["tools"], 0) + 1;
      const name = String(cell["toolName"] ?? "");
      if (kind === "tool" && name) {
        let d = this.toolStats.get(name);
        if (!d) {
          d = { name, count: 0, errors: 0, ms: 0, chars: 0 };
          this.toolStats.set(name, d);
        }
        d["count"] = toInt(d["count"], 0) + 1;
      }
    }
    const pin = toInt(cell["input"], 0);
    if (pin) {
      if (pin > this.peak) this.peak = pin;
      if (pin > toInt(st["peakIn"], 0)) st["peakIn"] = pin;
      st["inTok"] = toInt(st["inTok"], 0) + pin;
      this.tokens.prompt += pin;
    }
    if (cell["output"]) {
      st["outTok"] = toInt(st["outTok"], 0) + toInt(cell["output"], 0);
      this.tokens.completion += toInt(cell["output"], 0);
    }
    if (cell["think"]) {
      st["think"] = toInt(st["think"], 0) + toInt(cell["think"], 0);
      this.tokens.reasoning += toInt(cell["think"], 0);
    }
    if (cell["cacheRead"]) {
      st["cached"] = toInt(st["cached"], 0) + toInt(cell["cacheRead"], 0);
      this.tokens.cached += toInt(cell["cacheRead"], 0);
    }
    if (cell["timeSeconds"]) st["secs"] = toFloat(st["secs"], 0) + toFloat(cell["timeSeconds"], 0);
    if (kind === "message") {
      this.series.push([
        toInt(t["turn"], 0), this.no, pin,
        toInt(cell["output"], 0),
        toInt(cell["cacheRead"], 0),
        toInt(cell["ttftMs"], 0),
        Math.round(toFloat(cell["timeSeconds"], 0) * 100) / 100,
      ]);
    }
    return cell;
  }

  private one(ev: TrajEvent): void {
    const typ = ev.type;
    const data = ev.data ?? {};
    const ts = toInt(ev.ts, 0);
    switch (typ) {
      case "turn/start":
        this.turn(data["turn"], ts);
        return;
      case "turn/end": {
        const t = this.turn(data["turn"], ts);
        t["end"] = ts;
        t["reason"] = String(data["reason"] ?? "");
        if (["error", "failed", "aborted"].includes(String(t["reason"]))) {
          this.marks.push({ type: "error", turn: t["turn"], at: ts, label: t["reason"] });
        }
        return;
      }
      case "step/start": {
        const t = this.turn(data["turn"], ts);
        this.steps += 1;
        (t["stats"] as Dict)["steps"] = toInt((t["stats"] as Dict)["steps"], 0) + 1;
        return;
      }
      case "request/header":
        this.headerEvent(data, ts, ev.seq);
        return;
      case "user/message":
        this.userEvent(data, ts, ev.seq);
        return;
      case "assistant/message":
        this.assistantEvent(data, ts, ev.seq);
        return;
      case "tool/call":
        this.toolCall(data, ts, ev.seq);
        return;
      case "tool/result":
        this.toolResult(data, ts, ev.seq);
        return;
      case "subagent": {
        const t = this.turn(data["turn"], ts);
        const step = toInt(data["step"], 0);
        const title = step ? `第 ${step} 步` : "第 1 步";
        const callId = String(data["callId"] ?? "");
        const batch = String(data["batch"] ?? "");
        if (this.calls.get(callId) !== undefined && batch) {
          for (const child of subagentCells(batch, callId)) this.cell(t, title, step, child, ts);
        }
        return;
      }
      case "todo/write": {
        const t = this.turn(data["turn"], ts);
        const plan = data["plan"] && typeof data["plan"] === "object" && !Array.isArray(data["plan"])
          ? data["plan"] as Dict : {};
        const steps = Array.isArray(plan["steps"]) ? plan["steps"] as unknown[] : [];
        const done = steps.filter((s) => s && typeof s === "object"
          && (s as Dict)["status"] === "done").length;
        this.cell(t, this.title(t), 0, {
          kind: "context",
          text: `计划 v${plan["revision"] ?? 1} · ${steps.length} 步 · ${done} 完成`,
          refs: { in: ev.seq }, source: { kind: "plan", label: "计划" },
          sizes: { input: jsonDump(plan).length },
        }, ts);
        this.marks.push({
          type: "plan", turn: toInt(t["turn"], 0), at: ts,
          rev: plan["revision"] ?? 1, done, total: steps.length,
        });
        return;
      }
      case "review": {
        const t = this.turn(data["turn"], ts);
        const rep = data["report"] && typeof data["report"] === "object"
          && !Array.isArray(data["report"]) ? data["report"] as Dict : {};
        const verdict = String(rep["verdict"] ?? "");
        this.cell(t, this.title(t), 0, {
          kind: "review",
          text: `验收 ${verdict || "—"}`,
          refs: { in: ev.seq }, source: { kind: "review", label: "验收" },
          isError: ["fail", "failed", "reject"].includes(verdict),
          sizes: { input: jsonDump(rep).length },
        }, ts);
        this.marks.push({ type: "review", turn: toInt(t["turn"], 0), at: ts, verdict });
        return;
      }
      case "compact": {
        const t = this.turn(data["turn"], ts);
        this.cell(t, "输入", 0, {
          kind: "compacted",
          text: `压缩历史：${data["before"] ?? 0} → ${data["after"] ?? 0} 条，摘要 ${data["chars"] ?? 0} 字`,
          refs: { in: ev.seq },
        }, ts);
        this.marks.push({ type: "compact", turn: toInt(t["turn"], 0), at: ts });
        return;
      }
      default:
    }
  }

  private title(t: Dict): string {
    const gs = t["groups"] as Dict[];
    if (gs.length && gs[gs.length - 1]["step"]) return `第 ${gs[gs.length - 1]["step"]} 步`;
    return gs.length ? "第 1 步" : "输入";
  }

  private headerEvent(data: Dict, ts: number, seq: string): void {
    const t = this.turn(data["turn"], ts);
    this.header = (data["header"] as Dict | undefined) ?? {};
    this.headerSeq = seq;
    const step = toInt(data["step"], 0);
    const title = step ? `第 ${step} 步` : "输入";
    const system = String(this.header["system"] ?? "");
    const tools = Array.isArray(this.header["tools"]) ? this.header["tools"] as unknown[] : [];
    const parts = Array.isArray(data["parts"]) ? data["parts"] as Dict[] : [];
    const reason = String(data["reason"] ?? "");
    const changed = parts.filter((p) => p["changed"]).map((p) => String(p["label"] ?? ""));
    let text: string;
    if (reason === "initial") text = `初始系统提示 · ${system.length} 字 · 工具 ${tools.length} 个`;
    else if (reason === "resume") text = `系统提示（进程重启后恢复） · ${system.length} 字 · 工具 ${tools.length} 个`;
    else if (reason === "change") {
      const bits: string[] = [];
      if (changed.length) bits.push(changed.slice(0, 3).join("、") + (changed.length > 3 ? "…" : ""));
      if (data["changedTools"]) bits.push("工具");
      text = `系统提示更新：${bits.join("、") || "内容"} · 工具 ${tools.length} 个`;
    } else text = `系统提示 · ${system.length} 字 · 工具 ${tools.length} 个`;
    let schemaLen = 0;
    try {
      schemaLen = jsonDump(tools).length;
    } catch {
      schemaLen = 0;
    }
    const cell: Dict = {
      kind: "system", recordId: `sys_${t["turn"]}_${step}`,
      text, refs: { sys: seq },
      sizes: { input: system.length, schema: schemaLen },
      parts: parts.map((p) => ({
        id: String(p["id"] ?? ""),
        label: String(p["label"] ?? ""),
        chars: toInt(p["chars"], 0),
        changed: Boolean(p["changed"]),
        recordId: `part_${t["turn"]}_${step}_${p["id"]}`,
      })),
      systemReason: reason,
      model: String(this.header["model"] ?? ""),
      provider: String(this.header["provider"] ?? ""),
      toolCount: tools.length,
      startedAt: ts,
    };
    if (this.prevSystem && this.prevSystem !== system) {
      cell["diff"] = [this.prevSystem.length, system.length];
    }
    this.cell(t, title, step, cell, ts);
    for (const p of parts) {
      const start = toInt(p["start"], 0);
      const end = toInt(p["end"], 0);
      const seg = 0 <= start && start < end && end <= system.length ? system.slice(start, end) : "";
      if (!seg) continue;
      const tag = reason === "change" && p["changed"] ? "（变化）" : "";
      this.cell(t, title, step, {
        kind: "context",
        recordId: `part_${t["turn"]}_${step}_${p["id"]}`,
        text: `${tag}${p["label"] || "段落"} · ${seg.length} 字`,
        refs: { part: seq }, seg: [start, end],
        sizes: { input: seg.length },
        source: {
          kind: "prompt_part",
          label: String(p["label"] ?? ""),
          part: String(p["id"] ?? ""),
          changed: Boolean(p["changed"]),
        },
      }, ts);
    }
    this.prevSystem = system;
  }

  private userEvent(data: Dict, ts: number, seq: string): void {
    const t = this.turn(data["turn"], ts);
    const src = data["source"] && typeof data["source"] === "object"
      && !Array.isArray(data["source"]) ? data["source"] as Dict : {};
    const kind = String(src["kind"] ?? "human");
    const content = String(data["content"] ?? "");
    const label = String(src["label"] ?? kind);
    if (kind === "human") {
      this.cell(t, "输入", 0, {
        kind: "user", text: preview(content) || "（空消息）",
        refs: { in: seq }, opensTurn: true, source: src,
        sizes: { input: content.length },
      }, ts);
    } else {
      this.cell(t, "输入", 0, {
        kind: "context", text: `[${label}] ${preview(content)}`,
        refs: { in: seq }, source: src,
        sizes: { input: content.length },
      }, ts);
    }
  }

  private assistantEvent(data: Dict, ts: number, seq: string): void {
    const t = this.turn(data["turn"], ts);
    const step = toInt(data["step"], 0);
    const title = step ? `第 ${step} 步` : "第 1 步";
    const content = String(data["content"] ?? "");
    const reasoning = String(data["reasoning"] ?? "");
    const usage = data["usage"] && typeof data["usage"] === "object"
      && !Array.isArray(data["usage"]) ? data["usage"] as Dict : {};
    const timing = data["timing"] && typeof data["timing"] === "object"
      && !Array.isArray(data["timing"]) ? data["timing"] as Dict : {};
    const start = timing["start"];
    const first = timing["first"];
    const end = timing["end"];
    let dur: number | null = null;
    if (isNum(start) && isNum(end)) dur = Math.max(0, end - start);
    let ttft: number | null = isNum(timing["first_ms"]) ? timing["first_ms"] as number : null;
    if (ttft === null && isNum(start) && isNum(first)) {
      ttft = Math.max(0, (first - start) * 1000);
    }
    const started = isNum(start) ? Math.round(start * 1000) : ts;
    const ended = isNum(end) ? Math.round(end * 1000) : 0;
    if (reasoning) {
      this.cell(t, title, step, {
        kind: "reasoning", text: preview(reasoning),
        refs: { out: seq }, sizes: { output: reasoning.length },
        startedAt: started, endAt: ended,
      }, ts);
    }
    const outTok = toInt(usage["completion_tokens"], 0);
    let speed: number | null = null;
    if (isNum(dur) && dur > 0 && outTok) speed = Math.round((outTok / dur) * 10) / 10;
    const details = (usage["prompt_tokens_details"] as Dict | undefined) ?? {};
    const cdetails = (usage["completion_tokens_details"] as Dict | undefined) ?? {};
    const think = toInt(cdetails["reasoning_tokens"], 0) || toInt(usage["reasoning_tokens"], 0);
    this.cell(t, title, step, {
      kind: "message",
      text: preview(content) || (reasoning ? "（只有思考）" : "（无正文）"),
      refs: { out: seq },
      input: toInt(usage["prompt_tokens"], 0),
      output: outTok, think,
      cacheRead: toInt(details["cached_tokens"], 0),
      cacheWrite: toInt(details["cache_write_tokens"], 0) || toInt(details["cache_creation_tokens"], 0),
      decodeTps: speed, timeSeconds: dur, ttftMs: ttft,
      sizes: { output: content.length, thinking: reasoning.length },
      startedAt: started, endAt: ended,
    }, ts);
  }

  private toolCall(data: Dict, ts: number, seq: string): void {
    const t = this.turn(data["turn"], ts);
    const step = toInt(data["step"], 0);
    const title = step ? `第 ${step} 步` : "第 1 步";
    const name = String(data["name"] ?? "");
    const callId = String(data["callId"] ?? "");
    const args = String(data["arguments"] ?? "");
    const cell: Dict = {
      kind: "tool", recordId: callId,
      text: `${name}(${preview(args, 90)})`,
      refs: { in: seq }, callId, toolName: name,
      schemaRef: this.headerSeq || "",
      subagent: SUBAGENT_TOOLS.has(name),
      sizes: { input: args.length },
      search: args.slice(0, 300),
    };
    this.cell(t, title, step, cell, ts);
    if (callId) this.calls.set(callId, cell);
  }

  private toolResult(data: Dict, ts: number, seq: string): void {
    const t = this.turn(data["turn"], ts);
    const step = toInt(data["step"], 0);
    const title = step ? `第 ${step} 步` : "第 1 步";
    const callId = String(data["callId"] ?? "");
    let cell = this.calls.get(callId);
    if (cell === undefined) {
      const name = String(data["name"] ?? "");
      cell = {
        kind: "tool", recordId: callId, text: name,
        callId, toolName: name,
        schemaRef: this.headerSeq || "",
        subagent: SUBAGENT_TOOLS.has(name), sizes: {},
      };
      this.cell(t, title, step, cell, ts);
      this.calls.set(callId, cell);
    }
    const text = String(data["result"] ?? "");
    const ok = data["ok"] === undefined ? true : Boolean(data["ok"]);
    const wasError = Boolean(cell["isError"]);
    Object.assign(cell, {
      isError: !ok,
      traceId: String(data["traceId"] ?? ""),
      resultChars: toInt(data["resultChars"], 0),
      write: Boolean(data["write"]),
      timeSeconds: data["ms"] !== undefined && data["ms"] !== null
        ? toInt(data["ms"], 0) / 1000 : null,
      errorText: String(data["error"] ?? "").slice(0, 300),
      endAt: ts || null,
      sizes: {
        ...((cell["sizes"] as Dict | undefined) ?? {}),
        output: toInt(data["resultChars"], text.length),
      },
    });
    const refs = { ...((cell["refs"] as Dict | undefined) ?? {}) };
    refs["out"] = seq;
    cell["refs"] = refs;
    if (!ok && !wasError) {
      (t["stats"] as Dict)["errors"] = toInt((t["stats"] as Dict)["errors"], 0) + 1;
      this.errors += 1;
    }
    const name = String(cell["toolName"] ?? data["name"] ?? "");
    const d = this.toolStats.get(name);
    if (d) {
      d["ms"] = toInt(d["ms"], 0) + toInt(data["ms"], 0);
      d["chars"] = toInt(d["chars"], 0) + toInt(data["resultChars"], 0);
      if (!ok) d["errors"] = toInt(d["errors"], 0) + 1;
    }
    if (cell["timeSeconds"]) {
      (t["stats"] as Dict)["secs"] =
        toFloat((t["stats"] as Dict)["secs"], 0) + toFloat(cell["timeSeconds"], 0);
    }
    if (SUBAGENT_TOOLS.has(name)) {
      const batch = String(data["batch"] ?? "");
      for (const child of subagentCells(batch, callId)) this.cell(t, title, step, child, ts);
    }
  }

  render(before?: unknown, limitTurns = 30, source = "events"): Dict {
    let turns = this.turns;
    const total = turns.length;
    if (before) {
      const b = toInt(before, 0);
      if (b) turns = turns.filter((t) => toInt(t["turn"], 0) < b);
    }
    let hasMore = false;
    const lim = toInt(limitTurns, 30);
    if (lim > 0 && turns.length > lim) {
      hasMore = true;
      turns = turns.slice(-lim);
    }
    const out: Dict[] = [];
    for (const t of turns) {
      const st: Dict = { ...(t["stats"] as Dict) };
      const start = toInt(t["start"], 0);
      const end = t["end"] as number | null;
      if (start && end && end > start) st["durMs"] = toInt(end - start, 0);
      else st["durMs"] = Math.round(toFloat(st["secs"], 0) * 1000);
      const item: Dict = {};
      for (const [k, v] of Object.entries(t)) {
        if (!k.startsWith("_")) item[k] = v;
      }
      item["stats"] = st;
      out.push(item);
    }
    const tools = [...this.toolStats.values()].sort((a, b) => toInt(b["count"]) - toInt(a["count"]))
      .slice(0, 40);
    for (const d of tools) d["avgMs"] = toInt(d["count"]) ? Math.trunc(toInt(d["ms"]) / toInt(d["count"])) : 0;
    return {
      sid: this.sid, source, turns: out,
      stats: {
        cells: this.no, turns: this.totalTurns, steps: this.steps,
        tools: [...this.toolStats.values()].reduce((n, d) => n + toInt(d["count"]), 0),
        by_kind: { ...this.kind }, errors: this.errors,
        tokens: { ...this.tokens }, peakContext: this.peak,
        startedAt: this.started,
      },
      tools, series: thin(this.series.slice(-2000)),
      marks: this.marks.slice(-200), has_more: hasMore, total_turns: total,
    };
  }

  turnIndex(before?: unknown, limit = 500): Dict {
    let turns = this.turns;
    const total = turns.length;
    if (before) {
      const b = toInt(before, 0);
      if (b) turns = turns.filter((t) => toInt(t["turn"], 0) < b);
    }
    let hasMore = false;
    let lim = toInt(limit, 500);
    if (lim < 0) lim = 0;
    if (lim && turns.length > lim) {
      hasMore = true;
      turns = turns.slice(-lim);
    }
    const out: Dict[] = [];
    for (const t of turns) {
      const st: Dict = { ...((t["stats"] as Dict) ?? {}) };
      let writes = 0;
      let subagents = 0;
      let reviews = 0;
      let title = "";
      for (const g of (t["groups"] as Dict[]) ?? []) {
        for (const c of (g["cells"] as Dict[]) ?? []) {
          if (c["write"]) writes += 1;
          if (c["kind"] === "subtool") subagents += 1;
          if (c["kind"] === "review") reviews += 1;
          if (!title && c["kind"] === "user") title = String(c["text"] ?? "").slice(0, 80);
        }
      }
      const start = toInt(t["start"], 0);
      const end = t["end"] as number | null;
      let dur: number;
      if (start && end && end > start) dur = toInt(end - start);
      else dur = Math.round(toFloat(st["secs"], 0) * 1000);
      Object.assign(st, { writes, subagents, reviews });
      out.push({
        turn: toInt(t["turn"], 0), start, end,
        durMs: dur, reason: String(t["reason"] ?? ""),
        title: title || `Turn ${toInt(t["turn"], 0)}`,
        stats: st,
        flags: {
          errors: Boolean(st["errors"]), writes: Boolean(writes),
          subagent: Boolean(subagents), review: Boolean(reviews),
        },
      });
    }
    return { sid: this.sid, turns: out, total, has_more: hasMore };
  }
}

function thin(series: unknown[][], limit = 480): unknown[][] {
  const n = series.length;
  if (n <= limit) return series;
  const step = Math.max(1, Math.trunc(n / (limit - 1)));
  const out = series.filter((_x, i) => i % step === 0).slice(0, limit - 1);
  out.push(series[series.length - 1]);
  return out;
}

function projFor(sid: unknown): Proj | null {
  const events = iterEvents(sid);
  if (!events.length) {
    PROJ_CACHE.delete(safeSid(sid));
    return null;
  }
  const key = safeSid(sid);
  let item = PROJ_CACHE.get(key);
  if (!item) {
    item = { proj: new Proj(key, events) };
    PROJ_CACHE.set(key, item);
    trimCache(PROJ_CACHE, PROJ_MAX, key);
  }
  item.proj.sync(events);
  return item.proj;
}

// ---------------------------------------------------------------- 会话回退

function finalize(sid: string, turnsIn: Dict[], before: unknown, limitTurns: unknown, source: string): Dict {
  let turns = turnsIn;
  const totalTurns = turns.length;
  if (before) {
    const b = toInt(before, 0);
    if (b) turns = turns.filter((t) => toInt(t["turn"], 0) < b);
  }
  let hasMore = false;
  const lim = toInt(limitTurns, 30);
  if (lim > 0 && turns.length > lim) {
    hasMore = true;
    turns = turns.slice(-lim);
  }
  const counts: Dict = {};
  const tools = new Map<string, Dict>();
  const series: unknown[][] = [];
  const marks: Dict[] = [];
  const tokens = { prompt: 0, completion: 0, reasoning: 0, cached: 0 };
  let errors = 0;
  let steps = 0;
  let peak = 0;
  let idx = 1;
  for (const t of turns) {
    const st: Dict = {
      cells: 0, steps: 0, tools: 0, errors: 0, peakIn: 0,
      outTok: 0, inTok: 0, think: 0, cached: 0, secs: 0,
    };
    t["_gi"] = null;
    for (const g of (t["groups"] as Dict[]) ?? []) {
      if (g["step"]) {
        steps += 1;
        st["steps"] = toInt(st["steps"], 0) + 1;
      }
      for (const c of (g["cells"] as Dict[]) ?? []) {
        c["index"] = idx;
        c["inline"] = true;          // 回退投影自带全文，前端不再按 refs 取
        idx += 1;
        const kind = String(c["kind"] ?? "?");
        counts[kind] = toInt(counts[kind], 0) + 1;
        st["cells"] = toInt(st["cells"], 0) + 1;
        if (c["isError"]) {
          errors += 1;
          st["errors"] = toInt(st["errors"], 0) + 1;
        }
        if (kind === "tool" || kind === "subtool") {
          st["tools"] = toInt(st["tools"], 0) + 1;
          const name = String(c["toolName"] ?? "");
          if (kind === "tool" && name) {
            let d = tools.get(name);
            if (!d) {
              d = { name, count: 0, errors: 0, ms: 0, chars: 0 };
              tools.set(name, d);
            }
            d["count"] = toInt(d["count"], 0) + 1;
            d["ms"] = toInt(d["ms"], 0) + Math.trunc(toFloat(c["timeSeconds"], 0) * 1000);
            d["chars"] = toInt(d["chars"], 0) + toInt(c["resultChars"], 0);
            if (c["isError"]) d["errors"] = toInt(d["errors"], 0) + 1;
          }
        }
        const pin = toInt(c["input"], 0);
        if (pin > peak) peak = pin;
        if (pin > toInt(st["peakIn"], 0)) st["peakIn"] = pin;
        st["inTok"] = toInt(st["inTok"], 0) + pin;
        st["outTok"] = toInt(st["outTok"], 0) + toInt(c["output"], 0);
        st["think"] = toInt(st["think"], 0) + toInt(c["think"], 0);
        st["cached"] = toInt(st["cached"], 0) + toInt(c["cacheRead"], 0);
        st["secs"] = toFloat(st["secs"], 0) + toFloat(c["timeSeconds"], 0);
        if (kind === "message") {
          series.push([
            toInt(t["turn"], 0), idx, pin,
            toInt(c["output"], 0),
            toInt(c["cacheRead"], 0),
            toInt(c["ttftMs"], 0),
            Math.round(toFloat(c["timeSeconds"], 0) * 100) / 100,
          ]);
        }
        if (kind === "compacted") {
          marks.push({ type: "compact", turn: toInt(t["turn"], 0), at: toInt(c["startedAt"], 0) });
        }
      }
    }
    delete t["_gi"];
    t["stats"] = st;
  }
  for (const t of turns) {
    for (const g of (t["groups"] as Dict[]) ?? []) {
      for (const c of (g["cells"] as Dict[]) ?? []) {
        tokens.prompt += toInt(c["input"], 0);
        tokens.completion += toInt(c["output"], 0);
        tokens.reasoning += toInt(c["think"], 0);
        tokens.cached += toInt(c["cacheRead"], 0);
      }
    }
  }
  const toolValues = [...tools.values()].sort((a, b) => toInt(b["count"]) - toInt(a["count"])).slice(0, 40);
  return {
    sid, source, turns,
    stats: {
      cells: idx - 1, turns: totalTurns, steps,
      tools: toolValues.reduce((n, d) => n + toInt(d["count"]), 0),
      by_kind: counts, errors, tokens, peakContext: peak,
    },
    tools: toolValues,
    series: thin(series), marks,
    has_more: hasMore, total_turns: totalTurns,
  };
}

function toolCellFromEntry(entry: Dict): Dict {
  const text = String(entry["result"] ?? "");
  const name = String(entry["tool"] ?? "?");
  let args = "";
  try {
    args = jsonDump(entry["args"] ?? {});
  } catch {
    args = String(entry["args"] ?? "");
  }
  return {
    kind: "tool", recordId: String(entry["trace_id"] ?? ""),
    text: `${name}(${preview(args, 80)})`,
    inputDetail: args, outputDetail: text, result: text,
    traceId: String(entry["trace_id"] ?? ""),
    callId: String(entry["trace_id"] ?? ""),
    toolName: name, subagent: SUBAGENT_TOOLS.has(name),
    isError: !(entry["ok"] === undefined ? true : Boolean(entry["ok"])),
    timeSeconds: entry["ms"] !== undefined && entry["ms"] !== null
      ? toInt(entry["ms"], 0) / 1000 : null,
  };
}

function buildFromSession(sid: string, before: unknown, limitTurns: unknown): Dict {
  let s: Dict | null = null;
  try {
    s = findSession(loadSessions(false), sid) as Dict | null;
  } catch {
    s = null;
  }
  if (!s) return finalize(sid, [], before, limitTurns, "session");
  const turns: Dict[] = [];
  let cur: Dict | null = null;
  const ensure = (): Dict => {
    if (!cur) {
      cur = {
        turn: turns.length + 1, start: 0, end: null, reason: "",
        groups: [
          { title: "输入", description: "", cells: [] },
          { title: "第 1 步", description: "", cells: [] },
        ],
        _g: null,
      };
      turns.push(cur);
    }
    return cur;
  };
  const add = (t: Dict, title: string, cell: Dict): void => {
    const groups = t["groups"] as Dict[];
    let g = groups.find((x) => x["title"] === title);
    if (!g) {
      g = { title, description: "", cells: [] };
      groups.push(g);
    }
    (g["cells"] as Dict[]).push(cell);
  };
  for (const m of (Array.isArray(s["messages"]) ? s["messages"] as unknown[] : [])) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const msg = m as Dict;
    const role = msg["role"];
    if (role === "user") {
      const text = String(msg["content"] ?? "");
      if (text.startsWith(TOOL_MSG_PREFIX)) continue;
      cur = null;
      const t = ensure();
      add(t, "输入", {
        kind: "user", text: preview(text) || "（空消息）",
        inputDetail: text, opensTurn: true, source: { kind: "human" },
      });
      continue;
    }
    if (role !== "assistant") continue;
    const t = ensure();
    const tools = Array.isArray(msg["tools"]) ? msg["tools"] as unknown[] : [];
    const usage = msg["usage"] && typeof msg["usage"] === "object"
      && !Array.isArray(msg["usage"]) ? msg["usage"] as Dict : {};
    const timing = msg["timing"] && typeof msg["timing"] === "object"
      && !Array.isArray(msg["timing"]) ? msg["timing"] as Dict : {};
    const base = {
      input: toInt(usage["prompt_tokens"], 0),
      output: toInt(usage["completion_tokens"], 0),
      think: toInt(usage["reasoning_tokens"], 0),
    };
    const blocks = Array.isArray(msg["blocks"]) ? msg["blocks"] as unknown[] : [];
    if (blocks.length) {
      for (const b of blocks) {
        if (!b || typeof b !== "object" || Array.isArray(b)) continue;
        const row = b as Dict;
        const kind = row["kind"];
        if (kind === "reasoning" && row["text"]) {
          add(t, "第 1 步", {
            kind: "reasoning", text: preview(row["text"]),
            thinkingDetail: String(row["text"]),
          });
        } else if (kind === "tool") {
          const idx = toInt(row["i"], 0);
          if (idx >= 0 && idx < tools.length && tools[idx] && typeof tools[idx] === "object") {
            add(t, "第 1 步", toolCellFromEntry(tools[idx] as Dict));
          }
        } else {
          add(t, "第 1 步", {
            kind: "message",
            text: preview(msg["content"]) || "（正文）",
            outputDetail: String(msg["content"] ?? ""),
            ...base,
          });
        }
      }
    } else {
      if (msg["reasoning"]) {
        add(t, "第 1 步", {
          kind: "reasoning", text: preview(msg["reasoning"]),
          thinkingDetail: String(msg["reasoning"]),
        });
      }
      for (const e of tools) {
        if (e && typeof e === "object" && !Array.isArray(e)) add(t, "第 1 步", toolCellFromEntry(e as Dict));
      }
      if (msg["content"]) {
        add(t, "第 1 步", {
          kind: "message", text: preview(msg["content"]),
          outputDetail: String(msg["content"] ?? ""),
          ...base,
        });
      }
    }
    const end = timing["total_ms"];
    if (isNum(end)) t["end"] = toInt(end, 0);
  }
  return finalize(sid, turns, before, limitTurns, "session");
}

// ---------------------------------------------------------------- 公开读接口

/** 把轨迹事件投影成 turn -> group -> cell（轻量，详情按需取）。 */
export function build(sidIn: unknown, before?: unknown, limitTurns = 30): Dict {
  const sid = safeSid(sidIn);
  const p = projFor(sid);
  if (!p) return buildFromSession(sid, before, limitTurns);
  return p.render(before, limitTurns);
}

/** 全量轮次摘要：只读导航，不返回 cells。 */
export function turnIndex(sidIn: unknown, before?: unknown, limit = 500): Dict {
  const sid = safeSid(sidIn);
  const p = projFor(sid);
  if (!p) return { sid, turns: [], total: 0, has_more: false };
  return p.turnIndex(before, limit);
}

function snippet(text: string, ql: string, width = 100): string {
  const i = text.toLowerCase().indexOf(ql);
  if (i < 0) return text.slice(0, width).replace(/\n/g, " ");
  const a = Math.max(0, i - 40);
  const b = Math.min(text.length, i + ql.length + 70);
  return (a ? "…" : "") + text.slice(a, b).replace(/\n/g, " ") + (b < text.length ? "…" : "");
}

function searchScan(
  sid: string,
  q: string,
  kindsIn?: unknown,
  tool = "",
  errors = false,
  writes = false,
  subagent = false,
): Dict[] {
  const ql = q.toLowerCase();
  const events = iterEvents(sid);
  const p = projFor(sid);
  const seqCells = new Map<number, Dict[]>();
  if (p) {
    for (const t of p.turns) {
      for (const g of (t["groups"] as Dict[]) ?? []) {
        for (const c of (g["cells"] as Dict[]) ?? []) {
          for (const v of Object.values((c["refs"] as Dict) ?? {})) {
            const n = toInt(v, 0);
            if (!n) continue;
            const list = seqCells.get(n) ?? [];
            list.push(c);
            seqCells.set(n, list);
          }
        }
      }
    }
  }
  const kinds = new Set((Array.isArray(kindsIn) ? kindsIn as unknown[] : []).map(String));
  const hits: Dict[] = [];
  for (const ev of events) {
    const typ = ev.type;
    const data = ev.data ?? {};
    const turn = toInt(data["turn"], 0);
    if (turn <= 0) continue;
    const step = toInt(data["step"], 0);
    const seq = toInt(ev.seq, 0);
    let name = "";
    const items: Array<[string, string, boolean]> = [];
    if (typ === "user/message") {
      const src = data["source"] && typeof data["source"] === "object"
        && !Array.isArray(data["source"]) ? data["source"] as Dict : {};
      items.push([String(src["kind"] ?? "") === "human" ? "user" : "context",
        String(data["content"] ?? ""), true]);
    } else if (typ === "assistant/message") {
      items.push(["message", String(data["content"] ?? ""), true]);
      items.push(["reasoning", String(data["reasoning"] ?? ""), true]);
    } else if (typ === "tool/call") {
      name = String(data["name"] ?? "");
      items.push(["tool", name + "\n" + String(data["arguments"] ?? ""), true]);
    } else if (typ === "tool/result") {
      name = String(data["name"] ?? "");
      items.push(["tool", name + "\n" + String(data["result"] ?? ""),
        data["ok"] === undefined ? true : Boolean(data["ok"])]);
    } else if (typ === "review") {
      const rep = data["report"] && typeof data["report"] === "object"
        && !Array.isArray(data["report"]) ? data["report"] as Dict : {};
      const verdict = String(rep["verdict"] ?? "");
      items.push(["review", jsonDump(rep), !["fail", "failed", "reject"].includes(verdict)]);
    } else if (typ === "todo/write") {
      items.push(["context", jsonDump(data["plan"] ?? {}), true]);
    } else if (typ === "compact") {
      items.push(["compacted",
        `压缩历史：${data["before"] ?? 0} → ${data["after"] ?? 0} 条，摘要 ${data["chars"] ?? 0} 字`,
        true]);
    } else continue;
    if (writes && typ !== "tool/result") continue;
    if (subagent && !(typ === "tool/result" && SUBAGENT_TOOLS.has(name))) continue;
    for (const [kind, text, ok] of items) {
      if (!text) continue;
      if (kinds.size && !kinds.has(kind)) continue;
      if (tool && !name.toLowerCase().includes(tool.toLowerCase())) continue;
      if (errors && ok) continue;
      if (typ === "tool/result" && writes && !data["write"]) continue;
      if (!text.toLowerCase().includes(ql)) continue;
      let rid = "";
      for (const c of seqCells.get(seq) ?? []) {
        if (c["kind"] === kind) {
          rid = String(c["recordId"] ?? "");
          break;
        }
      }
      hits.push({ turn, step, seq, kind, tool: name, recordId: rid, snippet: snippet(text, ql) });
    }
  }
  const seen = new Set<string>();
  const out: Dict[] = [];
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const h = hits[i];
    const key = `${h["turn"]}\u0000${h["seq"]}\u0000${h["kind"]}\u0000${h["tool"]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

/** 全量轨迹搜索：扫事件账本，返回可跳转的命中。 */
export function search(
  sidIn: unknown,
  qIn = "",
  kinds?: unknown,
  tool = "",
  errors = false,
  writes = false,
  subagent = false,
  limit = 50,
  offset = 0,
): Dict {
  const sid = safeSid(sidIn);
  const q = String(qIn ?? "").trim();
  if (!q) return { ok: true, hits: [], total: 0, has_more: false };
  const rev = revision(sid);
  const key = JSON.stringify({
    sid, rev, q: q.toLowerCase(),
    kinds: (Array.isArray(kinds) ? kinds as unknown[] : []).map(String).sort(),
    tool: String(tool ?? ""), errors: Boolean(errors), writes: Boolean(writes),
    subagent: Boolean(subagent),
  });
  let cached = SEARCH_CACHE.get(key);
  if (cached === undefined) {
    cached = searchScan(sid, q, kinds, tool, errors, writes, subagent);
    SEARCH_CACHE.set(key, cached);
    while (SEARCH_CACHE.size > 8) {
      const first = SEARCH_CACHE.keys().next();
      if (first.done) break;
      SEARCH_CACHE.delete(first.value);
    }
  }
  let off = Math.max(0, toInt(offset, 0));
  let lim = Math.max(1, Math.min(toInt(limit, 50), 200));
  if (!Number.isFinite(off)) off = 0;
  if (!Number.isFinite(lim)) lim = 50;
  const total = cached.length;
  return { ok: true, hits: cached.slice(off, off + lim), total, has_more: off + lim < total, rev };
}

/** 轨迹日志的轻量版本标记（大小 + mtime）。 */
export function revision(sidIn: unknown): Dict {
  ensureLegacy();
  let count = 0;
  let maxId = 0;
  try {
    const row = db().query(
      "SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS m FROM trajectory_events WHERE sid=?",
    ).get(safeSid(sidIn)) as Dict | null;
    count = Number(row?.["n"] ?? 0);
    maxId = Number(row?.["m"] ?? 0);
  } catch {
    /* 读不到按空轨迹处理 */
  }
  return { cur: [count, maxId], old: [0, 0] };
}

function headerDiff(sid: unknown, ev: TrajEvent): string {
  const seq = BigInt(ev.seq || "0");
  const cur = String(((ev.data["header"] as Dict | undefined) ?? {})["system"] ?? "");
  let prev = "";
  for (const it of iterEvents(sid)) {
    if (BigInt(it.seq || "0") >= seq) break;
    if (it.type === "request/header") {
      prev = String(((it.data["header"] as Dict | undefined) ?? {})["system"] ?? "");
    }
  }
  if (!prev || prev === cur) return "";
  return diffText(prev, cur);
}

/** 按引用取一条记录的完整正文：列表只带预览，点开才算。 */
export function cellDetail(
  sidIn: unknown,
  refsIn?: unknown,
  kind = "",
  seg?: unknown,
  schemaRef: unknown = 0,
  toolName = "",
  traceId = "",
  recordId = "",
): Dict {
  const sid = safeSid(sidIn);
  const refs = refsIn && typeof refsIn === "object" && !Array.isArray(refsIn)
    ? refsIn as Dict : {};
  const parts: Dict = {};
  const get = (key: string): TrajEvent | null => {
    try {
      return eventBySeq(sid, refs[key]);
    } catch {
      return null;
    }
  };

  let ev = get("sys") ?? get("part");
  if (ev && ev.type === "request/header") {
    const header = (ev.data["header"] as Dict | undefined) ?? {};
    const system = String(header["system"] ?? "");
    if (kind === "system") {
      parts["input"] = system;
      parts["schema"] = indentDump(header["tools"] ?? []);
      const diff = headerDiff(sid, ev);
      if (diff) parts["diff"] = diff;
    } else {
      const arr = Array.isArray(seg) ? seg as unknown[] : [0, 0];
      let s = toInt(arr[0], 0);
      let e = toInt(arr[1], 0);
      s = Math.max(0, Math.min(s, system.length));
      e = Math.max(s, Math.min(e, system.length));
      parts["input"] = system.slice(s, e);
    }
  }

  ev = get("in");
  if (ev) {
    const typ = ev.type;
    const d = ev.data ?? {};
    if (typ === "user/message") {
      parts["input"] = String(d["content"] ?? "");
      const src = d["source"] && typeof d["source"] === "object"
        && !Array.isArray(d["source"]) ? d["source"] as Dict : {};
      parts["label"] = `${src["kind"] ?? "human"} · ${src["label"] ?? ""}`;
    } else if (typ === "tool/call") {
      parts["input"] = String(d["arguments"] ?? "");
    } else if (typ === "todo/write") {
      parts["input"] = indentDump(d["plan"]);
    } else if (typ === "review") {
      parts["input"] = indentDump(d["report"]);
    } else if (typ === "compact") {
      parts["input"] = `压缩前 ${d["before"] ?? 0} 条 → 压缩后 ${d["after"] ?? 0} 条\n摘要 ${d["chars"] ?? 0} 字`;
    } else if (typ === "assistant/message") {
      parts["input"] = String(d["reasoning"] ?? "");
      parts["output"] = String(d["content"] ?? "");
    }
  }

  ev = get("out");
  if (ev) {
    const typ = ev.type;
    const d = ev.data ?? {};
    if (typ === "assistant/message") {
      parts["thinking"] = String(d["reasoning"] ?? "");
      if (kind !== "reasoning") parts["output"] = String(d["content"] ?? "");
    } else if (typ === "tool/result") {
      // 完整结果优先取 tool_trace；取不到（已滚动清理 / 旧会话）再用事件里的副本
      let outText = String(d["result"] ?? "");
      const tid = String(traceId || d["traceId"] || "");
      if (tid) {
        const full = toolTrace.load(sid, tid);
        if (full && full["result"] !== undefined && full["result"] !== null) {
          outText = String(full["result"]);
          parts["from"] = "trace";
        }
      }
      parts["output"] = outText;
      if (!(d["ok"] === undefined ? true : Boolean(d["ok"]))) {
        parts["error"] = String(d["error"] ?? "");
      }
    }
  }

  if (schemaRef && toolName) {
    const hev = eventBySeq(sid, schemaRef);
    if (hev) {
      const header = (hev.data["header"] as Dict | undefined) ?? {};
      const schema = toolSchema(header, toolName);
      if (schema) {
        try {
          parts["schema"] = indentDump(JSON.parse(schema) as unknown);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { ok: true, parts, recordId: String(recordId ?? "") };
}

/** 按 trace_id 取完整工具结果；找不到时回退到轨迹里存的副本。 */
export function toolDetail(sidIn: unknown, traceId = "", callId = ""): Dict {
  const sid = safeSid(sidIn);
  const tid = String(traceId ?? "");
  if (tid) {
    const full = toolTrace.load(sid, tid);
    if (full) {
      return {
        ok: true, source: "trace",
        result: String(full["result"] ?? ""), entry: full,
      };
    }
  }
  const cid = String(callId ?? "");
  for (const ev of iterEvents(sid)) {
    if (ev.type !== "tool/result") continue;
    const d = ev.data ?? {};
    if (cid && String(d["callId"] ?? "") === cid) {
      return { ok: true, source: "event", result: String(d["result"] ?? ""), entry: d };
    }
  }
  return { ok: false, error: "找不到该工具结果（可能已随会话滚动清理）" };
}

/** 导出完整轨迹（事件 + 投影）。 */
export function exportTrajectory(sidIn: unknown): Dict {
  const sid = safeSid(sidIn);
  return { sid, version: 1, events: iterEvents(sid), view: build(sid, undefined, 0) };
}

// ---------------------------------------------------------------- HTML 导出

const KIND_HTML: Record<string, string> = {
  user: "输入", context: "上下文", system: "系统", reasoning: "思考",
  message: "正文", tool: "工具", subtool: "子代理",
  compacted: "压缩", review: "验收",
};

function humanNum(n: unknown): string {
  const v = toFloat(n, 0);
  const a = Math.abs(v);
  if (a >= 1e8) return (v / 1e8).toFixed(2) + "亿";
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (v / 1e3).toFixed(1) + "K";
  return String(Math.trunc(v));
}

function humanDur(ms: unknown): string {
  const n = toFloat(ms, 0);
  if (n >= 60000) return (n / 60000).toFixed(1) + "m";
  if (n >= 1000) return (n / 1000).toFixed(1) + "s";
  return Math.trunc(n) + "ms";
}

function esc(v: unknown): string {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

/** 自包含只读 HTML：轮次 / 步骤 / 记录摘要，正文收在 details 里。 */
export function exportHtml(sidIn: unknown): string {
  const sid = safeSid(sidIn);
  const view = build(sid, undefined, 0);
  const turns = (view["turns"] as Dict[]) ?? [];
  const st = (view["stats"] as Dict) ?? {};
  const tk = (st["tokens"] as Dict) ?? {};

  const head = '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<title>轨迹 · ${esc(sid)}</title><style>${HTML_CSS}</style></head><body>`;
  const stats = `${st["turns"] ?? 0} 轮 · ${st["steps"] ?? 0} 步 · ${st["cells"] ?? 0} 条记录 · `
    + `${st["tools"] ?? 0} 次工具 · ${st["errors"] ?? 0} 失败 · 输出 ${humanNum(tk["completion"])} token`;
  const out: string[] = [head,
    `<header><h1>轨迹</h1><p class="sub">${esc(stats)}</p>`
    + `<p class="sub mono">${esc(sid)}</p></header><main>`];

  turns.forEach((t, idx) => {
    const tno = toInt(t["turn"], 0);
    const tst = (t["stats"] as Dict) ?? {};
    let title = `Turn ${tno}`;
    for (const g of (t["groups"] as Dict[]) ?? []) {
      for (const c of (g["cells"] as Dict[]) ?? []) {
        if (c["kind"] === "user") {
          title = String(c["text"] ?? "").slice(0, 100) || title;
          break;
        }
      }
      if (title !== `Turn ${tno}`) break;
    }
    const bits: string[] = [];
    if (tst["steps"]) bits.push(`${tst["steps"]} 步`);
    bits.push(`${tst["cells"] ?? 0} 条`);
    if (tst["tools"]) bits.push(`${tst["tools"]} 工具`);
    if (tst["errors"]) bits.push(`${tst["errors"]} 失败`);
    if (tst["durMs"]) bits.push(humanDur(tst["durMs"]));
    if (t["reason"]) bits.push(String(t["reason"]));
    const isOpen = idx >= turns.length - 3 ? " open" : "";
    out.push(`<section class="turn"><details${isOpen}><summary>`
      + `<span class="tno">T${tno}</span><span class="ttitle">${esc(title)}</span>`
      + `<span class="tmeta">${esc(bits.join(" · "))}</span></summary><div class="steps">`);
    for (const g of (t["groups"] as Dict[]) ?? []) {
      const cells = (g["cells"] as Dict[]) ?? [];
      if (!cells.length) continue;
      const gbits: string[] = [];
      let gpeak = 0;
      let gout = 0;
      let gtools = 0;
      let gerr = 0;
      let gsecs = 0;
      for (const c of cells) {
        if (c["kind"] === "tool" || c["kind"] === "subtool") gtools += 1;
        if (c["isError"]) gerr += 1;
        gpeak = Math.max(gpeak, toInt(c["input"], 0));
        gout += toInt(c["output"], 0);
        gsecs += toFloat(c["timeSeconds"], 0);
      }
      if (gtools) gbits.push(`${gtools} 工具`);
      if (gpeak || gout) gbits.push(`${humanNum(gpeak)} → ${humanNum(gout)}`);
      if (gsecs) gbits.push(humanDur(gsecs * 1000));
      if (gerr) gbits.push(`${gerr} 失败`);
      out.push('<section class="step"><h3><span>' + esc(g["title"] ?? "")
        + '</span><span class="smeta">' + esc(gbits.join(" · "))
        + ` · ${cells.length} 条</span></h3>`);
      for (const c of cells) {
        const kind = String(c["kind"] ?? "");
        const meta: string[] = [];
        if (c["timeSeconds"]) meta.push(humanDur(toFloat(c["timeSeconds"], 0) * 1000));
        if (c["input"] || c["output"]) {
          meta.push(`${humanNum(c["input"])} → ${humanNum(c["output"])}`);
        }
        if (c["toolName"]) meta.push(String(c["toolName"]));
        if (c["resultChars"]) meta.push(`${humanNum(c["resultChars"])} 字`);
        else if (((c["sizes"] as Dict) ?? {})["output"]) {
          meta.push(`${humanNum((c["sizes"] as Dict)["output"])} 字`);
        }
        let body = String(c["text"] ?? "");
        if (c["errorText"]) {
          body += (body ? "\n\n[错误] " : "[错误] ") + String(c["errorText"]);
        }
        out.push(`<details class="cell k-${esc(kind)}${c["isError"] ? " err" : ""}"><summary>`
          + `<span class="kind">${esc(KIND_HTML[kind] ?? (kind || "?"))}</span>`
          + `<span class="ctitle">${esc(c["text"] || "（空）")}</span>`
          + `<span class="cmeta">${esc(meta.join(" · "))}</span></summary>`
          + `<pre>${esc(body || "（无正文）")}</pre></details>`);
      }
      out.push("</section>");
    }
    out.push("</div></details></section>");
  });

  if (!turns.length) out.push('<p class="empty">这个会话还没有轨迹记录。</p>');
  out.push("</main></body></html>");
  return out.join("\n");
}

const HTML_CSS = `
:root{color-scheme:light dark;--bg:#fbfbfd;--fg:#1c1e21;--dim:#6b7280;--line:#e5e7eb;
--card:#fff;--accent:#4f46e5;--err:#dc2626}
@media (prefers-color-scheme:dark){:root{--bg:#16171a;--fg:#e6e7ea;--dim:#9aa0a8;
--line:#2b2d31;--card:#1d1f23;--accent:#8b8cf0;--err:#f87171}}
*{box-sizing:border-box}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);
font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{border-bottom:1px solid var(--line);padding-bottom:12px;margin-bottom:16px}
h1{margin:0 0 4px;font-size:20px}
.sub{margin:0;color:var(--dim);font-size:12px}
.mono{font-family:ui-monospace,Consolas,monospace}
main{max-width:1100px;margin:0 auto}
.turn{border:1px solid var(--line);border-radius:8px;background:var(--card);margin:0 0 12px}
.turn>details{overflow:hidden;border-radius:8px}
summary{cursor:pointer;padding:8px 12px;display:flex;gap:10px;align-items:baseline;
background:rgba(127,127,127,.05);border-bottom:1px solid var(--line)}
.turn>details[open]>summary{border-bottom:1px solid var(--line)}
.tno{font:600 12px ui-monospace,Consolas,monospace;color:var(--dim)}
.ttitle{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tmeta{margin-left:auto;color:var(--dim);font-size:12px;white-space:nowrap}
.steps{padding:8px 12px 12px}
.step{border-left:2px solid var(--line);padding-left:10px;margin:10px 0}
.step h3{margin:0 0 6px;display:flex;gap:10px;font-size:11px;font-weight:600;
letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
.smeta{font-weight:400;letter-spacing:0;text-transform:none}
.cell{border:1px solid var(--line);border-radius:6px;margin:4px 0}
.cell>summary{padding:5px 8px;border-bottom:0;background:transparent;gap:8px;font-size:12px}
.cell[open]>summary{border-bottom:1px solid var(--line)}
.kind{flex:0 0 auto;min-width:38px;color:var(--dim)}
.ctitle{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cmeta{color:var(--dim);font-size:11px;white-space:nowrap}
.cell.err .kind,.cell.err .ctitle{color:var(--err)}
pre{margin:0;padding:10px 12px;white-space:pre-wrap;word-break:break-word;
font:12px/1.65 ui-monospace,Consolas,monospace}
.empty{color:var(--dim)}
`;

/**
 * 完整工具结果 trace：会话级 SQLite，供轨迹面板「看完整结果」与事后复盘 / 审计。
 * 逐函数对齐 app/tool_trace.py。
 *
 * 为什么单独存：轨迹事件里的结果会按 trajectory_max_field 截断，
 * 事后无法还原模型当时看到的全文；trace 只追加、不进模型上下文、失败静默。
 * 旧版 JSONL（data/tool_trace/<sid>.jsonl）在首次读取时一次性导入，文件保留作备份。
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { databaseFile, getDb, initDb } from "./db.ts";
import { logStorageFailure } from "./logger.ts";

type Dict = Record<string, unknown>;

const LEGACY_MARK = "legacy_jsonl_imported";
let legacyCheckedFor = "";

function db() {
  initDb();
  return getDb();
}

/** 旧文件跟数据库同目录：测试用 configureDatabase 切库时也能读到对应夹具。 */
function traceDir(): string {
  return resolve(dirname(databaseFile()), "tool_trace");
}

/** 对齐 Python _safe_sid：只保留字母数字与 -_，空值兜底 unknown。 */
function safeSid(sid: unknown): string {
  const s = String(sid ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  return s || "unknown";
}

function legacySidOf(name: string): string {
  return name.replace(/\.jsonl\.1$/i, "").replace(/\.jsonl$/i, "");
}

/** 首次调用把 data/tool_trace/*.jsonl 一次性导入 SQLite；文件保留作只读备份。 */
export function importLegacyToolTrace(): void {
  try {
    const d = db();
    if (d.query("SELECT value FROM tool_trace_meta WHERE key=?").get(LEGACY_MARK)) return;
    const count = d.query("SELECT COUNT(*) AS n FROM tool_trace").get() as Dict | null;
    if (Number(count?.["n"] ?? 0) === 0) {
      let names: string[] = [];
      try {
        names = readdirSync(traceDir());
      } catch {
        names = [];
      }
      const ins = d.prepare(
        "INSERT INTO tool_trace(sid,trace_id,ts,tool,ok,ms,data) VALUES(?,?,?,?,?,?,?)",
      );
      d.transaction(() => {
        for (const name of names) {
          if (!/\.jsonl(\.1)?$/i.test(name)) continue;
          const sid = legacySidOf(name);
          if (!sid) continue;
          let text = "";
          try {
            text = readFileSync(resolve(traceDir(), name), "utf8");
          } catch {
            continue;
          }
          for (const line of text.split(/\r?\n/)) {
            const body = line.trim();
            if (!body) continue;
            try {
              const row = JSON.parse(body) as Dict;
              if (!row || typeof row !== "object" || Array.isArray(row)) continue;
              const tid = String(row["trace_id"] ?? "");
              if (!tid) continue;
              ins.run(
                sid, tid, Number(row["ts"] ?? 0) || 0, String(row["tool"] ?? ""),
                row["ok"] === false ? 0 : 1, Math.trunc(Number(row["ms"] ?? 0) || 0),
                JSON.stringify(row),
              );
            } catch {
              /* 坏行跳过 */
            }
          }
        }
      })();
    }
    d.query("INSERT OR REPLACE INTO tool_trace_meta(key,value) VALUES(?,?)")
      .run(LEGACY_MARK, String(Date.now() / 1000));
  } catch (e) {
    logStorageFailure("tool_trace", e);
  }
}

function ensureLegacy(): void {
  const file = databaseFile();
  if (legacyCheckedFor === file) return;
  legacyCheckedFor = file;
  importLegacyToolTrace();
}

/** 追加一条完整结果，返回 trace_id；失败返回空串（不影响主流程）。 */
export function record(
  sid: unknown,
  tool: unknown,
  args: unknown,
  result: unknown,
  ok = true,
  ms = 0,
): string {
  const text = String(result ?? "");
  const tid = randomBytes(8).toString("hex");
  const entry = {
    ts: Date.now() / 1000,
    trace_id: tid,
    tool: String(tool ?? ""),
    args: args && typeof args === "object" && !Array.isArray(args) ? args : {},
    ok: Boolean(ok),
    ms: Math.trunc(Number(ms) || 0),
    result: text,
    result_chars: text.length,
  };
  try {
    ensureLegacy();
    db().query(
      "INSERT INTO tool_trace(sid,trace_id,ts,tool,ok,ms,data) VALUES(?,?,?,?,?,?,?)",
    ).run(
      safeSid(sid), tid, entry.ts, entry.tool, entry.ok ? 1 : 0, entry.ms,
      JSON.stringify(entry),
    );
    return tid;
  } catch (e) {
    logStorageFailure("tool_trace", e, { sid: String(sid ?? "") });
    return "";
  }
}

/** 按 trace_id 取回完整记录；找不到返回 null。 */
export function load(sid: unknown, traceId: unknown): Dict | null {
  const tid = String(traceId ?? "");
  if (!tid) return null;
  ensureLegacy();
  try {
    const row = db().query(
      "SELECT data FROM tool_trace WHERE sid=? AND trace_id=? ORDER BY id DESC LIMIT 1",
    ).get(safeSid(sid), tid) as Dict | null;
    if (!row) return null;
    const parsed = JSON.parse(String(row["data"] ?? "{}")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Dict : null;
  } catch {
    return null;
  }
}

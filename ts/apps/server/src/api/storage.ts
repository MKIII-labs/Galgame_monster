/** 本地存储维护：对齐 app/api/storage.py 的 compact / usage / maintenance。 */
import { cpSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DATA_DIR, STORE_DIR } from "@gm/shared";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { pruneSessionBackups } from "../domain/cachePrune.ts";
import { pyDumps } from "../domain/llm/providers.ts";
import { loadSessions, saveSessions, storageStats } from "../domain/sessions.ts";
import { compactData } from "../domain/sessionCompact.ts";
import { seedLast } from "../domain/events.ts";
import { activeStreamCount } from "../domain/chat/runtime.ts";
import { logStats } from "../domain/logger.ts";
import { gateStats } from "../domain/agent/commandGate.ts";
import {
  applyOrphan,
  applyRow,
  backupStamp,
  moveEventBackups,
  plan as prunePlan,
  scanEventBackups,
  scanOrphans,
} from "../domain/eventPrune.ts";

type Dict = Record<string, unknown>;

const USAGE_MAX_ENTRIES = 400_000;

function storeSize(): number {
  let total = 0;
  try {
    for (const name of readdirSync(STORE_DIR)) {
      const p = resolve(STORE_DIR, name);
      try {
        const st = statSync(p);
        if (st.isFile()) total += st.size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return total;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

route("/api/storage/compact")(async (h) => {
  const body = await h.body();
  const apply = Boolean(body["apply"]);
  let backup = "";
  const data = loadSessions();
  const before = storeSize();
  const stats = compactData(data);
  let after = Buffer.byteLength(pyDumps(data), "utf8");
  if (apply && stats.messages) {
    if (existsSync(STORE_DIR)) {
      backup = `${STORE_DIR}.bak-${stamp()}`;
      cpSync(STORE_DIR, backup, { recursive: true });
      pruneSessionBackups(DATA_DIR);
    }
    saveSessions(data);
    after = storeSize();
  }
  return jsonResponse(
    { ok: true, apply, before, after, stats, backup },
    200,
    h.req,
  );
});

function dirSize(path: string, budget: number | null = null): [number, number, boolean] {
  let total = 0;
  let files = 0;
  let seen = 0;
  const stack: string[] = [path];
  while (stack.length) {
    const cur = stack.pop()!;
    let names: string[] = [];
    try {
      names = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of names) {
      seen += 1;
      if (budget !== null && seen > budget) return [total, files, true];
      const p = resolve(cur, name);
      try {
        const st = statSync(p);
        if (st.isDirectory()) stack.push(p);
        else if (st.isFile()) {
          total += st.size;
          files += 1;
        }
      } catch {
        continue;
      }
    }
  }
  return [total, files, false];
}

route("/api/storage/usage")((h) => {
  const root = DATA_DIR;
  const rows: Dict[] = [];
  let total = 0;
  let partial = false;
  let names: string[] = [];
  try {
    names = readdirSync(root).sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    const p = resolve(root, name);
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const [size, files, cut] = dirSize(p, USAGE_MAX_ENTRIES);
    total += size;
    partial = partial || cut;
    rows.push({ name, bytes: size, files });
  }
  rows.sort((a, b) => Number(b["bytes"] ?? 0) - Number(a["bytes"] ?? 0));
  return jsonResponse(
    {
      ok: true, total, dirs: rows, partial,
      sessions: storageStats(), logs: logStats(), commands: gateStats(),
    },
    200,
    h.req,
  );
});

// ---------------- 事件日志压缩 / 孤儿目录清理 ----------------

function applyEventPrune(data: Dict, rows: Dict[], backupDir: string): number {
  let done = 0;
  for (const row of rows) {
    try {
      if (applyRow(row, backupDir)) done += 1;
    } catch (err) {
      console.log(`[事件压缩] ${String(row["sid"])} 失败：${(err as Error).message}`);
    }
  }
  const byId = new Map<string, Dict>();
  for (const s of (Array.isArray(data["sessions"]) ? data["sessions"] : []) as unknown[]) {
    if (s && typeof s === "object" && !Array.isArray(s)) {
      const row = s as Dict;
      if (row["id"]) byId.set(String(row["id"]), row);
    }
  }
  for (const row of rows) {
    const snap = byId.get(String(row["sid"]));
    if (snap) {
      try {
        seedLast(snap);
      } catch {
        /* ignore */
      }
    }
  }
  return done;
}

function applyOrphans(rows: Dict[], backupDir: string): number {
  let moved = 0;
  for (const row of rows) {
    try {
      if (applyOrphan(row, backupDir)) moved += 1;
    } catch (err) {
      console.log(`[孤儿清理] ${String(row["sid"])} 失败：${(err as Error).message}`);
    }
  }
  return moved;
}

/** 压缩事件日志 / 清理孤儿目录。apply=false 只预览。 */
function maintenance(events: boolean, orphans: boolean, apply: boolean): Dict {
  const data = loadSessions(false) as unknown as Dict;
  const [todo, skipped, stats] = events ? prunePlan(data) : [[], [], {}];
  const [orph] = orphans ? scanOrphans(data) : [[], []];
  const out: Dict = {
    events: stats,
    event_skipped: skipped.length,
    orphans: {
      count: orph.length,
      bytes: orph.reduce((sum, r) => sum + Number(r["before"] ?? 0), 0),
    },
    apply,
    backup: "",
    done: 0,
    moved: 0,
  };
  if (!apply) return out;
  const backup = join(DATA_DIR, "event_prune_backup", backupStamp());
  out["done"] = todo.length ? applyEventPrune(data, todo, backup) : 0;
  out["moved"] = orph.length ? applyOrphans(orph, backup) : 0;
  out["backup"] = todo.length || orph.length ? backup : "";
  return out;
}

/** 启动时按需压缩事件日志（对齐 Python `storage.auto_prune_if_needed`）。 */
const AUTO_PRUNE_MIN_BYTES = 256 * 1024 * 1024;

export function autoMaintenance(cfg: Dict = {}): Dict | null {
  if (!Boolean(cfg["storage_auto_prune"])) return null;
  if (activeStreamCount() > 0) return null;
  let eventBytes = 0;
  try {
    eventBytes = Number((storageStats() as Dict)["event_bytes"] ?? 0);
  } catch {
    return null;
  }
  if (eventBytes < AUTO_PRUNE_MIN_BYTES) return null;
  try {
    const out = maintenance(true, false, true);
    console.log(`[存储] 自动压缩事件日志：${eventBytes} 字节`);
    return out;
  } catch (err) {
    console.log(`[存储] 自动压缩失败：${(err as Error).message}`);
    return null;
  }
}

route("/api/storage/maintenance")(async (h) => {
  const body = await h.body();
  const apply = Boolean(body["apply"]);
  const events = body["events"] !== false;
  const orphans = body["orphans"] !== false;
  if (apply && activeStreamCount() > 0) {
    return jsonResponse(
      { ok: false, error: "有会话正在生成，等它结束后再清理" },
      200,
      h.req,
    );
  }
  try {
    return jsonResponse({ ok: true, ...maintenance(events, orphans, apply) }, 200, h.req);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `清理失败：${(err as Error).message}` },
      200,
      h.req,
    );
  }
});

/**
 * 旧事件备份（events.1.jsonl）：统计 / 归档。
 *
 * 轮转后的旧事件不再参与启动重建（loadOne 只读主文件），但会一直占着目录；
 * 这里把它移到 event_prune_backup，避免每次启动都去 parse 几十 MB 的历史。
 */
route("/api/storage/archive-event-backups")(async (h) => {
  const body = await h.body();
  const apply = Boolean(body["apply"]);
  const rows = scanEventBackups();
  const bytes = rows.reduce((sum, r) => sum + r.bytes, 0);
  if (!apply || !rows.length) {
    return jsonResponse({ ok: true, apply, count: rows.length, bytes }, 200, h.req);
  }
  if (activeStreamCount() > 0) {
    return jsonResponse(
      { ok: false, error: "有会话正在生成，等它结束后再归档" },
      200,
      h.req,
    );
  }
  const backup = join(DATA_DIR, "event_prune_backup", `events-old-${backupStamp()}`);
  const [moved, movedBytes] = moveEventBackups(rows, backup);
  return jsonResponse(
    { ok: true, apply, count: rows.length, bytes, moved, moved_bytes: movedBytes, backup },
    200,
    h.req,
  );
});

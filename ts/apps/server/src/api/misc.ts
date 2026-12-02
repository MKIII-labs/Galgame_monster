/**
 * 杂项接口：对齐 app/api/misc.py / httpd.py 里已迁移的部分。
 * 当前有 /api/usage、/api/pending、/api/events（常驻推送）、/api/app/info、/api/open/path。
 */
import { statSync } from "node:fs";
import { homedir, release } from "node:os";
import { join, resolve } from "node:path";
import { DATA_DIR, ROOT } from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { aggregateUsage } from "../domain/usage.ts";
import * as eventsBus from "../domain/eventsBus.ts";
import * as sessionStatus from "../domain/sessionStatus.ts";
import { currentContext } from "../domain/context.ts";
import {
  loadSessions,
  normPathCase,
  slimSessions,
  storageStats,
} from "../domain/sessions.ts";
import { normDir, openDirSession } from "../domain/openSession.ts";
import { DEFAULT_DAYS, MAX_ROWS, summary as observeSummary } from "../domain/observe.ts";
import { activeStreamCount } from "../domain/chat/runtime.ts";
import {
  installContextMenu, uninstallContextMenu, winContextMenuStatus,
} from "../domain/winContextMenu.ts";

type Dict = Record<string, unknown>;

const HEARTBEAT_SEC = 15;

route("/api/usage")(async (h) => {
  const qs = h.url.searchParams;
  let mode = (qs.get("mode") ?? "day").trim();
  if (mode !== "day" && mode !== "month") mode = "day";
  let span = Number.parseInt(qs.get("span") ?? "30", 10);
  if (!Number.isFinite(span)) span = 30;
  span = Math.max(1, Math.min(span, 366));
  return jsonResponse(aggregateUsage(mode, span), 200, h.req);
});

route("/api/pending", ["GET"])(async (h) => (
  jsonResponse({ ok: true, pending: sessionStatus.snapshot() }, 200, h.req)
));

/** 等一条推送或超时（超时返回 "ping"）。 */
function nextEvent(sub: eventsBus.Subscriber, ms: number): Promise<Dict | "ping"> {
  if (sub.queue.length) return Promise.resolve(sub.queue.shift() as Dict);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sub.wake = null;
      resolve("ping");
    }, ms);
    sub.wake = () => {
      clearTimeout(timer);
      sub.wake = null;
      const item = sub.queue.shift();
      resolve(item ?? "ping");
    };
  });
}

route("/api/events", ["GET"])(() => {
  const sub = eventsBus.subscribe();
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctl) {
      const send = (text: string): void => ctl.enqueue(enc.encode(text));
      send(": connected\n\n");
      try {
        send("data: " + JSON.stringify({
          type: "session_pending_snapshot", pending: sessionStatus.snapshot(),
        }) + "\n\n");
      } catch (e) {
        console.log(`[事件] 待办快照发送失败：${(e as Error).message}`);
      }
      try {
        for (;;) {
          const obj = await nextEvent(sub, HEARTBEAT_SEC * 1000);
          send(obj === "ping" ? ": ping\n\n" : "data: " + JSON.stringify(obj) + "\n\n");
        }
      } catch {
        /* 连接断开 */
      }
    },
    cancel() {
      eventsBus.unsubscribe(sub);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
      Connection: "close",
    },
  });
});

route("/api/app/info")((h) => {
  // 迁移期注：Python 版返回解释器版本；TS 版返回 Bun 版本，字段名保持不变
  return jsonResponse(
    {
      ok: true,
      version: String(legacy.app_version ?? ""),
      data_dir: DATA_DIR,
      python: `bun ${Bun.version}`,
      platform: `${process.platform} ${release()}`,
    },
    200,
    h.req,
  );
});

route("/api/open/path")(async (h) => {
  const body = await h.body();
  const path = normDir(body["path"]);
  if (!path) return jsonResponse({ ok: false, error: "目录不存在" }, 400, h.req);
  let s;
  let created = false;
  try {
    [s, created] = openDirSession(path);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `打开目录失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
  return jsonResponse(
    {
      ok: true,
      id: s.id,
      created,
      path,
      sessions: slimSessions(loadSessions(false)),
      context: currentContext(loadSessions()),
    },
    200,
    h.req,
  );
});

route("/api/observe", ["GET"])((h) => {
  const qs = h.url.searchParams;
  let days = Number.parseInt(qs.get("days") ?? String(DEFAULT_DAYS), 10);
  if (!Number.isFinite(days)) days = DEFAULT_DAYS;
  days = Math.max(1, Math.min(days, 365));
  let limit = Number.parseInt(qs.get("limit") ?? String(MAX_ROWS), 10);
  if (!Number.isFinite(limit)) limit = MAX_ROWS;
  limit = Math.max(1, Math.min(limit, MAX_ROWS));
  const subject = (qs.get("subject") ?? "").trim();
  const topic = (qs.get("topic") ?? "").trim();
  return jsonResponse(
    { ok: true, ...observeSummary(days, subject, topic, limit) },
    200,
    h.req,
  );
});

route("/api/open/folder")(async (h) => {
  const body = await h.body();
  const raw = String(body["path"] ?? "").trim();
  if (!raw || raw.length > 1000) {
    return jsonResponse({ ok: false, error: "缺少目录路径" }, 400, h.req);
  }
  let target = resolve(raw);
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    target = resolve(homedir(), raw.slice(raw === "~" ? 1 : 2));
  }
  let isDir = false;
  try {
    isDir = statSync(target).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return jsonResponse({ ok: false, error: "目录不存在" }, 404, h.req);
  const known = new Set<string>();
  for (const s of loadSessions(false).sessions) {
    const sb = String(s.sandbox ?? "").trim();
    if (sb) known.add(normPathCase(resolve(sb)));
  }
  if (!known.has(normPathCase(target))) {
    return jsonResponse(
      { ok: false, error: "只能打开当前会话用过的目录" },
      403,
      h.req,
    );
  }
  if (process.platform !== "win32") {
    return jsonResponse({ ok: false, error: "当前系统不支持打开文件夹" }, 500, h.req);
  }
  try {
    Bun.spawn({ cmd: ["explorer.exe", target], stdout: "ignore", stderr: "ignore" });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `打开失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
  return jsonResponse({ ok: true, path: target }, 200, h.req);
});

route("/api/app/open-data-dir")((h) => {  if (process.platform !== "win32") {
    return jsonResponse({ ok: false, error: "当前系统不支持打开文件夹" }, 500, h.req);
  }
  try {
    Bun.spawn({ cmd: ["explorer.exe", DATA_DIR], stdout: "ignore", stderr: "ignore" });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `打开文件夹失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
  return jsonResponse({ ok: true, path: DATA_DIR }, 200, h.req);
});

route("/api/health", ["GET"])((h) => {
  let storage: Dict;
  try {
    storage = storageStats();
  } catch (err) {
    storage = { error: (err as Error).message };
  }
  return jsonResponse(
    {
      ok: true,
      storage,
      runtime: {
        active_streams: activeStreamCount(),
        sse_jobs: 0,
        events_last: 0,
        json_cache: 0,
      },
      timing: {},
    },
    200,
    h.req,
  );
});

route("/api/app/context-menu")(async (h) => {
  const body = await h.body();
  const action = String(body["action"] ?? "status").trim().toLowerCase();
  let ok: boolean;
  let message: string;
  if (action === "install") {
    [ok, message] = installContextMenu(join(ROOT, "app.ico"));
  } else if (action === "remove" || action === "uninstall") {
    [ok, message] = uninstallContextMenu();
  } else {
    ok = true;
    message = "当前状态";
  }
  return jsonResponse({ ok, message, status: winContextMenuStatus() }, 200, h.req);
});

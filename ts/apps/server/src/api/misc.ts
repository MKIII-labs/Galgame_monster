/**
 * 杂项接口： httpd.py 里已迁移的部分。
 * 当前有 /api/usage、/api/pending、/api/events（常驻推送）、/api/app/info、/api/open/path。
 */
import { statSync } from "node:fs";
import { homedir, release } from "node:os";
import { join, resolve } from "node:path";
import { APP_VERSION, DATA_DIR, ROOT } from "@gm/shared";
import { jsonResponse, textResponse } from "../http.ts";
import { route } from "../router.ts";
import { getApiConf, loadConfig } from "../domain/config.ts";
import { quickChat } from "../domain/llm/quick.ts";
import {
  queryUsage, usageCallsPage, usageExportCsv, type UsageCallsParams,
} from "../domain/usage.ts";
import * as eventsBus from "../domain/eventsBus.ts";
import * as sessionStatus from "../domain/sessionStatus.ts";
import { listTasks } from "../domain/taskEngine.ts";
import { currentContext } from "../domain/context.ts";
import {
  loadSessions, normPathCase, slimSessions, storageStats,
} from "../domain/sessions.ts";
import { normDir, openDirSession } from "../domain/openSession.ts";
import { DEFAULT_DAYS, MAX_ROWS, summary as observeSummary } from "../domain/observe.ts";
import { activeStreamCount } from "../domain/chat/runtime.ts";
import {
  installContextMenu, uninstallContextMenu, winContextMenuStatus,
} from "../domain/winContextMenu.ts";
type Dict = Record<string, unknown>;
const HEARTBEAT_SEC = 15;
function usageQueryParams(qs: URLSearchParams): UsageCallsParams {
  const str = (key: string): string | undefined => {
    const v = (qs.get(key) ?? "").trim();
    return v || undefined;
  };
  const num = (key: string): number | undefined => {
    const raw = qs.get(key);
    if (raw === null || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const cfg = loadConfig();
  const budget = Math.max(0, parseInt(String(cfg["usage_daily_tokens"] ?? 0), 10) || 0);
  return {
    range: str("range"), from: str("from"), to: str("to"), granularity: str("granularity"),
    mode: str("mode"), span: num("span"),
    model: str("model"), session_id: str("session_id"), source: str("source"), api: str("api"), endpoint: str("endpoint"),
    daily_budget: budget, page: num("page"), page_size: num("page_size"), sort: str("sort"), order: str("order"),
  };
}
route("/api/usage", ["GET"])((h) => {
  const p = usageQueryParams(h.url.searchParams);
  return jsonResponse({ ok: true, ...queryUsage(p) }, 200, h.req);
});
route("/api/usage/calls", ["GET"])((h) => {
  const p = usageQueryParams(h.url.searchParams);
  return jsonResponse(usageCallsPage(p), 200, h.req);
});
route("/api/usage/export", ["GET"])((h) => {
  const p = usageQueryParams(h.url.searchParams);
  const csv = usageExportCsv(p);
  const stamp = new Date().toISOString().slice(0, 10);
  const from = p.from || p.range || "range";
  const to = p.to || stamp;
  return textResponse(csv, 200, "text/csv; charset=utf-8", {
    "Content-Disposition": `attachment; filename="usage-${from}-${to}.csv"`,
  });
});
/** 待处理行动中心聚合：待审批 / 待回答（含计划确认）+ 失败任务。
    保留旧字段 pending（{sid: kind}）兼容既有前端；新增 items 明细供全局列表展示。 */
function pendingCenterItems(): Dict[] {
  const out: Dict[] = [];
  const titles: Record<string, string> = {};
  try {
    for (const s of loadSessions(false).sessions) {
      const row = s as unknown as Dict;
      titles[String(row["id"] ?? "")] = String(row["title"] ?? "");
    }
  } catch {
    /* 会话读取失败时仍返回待处理项，标题退化为占位 */
  }
  for (const it of sessionStatus.details()) {
    out.push({
      sid: it.sid, title: titles[it.sid] || "新对话", kind: it.kind,
      text: it.text || "", at: it.at, count: it.count,
    });
  }
  try {
    const failed = listTasks({ status: "failed", limit: 20, offset: 0 });
    for (const t of failed) {
      const task = t as Dict;
      const id = String(task["id"] ?? "");
      if (!id) continue;
      out.push({
        sid: "", task_id: id, title: String(task["title"] ?? "任务") || "未命名任务",
        kind: "task_failed", text: String(task["error"] ?? task["last_error"] ?? "任务执行失败，等待重试或取消"),
        at: Number(task["updated_at"] ?? task["created_at"] ?? 0) || 0, count: 1,
      });
    }
  } catch {
    /* 任务库不可用时只返回交互类待处理 */
  }
  return out;
}
route("/api/pending", ["GET"])(async (h) => (jsonResponse({
  ok: true, pending: sessionStatus.snapshot(), items: pendingCenterItems(),
}, 200, h.req)
));
/** 模型连接测试（新手引导 / 排错用）：用已保存的聊天配置发一条极短请求，
    验证接口地址、密钥与模型名是否可用；不修改任何配置。 */
route("/api/chat/test")(async (h) => {
  const cfg = loadConfig();
  const [key, url, model] = getApiConf("chat", cfg);
  if (!key || !model) {
    return jsonResponse({ ok: false, error: "请先在「设置 → 模型接入」填写 API 密钥与模型名并保存" }, 200, h.req);
  }
  try {
    const started = Date.now();
    const reply = await quickChat({
      apiKey: key, apiUrl: url, apiModel: model,
      messages: [{ role: "user", content: "只回复 OK 两个字母" }],
      maxTokens: 8, source: "chat_test", useCache: false, tries: 1, timeoutSec: 25, cfg,
    });
    return jsonResponse({
      ok: true, model, ms: Date.now() - started, reply: String(reply ?? "").trim().slice(0, 60),
    }, 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: String((e as Error).message || e).slice(0, 260) }, 200, h.req);
  }
});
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
      try {
        send(": connected\n\n");
        try {
          send("data: " + JSON.stringify({
            type: "session_pending_snapshot", pending: sessionStatus.snapshot(),
            items: pendingCenterItems(),
          }) + "\n\n");
        } catch (e) {
          console.log(`[事件] 待办快照发送失败：${(e as Error).message}`);
        }
        for (;;) {
          const obj = await nextEvent(sub, HEARTBEAT_SEC * 1000);
          send(obj === "ping" ? ": ping\n\n" : "data: " + JSON.stringify(obj) + "\n\n");
        }
      } catch {
        /* 连接断开 */
      } finally {
        // enqueue 抛错 / 客户端断开时 cancel 不一定被调用：任何退出路径都必须退订
        eventsBus.unsubscribe(sub);
      }
    }, cancel() {
      eventsBus.unsubscribe(sub);
      try { sub.wake?.(); } catch { /* 唤醒挂起的 nextEvent，让它尽快退出 */ }
    },
  });
  return new Response(stream, {
    status: 200, headers: {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
      Connection: "close",
    },
  });
});
route("/api/app/info")((h) => {
  // 迁移期注：Python 版返回解释器版本；TS 版返回 Bun 版本，字段名保持不变
  return jsonResponse({
      ok: true, version: APP_VERSION, data_dir: DATA_DIR,
      python: `bun ${Bun.version}`,
      platform: `${process.platform} ${release()}`,
    }, 200, h.req,);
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
      500, h.req,);
  }
  return jsonResponse({
      ok: true, id: s.id, created, path, sessions: slimSessions(loadSessions(false)),
      context: currentContext(loadSessions()),
    }, 200, h.req,);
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
  return jsonResponse({ ok: true, ...observeSummary(days, subject, topic, limit) }, 200, h.req,);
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
    return jsonResponse({ ok: false, error: "只能打开当前会话用过的目录" }, 403, h.req,);
  }
  if (process.platform !== "win32") {
    return jsonResponse({ ok: false, error: "当前系统不支持打开文件夹" }, 500, h.req);
  }
  try {
    Bun.spawn({ cmd: ["explorer.exe", target], stdout: "ignore", stderr: "ignore" });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `打开失败：${(err as Error).message}` },
      500, h.req,);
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
      500, h.req,);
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
  return jsonResponse({
      ok: true, storage, runtime: {
        active_streams: activeStreamCount(), sse_jobs: 0, events_last: 0, json_cache: 0,
      }, timing: {},
    }, 200, h.req,);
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

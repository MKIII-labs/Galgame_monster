/**
 * TS 后端入口：唯一常驻后端。
 *
 * 静态资源、`/share/`、`/archify/` 与全部 `/api/*` 都由本进程处理；
 * Python 仅作为插件生态运行时按需拉起，不再参与 HTTP 服务。
 * 启动：bun run apps/server/src/index.ts
 * 环境变量：GM_PORT（默认 52666）、GM_TOKEN（默认随机）、GM_ROOT / GM_DATA_DIR。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostOk, jsonResponse, makeCtx, sameOriginOk, textResponse } from "./http.ts";
import { flushSessionCaches } from "./domain/sessions.ts";
import { get, notFound } from "./router.ts";
import * as share from "./domain/share/index.ts";
import { readForView } from "./domain/archify.ts";
import { installProcessGuards } from "./domain/runtimeGuards.ts";
// 副作用注册
import "./api/notes.ts";
import "./api/kb.ts";
import "./api/knowledge.ts";
import "./api/sessions.ts";
import "./api/settings.ts";
import "./api/state.ts";
import "./api/system.ts";
import "./api/config.ts";
import "./api/profile.ts";
import "./api/chat.ts";
import "./api/context.ts";
import "./api/agent.ts";
import "./api/misc.ts";
import "./api/activity.ts";
import "./api/memory.ts";
import "./api/sandbox.ts";
import "./api/changes.ts";
import "./api/git.ts";
import "./api/anno.ts";
import "./api/agents.ts";
import "./api/storage.ts";
import "./api/backup.ts";
import "./api/diagnostics.ts";
import "./api/scene.ts";
import "./api/skills.ts";
import "./api/ask.ts";
import "./api/compose.ts";
import "./api/market.ts";
import "./api/share.ts";
import "./api/calendar.ts";
import "./api/agenda.ts";
import "./api/work.ts";
import "./api/workflow.ts";
import "./api/trajectory.ts";
import "./api/ide.ts";
import "./api/reader.ts";
import "./api/debug.ts";
import "./api/codeindex.ts";
import "./api/plugins.ts";
import "./api/mcp.ts";
import "./api/explore.ts";
import "./api/hall_stock.ts";
import "./api/hall_interview.ts";
import "./api/hall_geo.ts";
import "./api/hall_math.ts";
import "./api/balance.ts";
import "./api/attach.ts";
import "./api/winframe.ts";
import "./api/tasks.ts";
import "./api/speech.ts";
import "./api/mobile.ts";
import { recover } from "./domain/taskEngine.ts";
import { startScheduler } from "./domain/scheduler.ts";
import { startBackupAuto } from "./domain/backupAuto.ts";
import { reconcileReminderTasks } from "./domain/reminderSync.ts";
import { setServerRuntime } from "./domain/runtime.ts";
import { tick } from "./domain/workflow.ts";
import { loadConfig, saveConfig } from "./domain/config.ts";
import * as memory from "./domain/memory.ts";
import { findSession, loadSessions, startupRecover } from "./domain/sessions.ts";
import { activeSids, flushActiveCheckpoints } from "./domain/chat/runtime.ts";
import { sweepUploads } from "./domain/uploads.ts";
import { pruneReaderCache, pruneSessionBackups } from "./domain/cachePrune.ts";
import { autoMaintenance } from "./api/storage.ts";
import { DATA_DIR } from "@gm/shared";
import { ensureMigrated } from "./domain/settings.ts";
import { seedDefaults as seedSkillDefaults } from "./domain/skills.ts";
import { registerPluginCapabilities } from "./domain/pluginManager.ts";
import { findSenseVoiceModelFiles, speechEngine } from "./domain/speech.ts";
import { sttWarmup } from "./domain/stt.ts";
import { serveStatic } from "./static.ts";
export const TOKEN = process.env.GM_TOKEN || randomBytes(18).toString("base64url");
const PORT = Number.parseInt(process.env.GM_PORT ?? "52666", 10);
const HOST = process.env.GM_HOST ?? "127.0.0.1";
// 先装兜底再启动服务：未处理的异步异常不能让整个后端静默退出
installProcessGuards();
// 整程序重启（含托盘退出后再启动）后的首屏固定 Solo；
// 同一进程内刷新 / 重开窗口仍沿用上次模式（之后的切换会重新写回配置）。
try {
  const bootCfg = loadConfig();
  if (String(bootCfg["ui_mode"] || "") !== "solo") {
    bootCfg["ui_mode"] = "solo";
    saveConfig(bootCfg);
    console.log("[界面] 程序重启：首屏模式重置为 solo");
  }
} catch (e) {
  console.log(`[界面] 首屏模式重置失败：${(e as Error).message}`);
}
/** 首页首帧注入用的当前模式：只接受前端支持的枚举，非法值回退 solo。 */
function currentUiMode(): string {
  try {
    const m = String(loadConfig()["ui_mode"] || "solo").trim();
    return ["ide", "hall", "work", "plugins", "solo"].includes(m) ? m : "solo";
  } catch {
    return "solo";
  }
}
/** 首屏是否直接有历史消息：注入给前端，避免先画空态再替换造成 CLS。 */
function bootHasMessages(): boolean {
  try {
    const data = loadSessions(false);
    const s = findSession(data, data.current) as unknown as
      { messages?: unknown[] } | null;
    return !!(s && Array.isArray(s.messages) && s.messages.length > 0);
  } catch {
    return false;
  }
}
function handle(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (req.method === "OPTIONS") return textResponse("forbidden", 403);
  if (req.method === "GET" || req.method === "HEAD") {
    const host = req.headers.get("Host") ?? "";
    // 首屏与静态资源同样校验 Host：否则 DNS rebinding 可读取注入了 TOKEN 的首页。
    if (!hostOk(host)) return textResponse("forbidden", 403);
    if (path === "/" || path === "/index.html" || path === "/legacy" || path === "/legacy/"
        || path === "/legacy/index.html") {
      return serveStatic("index.html", TOKEN, req, currentUiMode(), bootHasMessages());
    }
    if (path.startsWith("/static/")) return serveStatic(path.slice("/static/".length), TOKEN, req);
    // 分享导出产物：文件名是随机 id，链接即凭证（与 Python 版一致）
    if (path.startsWith("/share/export/")) {
      if (!hostOk(host)) return textResponse("forbidden", 403);
      try {
        const name = decodeURIComponent(path.slice("/share/export/".length));
        if (!share.EXPORT_RE.test(name)) return textResponse("not found", 404);
        const data = readFileSync(join(share.EXPORT_DIR, name));
        const ctype = name.endsWith(".html")
          ? "text/html; charset=utf-8"
          : name.endsWith(".png") ? "image/png" : "application/octet-stream";
        return new Response(data, {
          status: 200, headers: { "Content-Type": ctype, "Content-Length": String(data.length) },
        });
      } catch {
        return textResponse("not found", 404);
      }
    }
    // 分享预览页
    if (path.startsWith("/share/")) {
      if (!hostOk(host)) return textResponse("forbidden", 403);
      try {
        const data = share.read(decodeURIComponent(path.slice("/share/".length)));
        if (!data) return textResponse("not found", 404);
        return new Response(data, {
          status: 200, headers: {
            "Content-Type": "text/html; charset=utf-8", "Content-Length": String(data.length),
          },
        });
      } catch {
        return textResponse("not found", 404);
      }
    }
    // 对话内嵌图卡：iframe 带不了 token，URL 即凭证
    if (path.startsWith("/archify/")) {
      if (!hostOk(host)) return textResponse("forbidden", 403);
      try {
        const rest = decodeURIComponent(path.slice("/archify/".length));
        const cut = rest.indexOf("/");
        const sid = cut === -1 ? rest : rest.slice(0, cut);
        const rel = cut === -1 ? "" : rest.slice(cut + 1);
        const data = readForView(sid, rel);
        if (!data) return textResponse("not found", 404);
        return new Response(data, {
          status: 200, headers: {
            "Content-Type": "text/html; charset=utf-8", "Content-Length": String(data.length), "Cache-Control": "no-store",
          },
        });
      } catch {
        return textResponse("not found", 404);
      }
    }
  }
  if (!path.startsWith("/api/")) return textResponse("not found", 404);
  const origin = req.headers.get("Origin") ?? "";
  const host = req.headers.get("Host") ?? "";
  if (!hostOk(host) || req.headers.get("X-Auth-Token") !== TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 403, req);
  }
  if (!sameOriginOk(origin, host)) {
    return jsonResponse({ error: "forbidden origin" }, 403, req);
  }
  const h = makeCtx(req);
  const fn = get(req.method, path);
  if (!fn) return notFound(h);
  return fn(h);
}
// 工作台数据库：建表幂等；上次没跑完的任务统一转 paused，不自动重跑
try {
  recover();
} catch (e) {
  console.log(`[工作台] 数据库初始化失败：${(e as Error).message}`);
}
// 后台调度由 TS 独占：Python 不再启动 scheduler（阶段 2 已移除其调度职责）。
try {
  startScheduler();
} catch (e) {
  console.log(`[调度] 启动失败：${(e as Error).message}`);
}
// 自动备份定时检查（空闲窗口 + 变化指纹；失败不影响服务启动）
try {
  startBackupAuto();
} catch (e) {
  console.log(`[备份] 自动备份启动失败：${(e as Error).message}`);
}
// 启动后清理一次历史残留（删掉的旧提醒仍留在任务计划程序里）；延后避开首屏。
setTimeout(() => {
  try {
    reconcileReminderTasks();
  } catch (e) {
    console.log(`[提醒] 启动清理失败：${(e as Error).message}`);
  }
}, 3000);
// 定时工作流：每 30 秒补一次 next_run / 触发到点的流程
setInterval(() => {
  try {
    tick();
  } catch (e) {
    console.log(`[工作流] 定时检查失败：${(e as Error).message}`);
  }
}, 30_000);
let server: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({
    port: PORT, hostname: HOST, idleTimeout: 60, async fetch(req) {
      try {
        return await handle(req);
      } catch (err) {
        console.log(`[服务] ${new URL(req.url).pathname} 出错：${(err as Error).stack || err}`);
        try {
          return jsonResponse({ error: String((err as Error).message ?? err) }, 500, req);
        } catch {
          return textResponse("server error", 500);
        }
      }
    },
  });
} catch (err) {
  // 端口占用等启动失败直接明确退出，避免半启动状态继续跑并刷 uncaughtException
  console.error(`[ts] 启动失败（端口 ${PORT}）：${(err as Error).message ?? err}`);
  process.exit(1);
}
console.log(`[ts] serving ${server.port} (token ${TOKEN.length} chars)`);
setServerRuntime(server.port ?? 0, TOKEN);
// 大会话的物化缓存延后写盘：退出前刷一次，避免丢掉最后一次落库。
process.on("beforeExit", () => {
  try { flushActiveCheckpoints(); } catch { /* 忽略 */ }
  try { flushSessionCaches(); } catch { /* 忽略 */ }
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    // 优雅退出前先把正在生成的流落一份当前快照，避免 Ctrl+C / SIGTERM 丢整条回复
    try { flushActiveCheckpoints(); } catch { /* 忽略 */ }
    try { flushSessionCaches(); } catch { /* 忽略 */ }
    process.exit(0);
  });
}
// 启动维护：延迟 2 秒，避开首屏请求与「刚启动就上传附件」的时间窗。
// 对齐 Python create_server 里的记忆索引 / 会话恢复 / 附件清理 / 存储压缩。
setTimeout(async () => {
  try {
    if (speechEngine() === "sensevoice") {
      const files = findSenseVoiceModelFiles();
      if (files) {
        sttWarmup({ model: String(files["model"]), tokens: String(files["tokens"]) })
          .catch((e) => console.log(`[语音] 模型预热失败：${(e as Error)?.message ?? e}`));
      }
    }
  } catch (e) {
    console.log(`[语音] 模型预热失败：${(e as Error).message}`);
  }
  try {
    const m = ensureMigrated();
    if (m.migrated) console.log("[设置] 配置迁移完成");
  } catch (e) {
    console.log(`[设置] 配置迁移失败：${(e as Error).message}`);
  }
  try {
    const n = seedSkillDefaults();
    if (n) console.log(`[Skill] 已播种 ${n} 个预设`);
  } catch (e) {
    console.log(`[Skill] 预设播种失败：${(e as Error).message}`);
  }
  try {
    memory.reindex();
    console.log("[记忆] 索引重建完成");
  } catch (e) {
    console.log(`[记忆] 索引重建失败：${(e as Error).message}`);
  }
  try {
    const n = await registerPluginCapabilities();
    if (n) console.log(`[插件] 已接入 ${n} 个工具能力`);
  } catch (e) {
    console.log(`[插件] 工具能力注册失败：${(e as Error).message}`);
  }
  try {
    // 启动 2 秒内可能已有会话开始生成：正在跑的不能标成「上次运行中途退出」
    startupRecover(activeSids());
  } catch (e) {
    console.log(`[会话] 断点恢复失败：${(e as Error).message}`);
  }
  try {
    sweepUploads(600);
  } catch (e) {
    console.log(`[附件清理] 失败：${(e as Error).message}`);
  }
  try {
    const cache = pruneReaderCache(DATA_DIR);
    const baks = pruneSessionBackups(DATA_DIR);
    if (cache.removed || baks.removed) {
      console.log(`[缓存清理] 阅读器 ${cache.removed} 个文档 / ${cache.freed} 字节，会话备份 ${baks.removed} 份 / ${baks.freed} 字节`);
    }
  } catch (e) {
    console.log(`[缓存清理] 失败：${(e as Error).message}`);
  }
  try {
    autoMaintenance(loadConfig() as Record<string, unknown>);
  } catch (e) {
    console.log(`[存储] 自动压缩失败：${(e as Error).message}`);
  }
}, 2000);
// 手机访问：不再开机自启；只在设置页点「开启」时由 /api/mobile/enable 启动。

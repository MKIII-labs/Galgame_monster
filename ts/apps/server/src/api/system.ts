/** 退出保护：查询活跃生成 / 退出前落盘活跃流检查点（Electron 退出流程用）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { activeSids, flushActiveCheckpoints } from "../domain/chat/runtime.ts";
import { flushSessionCaches } from "../domain/sessions.ts";

route("/api/system/active", ["GET"])((h) => {
  const streaming = activeSids();
  return jsonResponse({ streaming, count: streaming.length }, 200, h.req);
});

route("/api/system/prepare-exit", ["POST"])((h) => {
  const active = activeSids().length;
  const flushed = flushActiveCheckpoints();
  try {
    flushSessionCaches();
  } catch {
    /* 缓存刷盘失败不阻塞退出：事件日志本身已同步追加 */
  }
  return jsonResponse({ ok: true, active, flushed }, 200, h.req);
});

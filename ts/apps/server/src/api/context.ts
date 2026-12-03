/**
 * 上下文压缩接口：对齐 app/api/kb.py 的 _api_context_compress / _summary / _restore。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  currentContext, lastInputDetail, manualKeepBudget, keepFromByTokens, summaryInfo,
} from "../domain/context.ts";
import { getApiConf, loadConfig } from "../domain/config.ts";
import {
  beginCompress, compressBusy, compressHistory, compressStopEvent, endCompress,
  flushSummaryMemory, restoreSummary, saveSummary,
} from "../domain/compress.ts";
import { findSession, loadSessions, mutateSession, slimSessions } from "../domain/sessions.ts";
import { streamAlive } from "../domain/chat/runtime.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function sessionOf(body: Dict): [Dict | null, { current: string; sessions: unknown[] }] {
  const data = loadSessions(false);
  const sid = str(body["session_id"]) || str(data.current);
  const s = findSession(data, sid) as unknown as Dict | null;
  return [s, { current: data.current, sessions: data.sessions }];
}

function statePayload(): Dict {
  const data = loadSessions(false);
  return {
    sessions: slimSessions(data),
    context: currentContext(data),
  };
}

route("/api/context/compress")(async (h) => {
  const body = await h.body();
  const [s] = sessionOf(body);
  if (!s) return jsonResponse({ ok: false, message: "会话不存在" }, 404, h.req);
  const sid = str(s["id"]);
  const reply = (ok: boolean, message: string): Response =>
    jsonResponse({ ok, message, ...statePayload() }, 200, h.req);
  if (compressBusy(sid)) return reply(false, "正在后台压缩，请稍后再试");
  // 生成中的会话不压缩：压缩用开始时的快照，生成结束落库会把它覆盖掉
  if (streamAlive(sid)) return reply(false, "该会话正在生成回复，请等这一轮结束后再压缩");

  const msgs = (s["messages"] as Dict[]) ?? [];
  const cut = Math.trunc(Number(s["summary_upto"]) || 0);
  const inputWindow = manualKeepBudget(msgs, cut, "", loadConfig());
  const keepFrom = keepFromByTokens(msgs, cut, inputWindow);
  if (keepFrom <= cut) {
    return reply(false, "可压缩的历史太少（需要更多较早的消息才能生成摘要，当前保留最近的部分）");
  }
  if (!getApiConf("chat")[0]) return reply(false, "尚未配置聊天 API 密钥，无法生成摘要");
  if (!beginCompress(sid)) return reply(false, "正在压缩，请稍后再试");
  try {
    // 允许 /api/stop 在手动压缩期间取消：compressHistory 会读到同一个 CANCEL 标记。
    const stop = compressStopEvent(sid);
    if (await compressHistory(s, { stop })) {
      if (saveSummary(sid, s)) {
        flushSummaryMemory(sid);
        return reply(true, "已压缩较早的历史对话");
      }
      return reply(false, "压缩期间历史发生了变化，本次摘要已放弃，请重试");
    }
    if (stop?.isSet()) return reply(false, "已取消压缩");
    return reply(false, "压缩失败，请稍后重试");
  } finally {
    endCompress(sid);
  }
});

route("/api/context/summary")(async (h) => {
  const body = await h.body();
  const [s] = sessionOf(body);
  if (!s) return jsonResponse({ ok: false, message: "会话不存在" }, 404, h.req);
  const info = summaryInfo(s);
  info["busy"] = compressBusy(str(s["id"]));
  info["context"] = currentContext(loadSessions(false));
  info["input"] = lastInputDetail(s);
  return jsonResponse({ ok: true, ...info }, 200, h.req);
});

route("/api/context/restore")(async (h) => {
  const body = await h.body();
  const [s] = sessionOf(body);
  if (!s) return jsonResponse({ ok: false, message: "会话不存在" }, 404, h.req);
  const sid = str(s["id"]);
  let restored = 0;
  mutateSession(sid, (sess) => {
    const row = sess as unknown as Dict;
    restored = restoreSummary(row);
    if (!restored) return "noop";
    row["updated_at"] = Date.now() / 1000;
    return "";
  });
  return jsonResponse({
    ok: Boolean(restored),
    restored,
    message: restored ? `已恢复 ${restored} 条原文` : "当前没有可恢复的压缩记录",
    ...statePayload(),
  }, 200, h.req);
});

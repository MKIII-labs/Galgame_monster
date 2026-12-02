/**
 * 调试会话 API：启动 / 断点 / 单步 / 调用栈 / 变量 / 求值 / 停止。
 * 对齐 app/api/debugger.py；Node 走 CDP，Python 走 debugpy（DAP）。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanSandbox } from "../domain/agent.ts";
import { action, evaluate, setBreakpoints, start, state, stop } from "../domain/debugger.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function sessionId(body: Dict): string {
  const sid = str(body["session_id"] ?? body["sid"]).trim();
  if (sid) return sid;
  try {
    return str((loadSessions(false) as Dict)["current"] ?? "");
  } catch {
    return "";
  }
}

function bad(msg: string, code = 400): Response {
  return jsonResponse({ ok: false, error: msg }, code);
}

function sessionSandbox(body: Dict): { sandbox: string } | Response {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  return { sandbox: cleanSandbox((s as unknown as Dict)["sandbox"]) };
}

route("/api/debug/start")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const sid = sessionId(body);
  if (!sid) return bad("缺少会话 id");
  try {
    const res = await start(
      sid, g.sandbox, body["program"] ?? "", body["args"] ?? [], {
        language: str(body["language"]),
        breakpoints: (body["breakpoints"] ?? {}) as Dict,
        stopOnEntry: Boolean(body["stop_on_entry"]),
      },
    );
    return jsonResponse(res, 200, h.req);
  } catch (e) {
    return bad((e as Error).message);
  }
});

route("/api/debug/state")(async (h) => {
  const sid = sessionId(await h.body());
  if (!sid) return bad("缺少会话 id");
  try {
    return jsonResponse(await state(sid), 200, h.req);
  } catch (e) {
    return bad((e as Error).message);
  }
});

route("/api/debug/breakpoints")(async (h) => {
  const body = await h.body();
  const sid = sessionId(body);
  if (!sid) return bad("缺少会话 id");
  try {
    return jsonResponse(
      await setBreakpoints(sid, (body["breakpoints"] ?? {}) as Dict), 200, h.req,
    );
  } catch (e) {
    return bad((e as Error).message);
  }
});

route("/api/debug/action")(async (h) => {
  const body = await h.body();
  const sid = sessionId(body);
  if (!sid) return bad("缺少会话 id");
  try {
    return jsonResponse(await action(sid, str(body["action"])), 200, h.req);
  } catch (e) {
    return bad((e as Error).message);
  }
});

route("/api/debug/evaluate")(async (h) => {
  const body = await h.body();
  const sid = sessionId(body);
  if (!sid) return bad("缺少会话 id");
  try {
    return jsonResponse(
      await evaluate(sid, str(body["expression"]), str(body["frame_id"])), 200, h.req,
    );
  } catch (e) {
    return bad((e as Error).message);
  }
});

route("/api/debug/stop")(async (h) => {
  const sid = sessionId(await h.body());
  if (!sid) return bad("缺少会话 id");
  try {
    return jsonResponse(stop(sid), 200, h.req);
  } catch (e) {
    return bad((e as Error).message);
  }
});

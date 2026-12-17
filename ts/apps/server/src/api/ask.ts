/**
 * 划词问答接口：对齐 app/api/aside.py。
 *
 * 覆盖三种来源：chat（对话 / 编辑器旁注）、notes（笔记预览）、reader（PDF）。
 * 刻意不走 /api/chat：那条链路同会话串行、会写消息与轨迹；这里只要一次轻量调用。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { effectiveOutputCap, getApiConf, loadConfig } from "../domain/config.ts";
import { buildMessages } from "../domain/aside.ts";
import * as store from "../domain/asideStore.ts";
import { pyDumps } from "../domain/llm/providers.ts";
import { streamChat } from "../domain/llm/stream.ts";

type Dict = Record<string, unknown>;

const ACTIVE = new Map<string, number>();
const MAX_PER_SESSION = 1;
const MAX_GLOBAL = 4;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** SSE 头与 /api/events 保持一致。 */
const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  "X-Accel-Buffering": "no",
  Connection: "close",
};

function enter(sid: string): string {
  if ((ACTIVE.get(sid) ?? 0) >= MAX_PER_SESSION) {
    return "这个会话已经有一条划词问答在回答，等它结束或先关掉";
  }
  let total = 0;
  for (const n of ACTIVE.values()) total += n;
  if (total >= MAX_GLOBAL) return "同时进行的划词问答太多，稍后再试";
  ACTIVE.set(sid, (ACTIVE.get(sid) ?? 0) + 1);
  return "";
}

function leave(sid: string): void {
  const n = (ACTIVE.get(sid) ?? 1) - 1;
  if (n > 0) ACTIVE.set(sid, n);
  else ACTIVE.delete(sid);
}

/** 作用域：前端显式传 scope；否则按来源回退到会话 / 文档。 */
function scopeOf(body: Dict): string {
  const scope = String(body["scope"] ?? "").trim();
  if (scope) return store.normScope(scope);
  const source = String(body["source"] || "chat");
  const doc = String(body["doc_key"] ?? "").trim();
  if ((source === "notes" || source === "reader") && doc) {
    return store.normScope("doc:" + doc);
  }
  return store.normScope("session:" + String(body["session_id"] ?? "_"));
}

function threadsOp(bodyIn: unknown): Dict {
  const body = isDict(bodyIn) ? bodyIn : {};
  const scope = scopeOf(body);
  const op = String(body["op"] ?? "list");
  if (op === "list") {
    return { ok: true, scope, threads: store.listThreads(scope) };
  }
  if (op === "create") {
    const t = store.createThread(scope, body["selection"] ?? {}, {
      includeMessage: Boolean(body["include_message"]),
      messageText: String(body["message_text"] ?? ""),
      title: String(body["title"] ?? ""),
      source: String(body["source"] || "chat"),
      anchor: String(body["anchor"] ?? ""),
      docKey: String(body["doc_key"] ?? ""),
    });
    return { ok: true, scope, thread: t };
  }
  if (op === "rename") {
    const t = store.renameThread(scope, body["thread_id"], body["title"]);
    return { ok: Boolean(t), scope, thread: t };
  }
  if (op === "delete") {
    return { ok: store.deleteThread(scope, body["thread_id"]), scope };
  }
  return { ok: false, error: `未知操作：${op}` };
}

function bad(h: { req: Request }, msg: string, code: number) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

function streamAnswer(h: { req: Request }, bodyIn: unknown): Response {
  const body: Dict = { ...(isDict(bodyIn) ? bodyIn : {}) };
  const scope = scopeOf(body);
  const tid = String(body["thread_id"] ?? "");
  const thread = tid ? store.getThread(scope, tid) : null;
  if (thread) {
    // 线程的主上下文以服务端为准，前端只负责追加当前问题
    body["selection"] = thread["selection"] ?? {};
    body["include_message"] = thread["include_message"] ?? false;
    body["message_text"] = thread["message_text"] ?? "";
    body["history"] = ((thread["history"] as unknown[]) ?? [])
      .filter(isDict)
      .map((x) => ({ q: x["q"], a: x["a"] }));
    body["source"] = thread["source"] ?? body["source"] ?? "chat";
  }
  const source = String(body["source"] || "chat");
  const cfg = loadConfig();
  if (cfg["aside_enabled"] === false) {
    return bad(h, "划词问答已在设置里关闭", 403);
  }
  const msgs = buildMessages(body);
  if (!msgs.length) return bad(h, "选中内容或问题为空", 400);
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  if (!apiKey) return bad(h, "请先在「设置 → 模型接入」填写密钥", 400);
  const model = String(cfg["aside_model"] ?? "").trim() || apiModel;
  // 旁注 / 划词问答与主聊天共用输出上限设置（chat_max_tokens 与上下文比例上限），不再单独设 aside_max_tokens
  const maxTokens = effectiveOutputCap(null, cfg);
  const sid = String(body["session_id"] || scope);
  const why = enter(sid);
  if (why) return bad(h, why, 429);

  const enc = new TextEncoder();
  let stop = false;
  const answer: string[] = [];
  const stream = new ReadableStream<Uint8Array>({
    async start(ctl) {
      let closed = false;
      const send = (obj: Dict): void => {
        if (closed) return;
        try {
          ctl.enqueue(enc.encode("data: " + pyDumps(obj) + "\n\n"));
        } catch {
          stop = true;
        }
      };
      try {
        send({ type: "start", model, thread_id: tid, source });
        const res = await streamChat(apiKey, apiUrl, model, msgs, {
          emit: (ev) => send(ev),
          onVisible: (text) => {
            answer.push(String(text ?? ""));
            send({ type: "delta", text });
          },
          allowTool: false, // 划词问答永远不调工具
          shouldStop: () => stop,
          maxTokens: maxTokens || null,
        });
        if (thread) store.appendQa(scope, tid, body["question"], answer.join(""));
        send({ type: "done", usage: res?.usage ?? {}, model, thread_id: tid });
      } catch (err) {
        send({ type: "error", message: `问答失败：${(err as Error).message}` });
      } finally {
        leave(sid);
        closed = true;
        try {
          ctl.close();
        } catch {
          /* ignore */
        }
      }
    },
    cancel() {
      stop = true;
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

route("/api/ask/threads")(async (h) => {
  return jsonResponse(threadsOp(await h.body()), 200, h.req);
});

route("/api/ask/stream")(async (h) => {
  return streamAnswer(h, await h.body());
});

route("/api/aside/threads")(async (h) => {
  const body = await h.body();
  if (!("scope" in body)) {
    body["scope"] = store.normScope("session:" + String(body["session_id"] ?? "_"));
  }
  return jsonResponse(threadsOp(body), 200, h.req);
});

route("/api/aside/stream")(async (h) => {
  const body = await h.body();
  if (!("source" in body)) body["source"] = "chat";
  return streamAnswer(h, body);
});

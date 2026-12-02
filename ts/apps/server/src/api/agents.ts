/** 子代理管理接口：对齐 app/api/agents.py（list / get / save / toggle / delete）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  ALLOWED_TOOLS,
  AgentDefError,
  WRITE_TOOLS,
  deleteAgent,
  getAgent,
  listAgents,
  saveAgent,
  setAgentEnabled,
} from "../domain/agentDefs.ts";

function bad(h: { req: Request }, msg: string, code = 400) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

route("/api/agents")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();

  if (op === "list") {
    return jsonResponse(
      {
        ok: true,
        agents: listAgents(),
        tools: [...ALLOWED_TOOLS].sort(),
        write_tools: [...WRITE_TOOLS].sort(),
      },
      200,
      h.req,
    );
  }

  if (op === "get") {
    const aid = String(body["id"] ?? "").trim();
    let spec;
    try {
      spec = getAgent(aid);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
    if (!spec) return bad(h, `找不到子代理：${aid}`, 404);
    return jsonResponse({ ok: true, agent: spec }, 200, h.req);
  }

  if (op === "save") {
    const aid = String(body["id"] ?? "").trim();
    const text = String(body["text"] ?? "");
    let spec;
    try {
      spec = saveAgent(aid, text, Boolean(body["create"]), String(body["old_id"] ?? ""));
    } catch (err) {
      if (err instanceof AgentDefError) return bad(h, err.message);
      return bad(h, `保存失败：${(err as Error).message}`, 500);
    }
    return jsonResponse({ ok: true, agent: spec, agents: listAgents() }, 200, h.req);
  }

  if (op === "toggle") {
    const aid = String(body["id"] ?? "").trim();
    let spec;
    try {
      spec = setAgentEnabled(aid, Boolean(body["enabled"]));
    } catch (err) {
      if (err instanceof AgentDefError) return bad(h, err.message);
      return bad(h, `保存失败：${(err as Error).message}`, 500);
    }
    return jsonResponse({ ok: true, agent: spec, agents: listAgents() }, 200, h.req);
  }

  if (op === "delete") {
    const aid = String(body["id"] ?? "").trim();
    const removed = deleteAgent(aid);
    return jsonResponse({ ok: true, removed, agents: listAgents() }, 200, h.req);
  }

  return bad(h, `未知操作：${op}`);
});

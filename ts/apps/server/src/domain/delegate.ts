/**
 * delegate：把任务派给可配置的只读子代理团队。对齐 app/delegate.py。
 *
 * 只做「解析定义 → explore.run / startBackground → 拼回灌文本」；
 * 工具执行、审批、搜索、事件流由 explore 的 ctx 注入。
 */
import { getAgent } from "./agentDefs.ts";
import * as explore from "./explore.ts";
import type { ExploreCtx, RoleSpec } from "./explore.ts";

type Dict = Record<string, unknown>;

export interface ResolveResult {
  roles: Record<string, RoleSpec>;
  questions: Dict[];
  bad: string[];
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** 把 agent 定义转成 explore 需要的角色配置（对齐 agent_defs.role_spec）。 */
export function roleSpecOf(spec: Dict): RoleSpec {
  const tools = Array.isArray(spec["effective_tools"]) && (spec["effective_tools"] as unknown[]).length
    ? (spec["effective_tools"] as unknown[]) : (spec["tools"] as unknown[] ?? []);
  return {
    name: str(spec["name"] || spec["id"]),
    tools: tools.map((x) => str(x)).filter(Boolean),
    disallowed_tools: (Array.isArray(spec["disallowed_tools"]) ? spec["disallowed_tools"] as unknown[] : [])
      .map((x) => str(x)).filter(Boolean),
    mcp_servers: (Array.isArray(spec["mcp_servers"]) ? spec["mcp_servers"] as unknown[] : [])
      .map((x) => str(x)).filter(Boolean),
    prompt: str(spec["prompt"]),
    model: str(spec["model"]),
    allow_write: str(spec["permission"] || "readonly") === "write",
    max_turns: Math.trunc(Number(spec["max_turns"] ?? 0)) || 8,
  };
}

/** [{agent, task}] -> (roles, questions, problems)。 */
export function resolve(
  raw: unknown,
  limit = 12,
  sandbox = "",
): ResolveResult {
  const roles: Record<string, RoleSpec> = {};
  const questions: Dict[] = [];
  const bad: string[] = [];
  const items = Array.isArray(raw) ? raw : (isDict(raw) ? [raw] : []);
  for (const item of items.slice(0, Math.max(1, limit))) {
    if (!isDict(item)) continue;
    const aid = str(item["agent"]).trim();
    const task = str(item["task"]).trim();
    if (!aid || !task) continue;
    let spec: Dict | null = null;
    try {
      spec = getAgent(aid, sandbox) as unknown as Dict | null;
    } catch (e) {
      bad.push(`${aid}：${(e as Error).message}`);
      continue;
    }
    if (!spec) {
      bad.push("未知或已停用：" + aid);
      continue;
    }
    roles[aid] = roleSpecOf(spec);
    questions.push({ agent: aid, task });
  }
  return { roles, questions, bad };
}

/** 单次最多派几个：配置 agent_explore_max，硬上限 12。 */
function limitOf(ctx: ExploreCtx | null | undefined): number {
  const n = Math.trunc(Number((ctx ?? {})["maxAgents"] ?? 0)) || 0;
  if (n <= 0) return 12;
  return Math.max(1, Math.min(n, 12));
}

function stageText(res: Dict): string {
  const rows = Array.isArray(res["results"]) ? (res["results"] as Dict[]) : [];
  if (rows.length && rows[0]["text"]) return str(rows[0]["text"]);
  return explore.formatResults(res);
}

/** 串行交接：上一阶段的结论作为下一阶段的背景。 */
async function runPipeline(
  ids: string[],
  task: string,
  ctx: ExploreCtx,
): Promise<{ text: string; batch: string; ok: boolean; tokens: number }> {
  const outs: string[] = [];
  let prior = "";
  let batch = "";
  let okAll = true;
  let tokens = 0;
  for (let i = 0; i < Math.min(ids.length, 6); i += 1) {
    const aid = ids[i];
    const stageTask = i === 0 ? task : `${task}\n\n上一步输出：\n${prior.slice(0, 2000)}`;
    const { roles, questions, bad } = resolve(
      [{ agent: aid, task: stageTask }], 1, str(ctx["sandbox"]),
    );
    if (!questions.length) {
      outs.push(`### ${i + 1}. ${aid}\n失败：${bad.join("；") || "无法解析"}`);
      okAll = false;
      break;
    }
    const c: ExploreCtx = {
      ...ctx, roles, allowWrite: false,
      group: str(ctx["group"]) || "串行小队",
    };
    if (prior) c.parentBrief = prior.slice(0, 4000);
    const res = await explore.run({ goal: task, agents: questions }, c);
    const text = stageText(res);
    outs.push(`### ${i + 1}. ${aid}\n${text || "（没有输出）"}`);
    prior = text || prior;
    batch = str(res["batch"]) || batch;
    tokens += Math.trunc(Number(res["tokens"] ?? 0)) || 0;
    if (!res["ok"]) {
      okAll = false;
      break;
    }
  }
  return { text: outs.join("\n\n"), batch, ok: okAll, tokens };
}

/** 执行一次 delegate 调用（对齐 app/delegate.py 的 run）。 */
export async function run(args: unknown, ctxIn: ExploreCtx = {}): Promise<Dict> {
  const a = isDict(args) ? args : {};
  const ctx: ExploreCtx = { ...ctxIn };
  const pipeline = a["pipeline"];
  if (Array.isArray(pipeline) && pipeline.length) {
    if (Boolean(a["background"])) {
      return {
        ok: false, text: "", batch: "", agents: [], bad: [], tokens: 0,
        error: "pipeline 暂不支持后台运行",
      };
    }
    const ids = pipeline.map((x) => str(x).trim()).filter(Boolean);
    const task = str(a["task"] || a["goal"]).trim();
    if (!ids.length || !task) {
      return {
        ok: false, text: "", batch: "", agents: [], bad: [], tokens: 0,
        error: "pipeline 需要 pipeline=[agent...] 和 task",
      };
    }
    const out = await runPipeline(ids, task, ctx);
    let text = out.text;
    if (out.batch) text += `\n\n批次号 ${out.batch}（可用 explore_followup 追问最后一阶段）`;
    return {
      ok: out.ok, text, batch: out.batch,
      agents: ids.map((x) => ({ agent: x, task })), bad: [], tokens: out.tokens,
    };
  }
  const { roles, questions, bad } = resolve(
    a["agents"], limitOf(ctx), str(ctx["sandbox"]),
  );
  if (!questions.length) {
    return {
      ok: false, text: "", batch: "", agents: [], bad, tokens: 0,
      error: "没有可用的子代理。" + (bad.length ? "；" + bad.join("；") : ""),
    };
  }
  const c: ExploreCtx = {
    ...ctx, roles, allowWrite: false,
    group: str(ctx["group"]) || "子代理小队",
  };
  const payload = {
    goal: a["goal"] || "",
    agents: questions,
    deliverable: a["deliverable"] || "",
    verify: Boolean(a["verify"]),
    acceptance: a["acceptance"],
  };
  if (Boolean(a["background"])) {
    const started = explore.startBackground(payload, c);
    if (!started["ok"]) {
      return {
        ok: false, text: "", batch: "", agents: questions, bad, tokens: 0,
        error: str(started["error"]) || "后台启动失败",
      };
    }
    return {
      ok: true,
      text: `【delegate】已在后台启动批次 ${str(started["batch"])}（${questions.length} 个代理，只读）。`
        + "本回合继续做别的；用 explore_status 看进度，"
        + "explore_result 取结果，explore_cancel 取消。",
      batch: started["batch"], agents: questions, bad, tokens: 0,
    };
  }
  const res = await explore.run(payload, c);
  let text = explore.formatResults(res);
  // 可写代理并行时提醒一句：写入串行执行，同文件冲突会被标记
  const writers = questions
    .filter((q) => (roles[str(q["agent"])] ?? null)?.allow_write)
    .map((q) => str(q["agent"]));
  if (writers.length > 1) {
    text += `\n\n（写隔离：本批有 ${writers.length} 个可写代理（${writers.slice(0, 6).join("、")}），`
      + "写入串行执行；同一文件被多个代理修改会标记冲突，strict 模式下第二次写入会被拒绝。）";
  }
  const batch = str(res["batch"]);
  if (batch) text += `\n\n批次号 ${batch}（可用 explore_followup 在同一批子代理上追问）`;
  return {
    ok: Boolean(res["ok"]), text, batch, agents: questions, bad,
    tokens: Math.trunc(Number(res["tokens"] ?? 0)) || 0, result: res,
    error: str(res["error"]),
  };
}

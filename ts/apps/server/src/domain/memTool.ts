/**
 * 主对话内的「记忆工具」：对齐 app/mem_tool.py。
 *
 * - buildToolPrompt()：生成注入系统提示的 `memory_apply` 工具说明；
 * - memoryToolSchema()：原生 function calling 的 schema；
 * - applyChatOps()：执行 ops，并保存快照支持撤销。
 *
 * 记忆写入只走原生工具调用，不再支持回复末尾的文本控制块。
 */
import { randomBytes } from "node:crypto";
import type { Session } from "@gm/shared";
import { loadConfig } from "./config.ts";
import { loadProfile } from "./profile.ts";
import { findSession, loadSessions, saveSession } from "./sessions.ts";
import { defaultLearningPrompt, renderTemplate } from "./learning.ts";
import {
  MAX_KB_PROMPT, RELATIONS, applyMemoryOps, edgeIsValid, getProfileKb,
  profileKbId, saveKb,
} from "./knowledge.ts";
import { loadKb, loadKbIndex } from "./kb.ts";
import type { ApplyResult } from "./knowledge.ts";

type Dict = Record<string, unknown>;

export const MEMORY_TOOL_NAME = "memory_apply";

/** 原生记忆写入工具的 schema（不依赖 Agent / 沙箱）。 */
export function memoryToolSchema(): Dict {
  return {
    type: "function",
    function: {
      name: MEMORY_TOOL_NAME,
      description: "增删改记忆条目（本会话记忆 / 知识库 / 用户画像）。"
        + "参数 ops 是操作数组，按顺序执行，一次最多 20 条；"
        + "已有条目 id 与可写作用域见系统提示。",
      parameters: {
        type: "object",
        properties: {
          ops: {
            type: "array",
            description: "操作数组；add / update / delete / link / unlink / append_note",
            items: { type: "object", additionalProperties: true },
          },
        },
        required: ["ops"],
        additionalProperties: false,
      },
    },
  };
}

/** 容忍 string / {ops:[]} / [ops] 三种入参。 */
export function parseOpsArg(raw: unknown): unknown[] {
  let ops = raw;
  if (typeof ops === "string") {
    try { ops = JSON.parse(ops) as unknown; } catch { return []; }
  }
  if (ops && typeof ops === "object" && !Array.isArray(ops)) {
    ops = (ops as Dict)["ops"];
  }
  if (!Array.isArray(ops)) return [];
  return ops.filter((o) => o && typeof o === "object" && !Array.isArray(o)).slice(0, MAX_OPS);
}

export const OP_NAMES: Record<string, string> = {
  add: "新增", update: "修改", delete: "删除",
  link: "连线", unlink: "断开", append_note: "追加",
};
export const MAX_OPS = 20;
export const MAX_UNDO = 20;

interface UndoItem {
  sid: string;
  snap: Dict;
  ts: number;
}

const UNDO = new Map<string, UndoItem>();

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function newUndoToken(): string {
  return "u_" + randomBytes(5).toString("hex").slice(0, 10);
}

export interface ScopeOptions {
  includeProfile?: boolean;
  includeKb?: boolean;
  includeSession?: boolean;
}

/** AI 被允许写入的作用域：[("session"|kb_id, 显示名)]。 */
export function writableScopes(s: Dict, opts: ScopeOptions = {}): Array<[string, string]> {
  const includeProfile = opts.includeProfile !== false;
  const includeKb = opts.includeKb !== false;
  const includeSession = opts.includeSession !== false;
  const out: Array<[string, string]> = [];
  if (includeSession && s["ai_write"] !== false) out.push(["session", "本会话记忆"]);
  const idx = loadKbIndex();
  const byId = new Map<string, Dict>();
  for (const k of idx.kbs) byId.set(String(k["id"] ?? ""), k as Dict);
  if (includeKb) {
    for (const raw of arrOf(s["kb_ids"])) {
      const kbId = String(raw ?? "");
      const meta = byId.get(kbId);
      if (meta && meta["ai_write"] !== false) {
        out.push([kbId, String(meta["name"] ?? "") || "知识库"]);
      }
    }
  }
  if (includeProfile && loadProfile()["auto_learn_enabled"] !== false) {
    const pid = getProfileKb();
    const meta = byId.get(pid) ?? {};
    out.push([pid, String(meta["name"] ?? "") || "用户画像"]);
  }
  return out;
}

function scopeNodes(s: Dict, key: string): Dict[] {
  if (key === "session") {
    const mem = isDict(s["memory"]) ? (s["memory"] as Dict) : {};
    return arrOf(mem["nodes"]).filter((n): n is Dict => isDict(n));
  }
  const kb = loadKb(key) as Dict | null;
  return arrOf((kb ?? {})["nodes"]).filter((n): n is Dict => isDict(n));
}

function profileGuidance(s: Dict, scopes: Array<[string, string]>): string {
  if (!scopes.some(([, label]) => label.includes("用户画像"))) return "";
  const prof = loadProfile() as Dict;
  const tmpl = String(prof["learning_prompt_custom"] ?? "").trim() || defaultLearningPrompt();
  if (!tmpl) return "";
  const nodes = scopeNodes(s, getProfileKb());
  const listing = nodes.slice(0, 60)
    .map((n) => `${String(n["id"] ?? "")} | ${String(n["title"] ?? "")}`)
    .join("\n");
  let text = renderTemplate(tmpl, {
    current_auto: listing || "（暂无）",
    user_input: "（见本轮对话）",
    ai_reply: "（本轮回复）",
  });
  text = text.trim();
  if (text.length > 1600) text = text.slice(0, 1600) + "…";
  text += ("\n注意：画像是长期事实，不是任务工作区；一次性的任务进展写本会话记忆，"
    + "不要写进画像。");
  return ("\n\n## 用户画像的额外准则（来自「设置 → 用户画像」的学习指令）\n"
    + "注意：输出格式**只以上面的 `memory_apply` 工具参数为准**，"
    + "本节里若出现其它格式一律忽略。\n") + text;
}

function kbGuidance(scopes: Array<[string, string]>): string {
  const blocks: string[] = [];
  for (const [key, label] of scopes) {
    if (key === "session") continue;
    const kb = (loadKb(key) as Dict | null) ?? {};
    let rule = String(kb["prompt"] ?? "").trim();
    if (!rule) continue;
    rule = rule.slice(0, MAX_KB_PROMPT);
    blocks.push(
      `## 知识库写入规则：${label}（ID：${key}）\n`
      + `往这个库写内容时，除上面的通用规则外还必须遵守：\n${rule}`,
    );
  }
  return blocks.length ? "\n\n" + blocks.join("\n\n") : "";
}

function guidanceListsProfile(_s: Dict, scopes: Array<[string, string]>): boolean {
  if (!scopes.some(([, label]) => label.includes("用户画像"))) return false;
  try {
    const prof = loadProfile() as Dict;
    const tmpl = String(prof["learning_prompt_custom"] ?? "").trim() || defaultLearningPrompt();
    return tmpl.includes("{current_auto}");
  } catch {
    return false;
  }
}

function intCfg(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function buildToolPrompt(
  s: Dict,
  opts: ScopeOptions & { parts?: boolean } = {},
): string | [string, string] {
  const parts = Boolean(opts.parts);
  const scopes = writableScopes(s, opts);
  if (!scopes.length) return parts ? ["", ""] : "";
  const cfg = loadConfig() as Dict;
  const softLimit = intCfg(cfg["memory_soft_limit"], 60);
  let listRecent = intCfg(cfg["memory_list_recent"], 40);
  listRecent = Math.max(12, Math.min(80, listRecent));
  const mem = isDict(s["memory"]) ? (s["memory"] as Dict) : {};
  const sessionNodes = arrOf(mem["nodes"]).filter((n): n is Dict => isDict(n));
  const sessionEdges = arrOf(mem["edges"]).filter((e): e is Dict => isDict(e) && edgeIsValid(e));
  const overLimit = softLimit > 0 && sessionNodes.length >= softLimit;
  const recentN = overLimit ? listRecent : 12;
  const scopeDesc = scopes.map(([key, label]) => `${label}（ID：${key}）`).join("、");
  const relDesc = RELATIONS.map(([c, lb]) => `${c}=${lb}`).join("、");

  const skipProfileRows = guidanceListsProfile(s, scopes);
  const profileKb = profileKbId();
  const rows: string[] = [];
  for (const [key, label] of scopes) {
    if (skipProfileRows && key === profileKb) continue;
    const recent = [...scopeNodes(s, key)]
      .sort((a, b) =>
        Number(b["updated_at"] || b["created_at"] || 0)
        - Number(a["updated_at"] || a["created_at"] || 0))
      .slice(0, recentN);
    for (const n of recent) {
      rows.push(`${label} | ${String(n["id"] ?? "")} | ${String(n["title"] ?? "")}`);
    }
  }

  const lines: string[] = [];
  lines.push(
    "## 记忆工具（你拥有读写权限）",
    "你可以调用工具 `memory_apply` 增删改记忆条目：参数 `ops` 是操作数组，"
    + "后端会按顺序执行并把结果返回给你。需要记录时直接调用，不要只说「我记住了」。",
    "**不要再说「我无法记录 / 我没有记忆能力」**：需要记录时调用工具，"
    + "然后自然地告诉用户「已记下」；也不要嘴上说记住了却没有调用。",
    "",
    "## 作用域选择（先读这一节）",
    "- **默认写本会话记忆**（session）：任务目标与进展、已确认的决定、文件路径 / 参数 / 结论、"
    + "未完成事项、用户纠正过的点。即使只对本会话成立，也必须写 session。",
    "- **用户画像**只放跨会话稳定成立的偏好 / 身份 / 长期目标；不要把任务进展写进去。**本会话记忆不受此限**。",
    "- **知识库**只在内容明确属于该库主题时写；拿不准就先写本会话记忆，需要长期保留再同步。",
    "- 对话历史随时可能被压缩。后面还要用到的信息，现在就写进本会话记忆，不要依赖聊天记录。",
    "",
    "可用作用域：" + scopeDesc,
    "调用方式（只有确实需要变更时才调用；没有变更就不要调用）：",
    'memory_apply({"ops":[{"scope":"<作用域ID>","op":"add|update|delete|link|unlink|append_note",'
    + '"id":"","title":"","content":"","category":"","tags":[],"aliases":[],"size":0,"color":"",'
    + '"from":"","to":"","relation":"","fact":"","directed":true}]})',
    "一次最多 20 条，同一数组内按顺序执行（要连的新节点先 add 再 link）。",
  );
  lines.push(
    "字段说明：",
    "- scope：只填作用域 ID（如 `session` 或 `kb:xxx`），**不要带 `scope=` 前缀**",
    "- add：title 必填（≤20 字），content 写具体；category 可选（喜好 / 禁忌 / 事实 / 结论 / 交流风格）",
    "- update / delete：用下面列出的 id（首选），或与现有标题一致的写法",
    "- append_note：给已有条目追加一条时间线补充，**保留原文与历史**；用 id / title 定位，content 必填",
    "- aliases：可选，别名 / 简称（≤8 个），提升检索命中；不要拿它代替 title",
    "- size：8–60 的整数；color：红 / 橙 / 黄 / 绿 / 青 / 蓝 / 紫 / 粉 / 灰。"
    + "两者只表达分组与重要程度，同类条目用同一种颜色，不要每条都染色",
    "- link：from / to 从下面列出的条目里取，relation 从词表选：" + relDesc
    + "；directed 不填时，相关 / 同义 / 对立 自动双向，其余单向。**fact 必填**："
    + "用一句话写清这条关系为什么成立（依据 / 具体表现），只写「有关系」等于没连——"
    + "fact 会被随关系一起注入后续对话，是这条边唯一有用的部分；"
    + "同一对节点同一关系只保留一条有效边，陈述变了会自动替代旧边（旧边标失效、不删除），"
    + "所以**不需要**先 unlink 再 link 同一对节点；",
    "- unlink：让一条已有关系失效（旧结论被推翻 / 不再成立），用 edge_id 或 from+to 指定；"
    + "边不会被删除，只是不再参与检索——需要时再 link 一条新的",
    "规则：",
    "1. 用户明确说「记住 / 帮我记下 / 删掉那条 / 改一下」时**直接执行**，不要推辞。",
    "2. 冲突判断：新信息与旧条目矛盾时，以更晚、更明确、更具体者为真，"
    + "然后 update 或 delete 旧条目——**禁止两条互相矛盾的条目并存**。",
    "3. 不是只增不减：过时、被推翻、重复、过于笼统的条目要 update / delete / 合并。"
    + "同一主题有多条时，保留信息最全的一条，用 update 把其余内容合并进去（别名也并进来），"
    + "再 delete 其余条目；**不要靠换一个标题 add 一条新的来绕过合并**。",
    "4. 不臆测：只记用户明确表达或强烈暗示的内容，拿不准就不记。",
    "5. **追加要写增量**：同一件事有新进展时优先 append_note，正文写清「什么时候 / 发生了什么 / 结果如何」，"
    + "不要写「同上」「已更新」这种没有信息量的补充；旧结论被推翻或原文写错时才用 update，"
    + "**不要用 add 覆盖同名条目来假装追加**。",
    "6. **事件必须连关系**：本会话记忆里的「事件 / 进展 / 结论 / 卡点」类条目，"
    + "新增或更新时，只要能在已有条目里找到相关目标、前置步骤、原因或结果，"
    + "就必须输出至少一条 link（优先 purpose=目的 / cause=因果 / condition=条件 / means=手段），"
    + "并写清 fact；旧结论被推翻时：同一对节点同一关系直接 link 新陈述（自动替代），"
    + "关系本身不再成立时用 unlink。"
    + "确实找不到相关条目才跳过，不要因为「关系不明确」就一条都不连。"
    + "from / to 必须已存在；要连的节点若还没有，先 add 再 link（同一块内按顺序执行）。",
  );
  const extra = (profileGuidance(s, scopes) + kbGuidance(scopes)).trim();
  if (extra) lines.push("", extra);

  const dyn: string[] = [
    `本会话记忆现有 ${sessionNodes.length} 条、${sessionEdges.length} 条关系。`,
  ];
  if (overLimit) {
    dyn.push(
      "",
      `## 本会话记忆需要整理（${sessionNodes.length} 条 / ${sessionEdges.length} 条关系）`,
      "- 本轮新增前先整理：合并同主题重复（保留信息最全的一条，update 合并正文/别名，其余 delete）；",
      "- 删除过时、被推翻、过于笼统的条目；",
      "- 给关键事件补关系：新进展至少连一条 purpose / cause / condition / means，并写清 fact；",
      `- 整理目标：≤ ${softLimit} 条。`,
    );
  }
  dyn.push(
    "",
    `现有条目（作用域 | ID | 标题；每个作用域最多列最近更新的 ${recentN} 条，`
    + "正文按需检索，不在这里列）：",
  );
  dyn.push(...(rows.length ? rows : ["（暂无条目）"]));
  if (parts) return [lines.join("\n"), dyn.join("\n")];
  return lines.concat(dyn).join("\n");
}

// ---------------- 执行与撤销 ----------------

function snapshot(s: Dict, scopes: Array<[string, string]>): Dict {
  const snap: Dict = {
    session: JSON.parse(JSON.stringify(s["memory"] ?? { nodes: [], edges: [] })),
    kbs: {},
  };
  for (const [key] of scopes) {
    if (key === "session") continue;
    const kb = loadKb(key) as Dict | null;
    if (kb) {
      (snap["kbs"] as Dict)[key] = JSON.parse(JSON.stringify({
        nodes: kb["nodes"] ?? [],
        edges: kb["edges"] ?? [],
      }));
    }
  }
  return snap;
}

function restore(sid: string, snap: Dict): void {
  const data = loadSessions(false);
  const s = findSession(data, sid) as Dict | null;
  if (s) {
    s["memory"] = snap["session"] ?? { nodes: [], edges: [] };
    s["updated_at"] = Date.now() / 1000;
    saveSession(s as unknown as Session);
  }
  for (const [key, part] of Object.entries((snap["kbs"] as Dict) ?? {})) {
    const kb = loadKb(key) as Dict | null;
    if (kb && isDict(part)) {
      kb["nodes"] = part["nodes"] ?? [];
      kb["edges"] = part["edges"] ?? [];
      saveKb(kb);
    }
  }
}

export interface MemNote {
  applied: number;
  summary: string;
  undo: string | null;
  scopes: string[];
  problems: string[];
  changed: Record<string, Record<string, string[]>>;
}

/** 执行主对话里产出的 ops；返回卡片数据，或 null（无变更）。 */
export function applyChatOps(sid: unknown, ops: unknown[]): MemNote | null {
  if (!ops || !ops.length) return null;
  const data = loadSessions(false);
  const s = findSession(data, sid) as Dict | null;
  if (!s) return null;
  const scopes = writableScopes(s);
  if (!scopes.length) return null;
  const allowed = scopes.map(([k]) => k).filter((k) => k !== "session");
  const snap = snapshot(s, scopes);
  let res: ApplyResult;
  try {
    res = applyMemoryOps(sid, allowed, ops);
  } catch (e) {
    console.log(`[记忆工具] 执行失败：${(e as Error).message}`);
    return null;
  }
  const counts = res.counts ?? {};
  const problems = res.problems ?? [];
  const total = Object.values(counts).reduce((n, x) => n + x, 0);
  if (!total && !problems.length) return null;
  let token: string | null = null;
  if (total) {
    token = newUndoToken();
    UNDO.set(String(token), { sid: String(sid ?? ""), snap, ts: Date.now() / 1000 });
    while (UNDO.size > MAX_UNDO) {
      const first = UNDO.keys().next();
      if (first.done) break;
      UNDO.delete(first.value);
    }
  }
  const summary = ["add", "update", "delete", "link", "unlink", "append_note"]
    .filter((k) => counts[k])
    .map((k) => `${OP_NAMES[k] ?? k} ${counts[k]}`)
    .join(" · ");
  const uniq: string[] = [];
  for (const p of problems) {
    if (!uniq.includes(p)) uniq.push(p);
  }
  return {
    applied: total,
    summary,
    undo: token,
    scopes: scopes.map(([, label]) => label),
    problems: uniq.slice(0, 3),
    changed: res.changed ?? {},
  };
}

/** 把同一回合里多次 memory_apply 的结果合并成一张「已写入」卡片。 */
export function mergeNotes(notes: unknown[]): MemNote | null {
  const items = (notes ?? []).filter(
    (n): n is MemNote => isDict(n) && "applied" in n,
  ) as MemNote[];
  if (!items.length) return null;
  if (items.length === 1) return items[0];
  const out: MemNote = { ...items[0] };
  const summaries: string[] = [];
  const problems: string[] = [];
  const changedSets: Record<string, Record<string, Set<string>>> = {};
  for (const n of items) {
    if (n.summary) summaries.push(n.summary);
    problems.push(...(n.problems ?? []));
    for (const [scope, part] of Object.entries(n.changed ?? {})) {
      const dst = changedSets[scope] ?? (changedSets[scope] = {});
      for (const [kind, ids] of Object.entries(part ?? {})) {
        const box = dst[kind] ?? (dst[kind] = new Set<string>());
        for (const x of ids ?? []) box.add(String(x));
      }
    }
  }
  out.summary = summaries.join("；");
  out.problems = [...new Set(problems)].slice(0, 3);
  const changed: Record<string, Record<string, string[]>> = {};
  for (const [scope, part] of Object.entries(changedSets)) {
    const box: Record<string, string[]> = {};
    for (const [kind, ids] of Object.entries(part)) {
      if (ids.size) box[kind] = [...ids].sort();
    }
    changed[scope] = box;
  }
  out.changed = changed;
  out.applied = items.reduce((n, x) => n + (Number(x.applied) || 0), 0);
  return out;
}

/** 撤销一次写入：恢复快照，并给对应消息打上已撤销标记。 */
export function undo(token: unknown, sid: unknown, msgIndex: unknown = null): boolean {
  const key = String(token ?? "");
  const item = UNDO.get(key);
  UNDO.delete(key);
  if (!item || item.sid !== String(sid ?? "")) return false;
  restore(item.sid, item.snap);
  if (typeof msgIndex === "number" && Number.isInteger(msgIndex)) {
    const data = loadSessions(false);
    const s = findSession(data, sid) as Dict | null;
    const msgs = arrOf(s?.["messages"]);
    if (msgIndex >= 0 && msgIndex < msgs.length) {
      const m = msgs[msgIndex];
      if (isDict(m) && isDict(m["memory"]) && (m["memory"] as Dict)["undo"] === token) {
        (m["memory"] as Dict)["undone"] = true;
        if (s) saveSession(s as unknown as Session);
      }
    }
  }
  return true;
}

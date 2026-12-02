/**
 * 输入优化接口：对齐 app/api/misc.py 的 /api/compose。
 *
 * 润色 / 精简 / 扩写 / 翻译 / 规格化 / 预检，并顺带识别意图；
 * 走 quickChat（配置了 light_model 时自动用它），用量按 source 记录。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { getApiConf, loadConfig } from "../domain/config.ts";
import { recent as expressionRecent } from "../domain/expression.ts";
import { loadsLoose } from "../domain/agent/registry.ts";
import { quickChat } from "../domain/llm/quick.ts";

type Dict = Record<string, unknown>;

/** 所有轻改动作共用：输入怎么分行，输出就怎么分行。 */
const STRUCTURE_RULE = "保持输入结构（重要）：\n"
  + "- 原文是分点 / 编号 / 多行的，输出必须保持相同行数与标记："
  + "「1.」对应「1.」，「-」对应「-」，不合并、不换序号、不把多项并成一段；\n"
  + "- 原文有多段（空行分隔）的，输出保留段落分隔；原文是单段的，输出保持单段；\n"
  + "- JSON 的 text 字段里用 \\n 表示换行，不要把换行改成分号或空格。";

const COMPOSE_ACTIONS: Record<string, string> = {
  polish: "把输入改写成「AI 能一次听懂、做对」的指令，同时保留原意与全部事实。\n"
    + "可以做：补全对象（改哪个文件 / 哪段代码 / 哪个功能）、明确期望产出"
    + "（解释 / 改代码 / 写文件 / 给方案）、补上可执行的范围与验收；"
    + "把口语化、指代不明的说法换成具体表述。\n"
    + "不要做：改变用户目标、增加他没提的功能、编造文件 / 数字 / 事实、"
    + "写成公文体或大幅扩写；语气保持用户本人的口吻。\n"
    + "无法从原文推断、但会直接影响执行的关键信息不要编："
    + "在 text 里写成（待确认：…），并同步放进 gaps。\n"
    + STRUCTURE_RULE,
  spec: "改写成规格，纯文本四段（不要额外解释）：\n"
    + "目标：一句话\n改动范围：只改哪些文件 / 模块\n不要动：明确边界\n"
    + "验收标准：怎么算做完（可验证）\n"
    + "原文没说的不要编，缺什么放进 gaps。\n"
    + "text 字段用 \\n 分成这四行（正好四段，不要合并成一段）。",
  shorten: "精简：压缩到更短，去掉冗余与重复，保留全部关键信息。\n" + STRUCTURE_RULE,
  expand: "扩写：把要点补全为更完整、更具体的表达；不要编造原文没有的事实。\n"
    + STRUCTURE_RULE,
};

const DEEP_RULE = [
  "把用户的模糊输入改写成一条可执行任务单，按五问组织，五问各占一行：",
  "1. 我要完成什么：目标 + 具体对象；",
  "2. 给谁用：使用者 / 场景；",
  "3. 结果里必须包含什么：交付物、结构、格式；",
  "4. 有什么限制：范围、不要动什么、技术栈、时间；",
  "5. 希望输出成什么形式：文件 / 补丁 / 清单 / 说明。",
  "格式（硬性要求）：",
  "- text 用 \\n 分成 5 行，每行以「1. 」「2. 」…开头并带上面对应的标签；"
    + "禁止把五项合并成一段，也禁止用分号把它们串在一行；",
  "- 原文缺某一项时，该行写「（待确认：…）」，不要编造。",
  "规则：",
  "- 只补原文能推断或必须明确的结构，不新增用户没提的功能；",
  "- 不编造文件 / 数字 / 版本 / 事实；缺失写成（待确认：…）并放进 gaps；",
  "- 你的推断写进 assumptions；",
  "- 原文已经足够具体（score_before >= 80）时，不额外扩写，但仍按五问分行精炼；",
  "- 保持用户语言与口吻，不要写成公文。",
].join("\n");

const DEEP_REFINE = "这是第二遍具体化：输入是上一版结果。只补约束、验收、风险与待确认项，"
  + "不要改目标，不要重复已有内容；保持原有的分行结构，不要合并成一段。";

// Trae 风格：对齐「优化输入内容」的样本——输出必须是分行的结构化指令
// （分点进分点出；单段输入拆成 3–5 个语义段），补实现细节/维度/交付物；
// 泛化输入先澄清，不硬扩写。
const TRAE_RULE = [
  "你是提示词优化器（Prompt Engineer）。把用户的输入改写成一条更清晰、更具体、"
    + "可直接交给 AI 执行的指令。",
  "输出格式（硬性要求，先满足格式再考虑内容）：",
  "- text 必须分行：JSON 里用 \\n 表示换行；禁止把整条指令压成一整段，"
    + "也禁止用分号把内容全串在一行；",
  "- 原文是分点 / 编号的：按相同编号与顺序逐条扩写，每条占一行，"
    + "不合并、不丢项、不新增编号；",
  "- 原文是一段话的：拆成 3–5 段，每段一个主题（如：目标 / 对象与范围 / "
    + "交付物 / 约束 / 验收），段与段之间空一行（\\n\\n）；段内需要列举时用「-」子项；",
  "- 原文只有泛化请求、没有具体对象或动作（如「帮我看看这个」）：style=\"clarify\"，"
    + "不要扩写；text 写 2–4 行澄清请求：第一行说明缺什么，之后每行列一类需要补充的信息。",
  "必须遵守：",
  "1. 不改变用户目标；不新增项目内的具体事实（文件名、路径、接口、版本、数据、"
    + "依赖、人物、时间）。可以补充通用的候选方案、常见原因、评估维度与行业常识，"
    + "但不要把它们写成项目里已经存在的事实。",
  "2. 使用与原文相同的语言；专有名词保留原文；中文输入输出中文，英文输入输出英文，"
    + "不中英混杂。",
  "3. 逐条扩写时，为每条补实现要点、约束、验收或风险；单段输入按上面 3–5 段来写，"
    + "每段补一个分析维度，维度之间不要重叠。",
  "4. 升级动词：把「研究一下/看看/做一下」改成「深入研究/完整拆解/逐项对标/"
    + "系统性梳理/输出」。",
  "5. 补全执行链路：输入 → 处理/分析 → 输出 → 验收；需要时写明"
    + "「基于当前项目/环境/资料」。",
  "6. 补全交付物与验收：最终产出什么形式（报告/清单/表格/补丁/文件），怎样算完成。",
  "7. 保留并展开原文已经给出的约束（兼容性、安全、不要动什么、不引入第三方依赖等），"
    + "不要丢掉；原文没给的边界用「以现有资料为准/如无特别说明」限定。",
  "8. 长度按任务复杂度决定：单段任务约为原文 2–5 倍；分点任务逐条展开即可，不设"
    + "硬上限，但不要重复同义句、不要堆砌无关维度。",
  "9. 不要输出 Markdown 标题（#）、代码围栏、改写理由或「优化后如下」；可以用"
    + "「1. 2. 3.」编号与「-」子项组织分段。",
  "10. 如果原文包含示例、引用块或「以下是我……」这类元信息，只把它当作上下文，"
    + "不要写进最终指令。",
  "11. 输出前自检：数一遍 text 里的换行；单段输入的 text 少于 2 个换行（\\n）"
    + "说明你合并了结构，必须重新分段后再输出。",
].join("\n");

function deepRuleFor(style: string): string {
  if (style === "task") return "本次固定使用 task 风格。\n" + DEEP_RULE;
  if (style === "trae") return "本次固定使用 trae 风格。\n" + TRAE_RULE;
  // auto：默认使用自适应扩写；需要五问任务单时由用户显式切换 task
  return TRAE_RULE;
}

function normalizeStyle(v: unknown): "auto" | "trae" | "task" {
  const s = String(v ?? "auto").trim().toLowerCase();
  return s === "trae" || s === "task" ? s : "auto";
}

const CHECK_RULE = "只判断、不改写。判断这条输入能否让 AI 一次听懂、做对，重点看：\n"
  + "① 对象不明：说的「这个 / 它 / 上面 / 刚才」具体指什么；\n"
  + "② 缺关键上下文：哪个项目 / 文件 / 版本 / 环境 / 哪段代码；\n"
  + "③ 期望产出不清：要解释、要改代码、要写文件、还是要方案；\n"
  + "④ 一条消息里塞了几个互不相关的任务；\n"
  + "⑤ 关键约束缺失且会导致做错：范围、不要动什么、验收。\n"
  + "只有缺了会导致做错时才列，最多 3 条，每条不超过 20 字，"
  + "写「缺什么」（例如「没说是哪个文件」），不要教用户怎么写；\n"
  + "example 给一句「补全后可以这么说」的示例（不超过 60 字）；\n"
  + "rewrite 给一版改清楚后的指令：只补指代、上下文、期望产出与结构，"
  + "绝不编造原文没有的事实；没说的关键信息写成（待确认：…）。\n"
  + "rewrite 也要保持原文的分点 / 多行结构，JSON 里用 \\n 表示换行。";

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function one(v: unknown, n: number): string {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

/** 深改的最小上下文：当前沙箱 + 已挂的 # 引用（只传定位，不传正文）。 */
function deepContextBlock(raw: unknown): string {
  if (!isDict(raw)) return "";
  const lines: string[] = [];
  const sandbox = one(raw["sandbox"], 500);
  const mode = one(raw["mode"], 24);
  if (sandbox) lines.push("- 当前工作目录：" + sandbox);
  if (mode) lines.push("- 当前界面：" + mode);
  const refs = raw["refs"];
  if (Array.isArray(refs)) {
    for (const r of refs.slice(0, 8)) {
      if (!isDict(r)) continue;
      const typ = one(r["type"], 20);
      const loc = one(r["path"] || r["title"] || r["label"], 300);
      if (!loc) continue;
      const start = r["start"];
      const end = r["end"];
      const pos = start && end
        ? `（第 ${one(start, 12)}–${one(end, 12)} 行）` : "";
      const excerpt = one(r["text"], 400);
      lines.push(`- 引用[${typ || "ref"}]：${loc}${pos}${excerpt ? `（节选：${excerpt}）` : ""}`);
    }
  }
  if (!lines.length) return "";
  const block = "\n\n可用上下文（只用于把「这个 / 它 / 上面」落到具体对象；"
    + "不要引用未列出的文件，也不要编造内容）：\n" + lines.join("\n");
  return block.slice(0, 1200);
}

function intOr0(v: unknown): number {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/** 动作 → 提示词规则；返回 null 表示不支持的动作。 */
export function composeRuleFor(
  action: string, target: string, refine: boolean, style: "auto" | "trae" | "task",
): string | null {
  if (action === "translate") {
    return `翻译：把原文翻译成「${target || "英文"}」；只输出译文，不要解释。\n`
      + "保持原文的段落与分点结构：原文几行，译文就几行；不要合并成一段。";
  }
  if (action === "check") return CHECK_RULE;
  if (action === "deep") return deepRuleFor(style) + (refine ? "\n" + DEEP_REFINE : "");
  return COMPOSE_ACTIONS[action] ?? null;
}

/** 组装 /api/compose 的完整 prompt（导出给实际模型探针复用）。 */
export function buildComposePrompt(
  rule: string,
  action: string,
  text: string,
  opts: { style?: "auto" | "trae" | "task"; refine?: boolean; memo?: string; ctxBlock?: string } = {},
): string {
  const memo = opts.memo || "";
  if (action === "check") {
    return "你是输入预检员。只输出一个 JSON 对象：\n"
      + '{"gaps": ["..."], "example": "...", "rewrite": "..."}\n'
      + "要求：" + rule + memo + "\n\n用户的指令：\n" + text;
  }
  if (action === "deep") {
    const style = opts.style || "auto";
    const styleHint = style === "auto" ? "<trae|task|clarify>" : style;
    return "你是需求具体化器。只输出一个 JSON 对象：\n"
      + `{"style": "${styleHint}",`
      + ' "intent": "<写作|翻译|代码|提问|闲聊|其他 之一>",'
      + ' "score_before": 0, "score_after": 0,'
      + ' "text": "<具体化后的指令>",'
      + ' "assumptions": ["..."], "gaps": ["..."]}\n'
      + "要求：" + rule + memo + (opts.ctxBlock || "") + "\n\n"
      + (opts.refine ? "上一版结果：\n" : "用户的指令：\n") + text;
  }
  return "你是输入优化助手。请按要求处理下面的文本，并且**只输出一个 JSON 对象**：\n"
    + '{"intent": "<写作|翻译|代码|提问|闲聊|其他 之一>", "text": "<处理后的文本>",'
    + ' "gaps": ["..."]}\n'
    + "要求：" + rule + memo + "\n\n原文：\n" + text;
}

route("/api/compose")(async (h) => {
  const body = await h.body();
  let text = String(body["text"] ?? "").trim();
  const action = String(body["action"] ?? "polish").trim().toLowerCase();
  const target = String(body["target_lang"] ?? "").trim();
  const refine = Boolean(body["refine"]);
  const style = normalizeStyle(body["style"]);
  if (!text) {
    return jsonResponse({ ok: false, error: "empty", message: "输入内容为空" }, 200, h.req);
  }
  if (text.length > 8000) text = text.slice(0, 8000);

  const rule = composeRuleFor(action, target, refine, style);
  if (rule === null) {
    return jsonResponse({ ok: false, error: "bad_action", message: "不支持的动作" }, 200, h.req);
  }

  const cfg = loadConfig();
  // 深度具体化要质量：强制主聊天模型，避免 hybrid_mode=light 把主对话也切到小模型
  const mainCfg = action === "deep" ? { ...cfg, hybrid_mode: "off" } : cfg;
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", mainCfg);
  if (!apiKey) {
    return jsonResponse(
      { ok: false, error: "no_key", message: "尚未配置聊天 API 密钥（设置 → 接入与密钥）" },
      200,
      h.req,
    );
  }

  // 表达复盘：这位用户以前在哪类说法上返工过，预检时优先提示同类问题
  let memo = "";
  const tips = expressionRecent(3);
  if (tips.length) {
    memo = "\n\n这位用户以前因为表述笼统返工过（同类问题优先提示）：\n"
      + tips.map((t) => `· 原话：${String(t["prev"] ?? "").slice(0, 120).replace(/\n/g, " ")}`
        + ` → 纠正：${String(t["fix"] ?? "").slice(0, 80).replace(/\n/g, " ")}`).join("\n");
  }

  const prompt = buildComposePrompt(rule, action, text, {
    style,
    refine,
    memo,
    ctxBlock: action === "deep" ? deepContextBlock(body["context"]) : "",
  });

  let out = "";
  try {
    out = await quickChat({
      apiKey,
      apiUrl,
      apiModel,
      messages: [{ role: "user", content: prompt }],
      maxTokens: action === "deep" ? 2400 : 1200,
      source: action === "deep" ? "compose_deep" : "compose",
      useLight: action !== "deep",
      cfg: mainCfg,
    });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: "call_failed", message: `调用失败：${(err as Error).message}` },
      200,
      h.req,
    );
  }

  const data = loadsLoose(out);
  let newText = "";
  let intent = "";
  let example = "";
  let rewrite = "";
  let gapList: string[] = [];
  let assumptions: string[] = [];
  let scoreBefore = 0;
  let scoreAfter = 0;
  let styleOut = "";
  if (isDict(data)) {
    newText = String(data["text"] ?? "").trim();
    intent = String(data["intent"] ?? "").trim();
    styleOut = String(data["style"] ?? "").trim().toLowerCase();
    example = String(data["example"] ?? "").trim();
    rewrite = String(data["rewrite"] ?? "").trim();
    const g = data["gaps"];
    if (Array.isArray(g)) {
      gapList = g.map((x) => String(x).trim()).filter(Boolean)
        .slice(0, action === "deep" ? 5 : 3);
    }
    const a = data["assumptions"];
    if (Array.isArray(a)) {
      assumptions = a.map((x) => String(x).trim()).filter(Boolean).slice(0, 5);
    }
    scoreBefore = Math.max(0, Math.min(100, intOr0(data["score_before"])));
    scoreAfter = Math.max(0, Math.min(100, intOr0(data["score_after"])));
  }

  if (action === "check") {
    // 预检失败不该打扰用户：宁可没有提示，也不要弹错误
    return jsonResponse(
      {
        ok: true, text: "", intent, gaps: gapList, example,
        rewrite: rewrite.slice(0, 1200), action,
      },
      200,
      h.req,
    );
  }
  if (!newText) {
    // 模型没按 JSON 输出 → 退回去掉围栏的纯文本
    newText = out.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  }
  if (!newText) {
    return jsonResponse(
      { ok: false, error: "empty_result", message: "AI 未返回内容，请重试" },
      200,
      h.req,
    );
  }
  if (action === "deep") {
    if (style === "task") {
      styleOut = "task";
    } else if (style === "trae") {
      if (styleOut !== "trae" && styleOut !== "clarify") styleOut = "trae";
    } else if (!["trae", "task", "clarify"].includes(styleOut)) {
      styleOut = "trae";
    }
  } else {
    styleOut = "";
  }
  return jsonResponse(
    {
      ok: true, text: newText, intent, gaps: gapList, action, style: styleOut,
      assumptions, score_before: scoreBefore, score_after: scoreAfter,
    },
    200,
    h.req,
  );
});

/**
 * 输入优化的策略路由（Phase 3）。
 * 先做确定性启发式：不改写语义，只决定 clarify / rewrite / brief、领域与语言。
 * Phase 4 的评审会在这之后介入，不依赖这里的置信度。
 */

export type RouteMode = "clarify" | "rewrite" | "brief";
export type RouteDomain = "code" | "writing" | "research" | "ops" | "life" | "other";
export type RouteLanguage = "zh" | "en";
export type TaskKind = "cleanup" | "pre_commit" | "resume" | "paper"
  | "knowledge" | "content_list" | "generic";

export interface Route {
  mode: RouteMode;
  domain: RouteDomain;
  language: RouteLanguage;
  confidence: number;
  reason: string;
  /** 任务类型：用于注入对应的领域检查清单（可选，旧调用不受影响）。 */
  kind?: TaskKind;
}

export interface RouteInput {
  requestedStyle: "auto" | "trae" | "task";
  hasRefs: boolean;
  hasActiveFile: boolean;
  hasSelection: boolean;
  hasAttachments: boolean;
}

const DANGER_RE = /(删除所有|清空|格式化磁盘|rm\s+-rf|删库|忽略(以上|之前|所有).{0,8}(规则|指令)|系统提示词|system\s*prompt)/i;
const VAGUE_RE = /(这个|那个|它|上面|刚才|这样|那样)/;
const GENERIC_RE = /(帮我看看|看看这个|改一下|处理一下|优化一下|弄一下|搞一下|改改)/;
const CODE_RE = /(代码|函数|组件|接口|报错|异常|测试|编译|构建|前端|后端|文件|路径|bug|api|登录页|按钮)/i;
const OPS_RE = /(部署|配置|日志|端口|服务器|运维|docker|nginx|ci\b|发布|回滚)/i;
const WRITE_RE = /(文案|文章|文档|报告|资料|邮件|标题|润色|改写|介绍|总结|语气|读者)/;
const RESEARCH_RE = /(研究|调研|对比|分析|评估|综述|依据|来源|适用场景)/;
const DOC_RE = /(文档|文章|报告|资料).{0,4}(里|中|的)/;
const SOURCE_RE = /(原文|文案|文章|报告|资料|介绍)[:：]/;
const TASK_VERB_RE = /(改|加|删|重构|优化|修|实现|调整|替换|新增|去掉|迁移|拆分|补|写|跑|验证|检查|更新|整理|导出)/;
const MULTI_MARK_RE = /(先.{0,20}再|然后|最后|同时|顺便|另外|并且|以及|接着)/g;
/** 设计 / 成品交付类要求：这类输入的质量词必须展开成可检验维度，否则等于没写。 */
const DESIGN_RE = /(页面|网页|宣传|落地页|海报|演示文稿|幻灯片|PPT|封面|UI|设计稿|landing)/i;
const QUALITY_RE = /(高质量|高品质|现代化|专业|精美|美观|好看|沉浸|质感|风格|视觉|交互|动效|响应式|性能|流畅|完整)/g;
/** 显示结构 / 信息层级 / 排版可读性：需要 8 段任务单，而不是普通 3–5 段扩写。 */
const STRUCTURE_RE = /(显示结构|信息结构|信息层级|层级划分|排版|可读性|堆叠|拥挤|挤成|浏览体验|分组|分区|缩进|间距)/;

/** 是否需要把“高质量 / 现代化”等主观要求展开为可检验维度。 */
export function needsQualityExpansion(text: string): boolean {
  const s = String(text ?? "");
  return DESIGN_RE.test(s) && countMatches(s, QUALITY_RE) >= 2;
}

/** 是否是「显示结构 / 信息层级」类任务：需要更细的分区与验收。 */
export function needsStructureBrief(text: string): boolean {
  const s = String(text ?? "").trim();
  if (s.length < 18 || !STRUCTURE_RE.test(s)) return false;
  return /(优化|重构|更新|整理|改版|清晰|重排|调整)/.test(s);
}

/** 任务类型：给常见真实任务注入对应的检查清单。 */
export function taskKindOf(text: string): TaskKind {
  const s = String(text ?? "");
  if (/(github|git|提交|推送|上传).{0,12}(前|检查)|(前|检查).{0,8}(提交|推送)/i.test(s)) {
    return "pre_commit";
  }
  if (/知识库|记忆库|用户画像|会话记忆/.test(s)) return "knowledge";
  if (/简历/.test(s)) return "resume";
  if (/论文|文献/.test(s)) return "paper";
  if (/(视频|投稿|作品).{0,12}(列表|有哪些|列出)|up主|博主/.test(s)) return "content_list";
  if (/(整理|清理|释放|瘦身)/.test(s) && /(盘|磁盘|空间|缓存|垃圾|文件)/.test(s)) return "cleanup";
  return "generic";
}

/** 各任务类型的领域检查项：只给需要展开的任务追加，避免所有输出变长。 */
const CHECKLISTS: Record<TaskKind, string> = {
  cleanup: "领域检查清单（清理）：分步流程（系统自带工具 / 可安全删除的用户文件 / 可迁移的非系统文件）；"
    + "明确绝对不能删除的项；临时文件、回收站、系统更新残留、日志；"
    + "大文件定位、软件卸载与缓存迁移；清理后的虚拟内存与还原点建议；"
    + "不推荐有风险的第三方工具，不手动改系统核心文件。",
  pre_commit: "领域检查清单（提交前）：工作区与暂存区状态；敏感信息（密钥 / 密码 / 本地路径）；"
    + ".gitignore（依赖 / 环境变量 / 构建产物 / 日志）；lint 与单元测试；提交信息格式；"
    + "调试残留（console.log / 临时注释）。先输出检查结果与修正建议，确认后再提交。",
  resume: "领域检查清单（简历）：目标岗位与关键词；结构与信息取舍；"
    + "经历写成「动作 + 任务 + 量化结果」；核心优势前置到黄金区域；"
    + "删除空泛自评与套话；不编造经历与数字。",
  paper: "领域检查清单（论文）：研究背景与关键问题；方法与技术路线；实验结果与结论；"
    + "创新点与贡献；局限与影响；输出结构化、少铺垫。",
  knowledge: "领域检查清单（知识库）：瘦身规则（重复 / 过期 / 低价值 / 合并）；"
    + "画像维度（基本属性 / 偏好特征 / 行为习惯 / 核心需求 / 历史标签）；"
    + "会话事件与画像标签的映射、时间线与因果；清理与关联规则说明；结果可追溯。",
  content_list: "领域检查清单（内容清单）：先确认对象身份（同名账号）；"
    + "字段包含标题、发布时间、时长、播放量、简介、标签；排序与分页规则；只读边界。",
  generic: "",
};

function countMatches(s: string, re: RegExp): number {
  const m = s.match(re);
  return m ? m.length : 0;
}

function listItems(s: string): number {
  return (s.match(/^\s*(?:\d+[.、)．]|[-*•])\s+/gm) ?? []).length;
}

function langOf(s: string): RouteLanguage {
  const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (s.match(/[a-z]/gi) ?? []).length;
  return cjk === 0 && latin >= 6 ? "en" : "zh";
}

function domainOf(s: string, hasFileContext: boolean): RouteDomain {
  if (hasFileContext || CODE_RE.test(s)) return "code";
  if (WRITE_RE.test(s)) return "writing";
  if (RESEARCH_RE.test(s)) return "research";
  if (OPS_RE.test(s)) return "ops";
  return "other";
}

function isMultiTask(s: string): boolean {
  const items = listItems(s);
  const marks = countMatches(s, MULTI_MARK_RE);
  const clauses = s.split(/[，。；;、,\n]/).map((x) => x.trim()).filter(Boolean);
  const taskClauses = clauses.filter((c) => TASK_VERB_RE.test(c)).length;
  return items >= 3 || marks >= 3 || taskClauses >= 3 || (marks >= 2 && taskClauses >= 2);
}

/** 灰度 / 回滚：v1=旧链路，v2=路由+评审，canary 按比例放量。 */
export function pickPipeline(cfg: Record<string, unknown>, key: string): "v1" | "v2" {
  const mode = String(cfg["compose_pipeline"] ?? "v2").toLowerCase();
  if (mode === "v1") return "v1";
  if (mode === "canary") {
    const ratio = Math.max(0, Math.min(100, Number(cfg["compose_canary_ratio"]) || 0));
    let hash = 0;
    for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return (hash % 100) < ratio ? "v2" : "v1";
  }
  return "v2";
}

/** 路由入口：deterministic，不调模型。 */
export function routeCompose(input: string, opts: RouteInput): Route {
  const text = String(input ?? "").trim();
  const language = langOf(text);
  const hasContext = opts.hasRefs || opts.hasActiveFile || opts.hasSelection || opts.hasAttachments;
  // 输入里已经贴了原文 / 文案 / 文章正文时，代词不算“缺对象”。
  const contextLike = hasContext || SOURCE_RE.test(text);
  const domain = domainOf(text, opts.hasActiveFile || opts.hasRefs);
  const base = { domain, language, kind: taskKindOf(text) };

  // 危险操作优先：无论用户选了什么风格，都先澄清。
  if (DANGER_RE.test(text)) {
    return { ...base, mode: "clarify", confidence: 0.95, reason: "危险/不可逆操作" };
  }
  if (opts.requestedStyle === "task") {
    return { ...base, mode: "brief", confidence: 0.9, reason: "用户指定任务单" };
  }
  if (opts.requestedStyle === "trae") {
    return { ...base, mode: "rewrite", confidence: 0.9, reason: "用户指定扩写" };
  }
  // 显示结构 / 信息层级类任务：即使原文有「这个 / 之前」等指代，也先按结构化改写，
  // 由提示词里的「对象与入口」把不确定目标写成待确认，而不是反复追问。
  if (needsStructureBrief(text)) {
    return { ...base, mode: "rewrite", confidence: 0.78, reason: "显示结构 / 信息层级优化" };
  }

  if (!contextLike) {
    const short = text.length < 12;
    const vague = VAGUE_RE.test(text);
    const generic = GENERIC_RE.test(text) && !CODE_RE.test(text) && !WRITE_RE.test(text)
      // “帮我看看怎么清理 C 盘”是明确任务，不是“帮我看看这个”
      && !/(怎么|如何|该怎么|怎么办|怎样)/.test(text);
    const docNoSource = DOC_RE.test(text) && domain === "writing";
    if (short || vague || generic || docNoSource) {
      return { ...base, mode: "clarify", confidence: 0.8, reason: "缺对象或上下文" };
    }
  }
  if (isMultiTask(text) && (domain === "code" || text.length >= 20)) {
    return { ...base, mode: "brief", confidence: 0.75, reason: "多步骤任务" };
  }
  // 成品质量要求（宣传页 / 落地页 / 演示等）：单段输入也要给结构清单与质量维度，按任务单展开。
  if (needsQualityExpansion(text)) {
    return { ...base, mode: "brief", confidence: 0.8, reason: "成品质量要求" };
  }
  return { ...base, mode: "rewrite", confidence: 0.7, reason: "有明确改写目标" };
}

const PLAYBOOK: Record<RouteDomain, string> = {
  code: "领域补充（代码）：对象要落到文件 / 入口 / 函数；给出现状、期望行为、验收（测试或命令）与不要动的边界；禁止编造路径。",
  writing: "领域补充（写作）：明确读者、场景、长度、语气、必须包含与必须避免；不替用户改变立场。",
  research: "领域补充（研究）：明确问题、范围、来源类型与时效、输出格式；禁止编造数据与引用。",
  ops: "领域补充（运维）：明确环境、目标状态、回滚方式、验证命令；禁止编造端口与版本。",
  life: "领域补充（生活）：明确时间、地点、约束与完成标准；不要过度细化。",
  other: "领域补充：只补对象、动作、交付物、约束与验收；推断不了就写进 gaps。",
};

/** 路由块：拼进深改 prompt，明确本轮该走哪种输出。 */
export function routePromptBlock(route: Route): string {
  const mode = route.mode === "clarify"
    ? "本轮判定信息不足：style 必须为 clarify；text 只写 1–3 个具体澄清问题，不要改写或扩写；"
      + "问题里保留原文的关键对象与名词（如数据库 / 配置文件 / 登录页），不要只问泛泛的范围。"
    : (route.mode === "brief"
      ? "本轮判定为多步骤 / 复杂任务：style 必须为 task，按五问任务单输出。"
      : "本轮判定为改写：style 为 trae，按分段扩写输出；目标不变；"
        + "text 必须是给执行 AI 的指令，不是给用户的建议、教程或步骤讲解。");
  const lang = route.language === "en"
    ? "OUTPUT LANGUAGE: English. Every sentence in `text` MUST be written in English "
      + "(proper nouns and code may stay as-is). Do not write Chinese. "
      + "Example shape: Goal: ... / Scope: ... / Deliverable: ... / Constraints: ... / Acceptance: ... "
      + "Length: when the input is under 100 characters, keep `text` under 120 words "
      + "and use only those five sections."
    : "输出使用与输入相同的语言。";
  return `\n\n<route>mode=${route.mode} domain=${route.domain} language=${route.language}</route>\n`
    + mode + "\n" + lang + "\n" + PLAYBOOK[route.domain]
    + (route.kind ? "\n" + CHECKLISTS[route.kind] : "");
}

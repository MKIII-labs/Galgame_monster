/**
 * 模拟面试：简历分析 / AI 简历工坊 / 语音面试 / 复盘报告。
 * 对齐 app/interview.py：
 * 1. 只使用用户提供的事实（简历生成 / 润色都禁止编造）；
 * 2. 模型失败可降级（规则评分 / 本地题库），接口始终返回可用结果；
 * 3. 面试题不提前下发，start 只返回第一题；
 * 4. 会话是进程内状态（重启即清空）。
 */
import { randomBytes } from "node:crypto";
import { getApiConf } from "./config.ts";
import { quickChat } from "./llm/quick.ts";

type Dict = Record<string, unknown>;

// ---------------- 常量 ----------------

export const INTERVIEW_TYPES: Record<string, string> = {
  hr: "HR 行为面",
  technical: "专业技术面",
  stress: "压力面",
  mixed: "综合面",
};

const INTERVIEW_DIMENSIONS = ["表达清晰", "逻辑结构", "专业能力", "岗位匹配", "应变抗压"];
const RESUME_DIMENSIONS = ["完整度", "结构清晰", "成果量化", "岗位匹配", "表达专业"];

const MAX_RESUME = 20000;
const MAX_JD = 8000;
const MAX_ANSWER = 6000;
const MAX_PROFILE = 12000;
const MAX_SUMMARY = 2500;
const MAX_QUESTIONS = 10;
const SESSION_TTL = 2 * 3600;
const MAX_SESSIONS = 40;

/** 给前端看的业务错误（文案可直接展示） */
export class InterviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InterviewError";
  }
}

// ---------------- 通用小工具 ----------------

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return "";
  return String(v).trim();
}

function clip(v: unknown, limit: number): string {
  const text = String(v ?? "");
  return text.length <= limit ? text : text.slice(0, limit);
}

function score100(v: unknown, def = 60): number {
  if (typeof v === "boolean") return def;
  let raw: unknown = v;
  if (typeof raw === "string") {
    const m = raw.match(/-?\d+(?:\.\d+)?/);
    if (!m) return def;
    raw = m[0];
  }
  let n = Number(raw);
  if (!Number.isFinite(n)) return def;
  if (n >= 0 && n <= 1) n *= 100;
  return Math.round(Math.max(0, Math.min(100, n)));
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function textList(v: unknown, limit = 8, each = 300): string[] {
  const out: string[] = [];
  for (const item of asList(v).slice(0, limit)) {
    let raw: unknown = item;
    if (isDict(raw)) raw = raw["text"] || raw["content"] || raw["name"] || "";
    const s = str(raw);
    if (s) out.push(s.slice(0, each));
  }
  return out;
}

function langOf(v: unknown): string {
  return String(v ?? "").toLowerCase().startsWith("en") ? "en" : "zh";
}

function interviewType(v: unknown): string {
  const key = String(v ?? "");
  return key in INTERVIEW_TYPES ? key : "mixed";
}

function toInt(v: unknown, def: number): number {
  if (v === null || v === undefined || v === "" || v === 0 || v === false) return def;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : def;
}

// ---------------- JSON 解析 ----------------

/** 从指定位置解析一个完整 JSON 值（等价 Python JSONDecoder.raw_decode 的宽松版）。 */
function decodeAt(s: string, start: number): unknown {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** 从模型输出里尽力提取 JSON：纯 JSON / ```json 围栏 / 正文夹一段 JSON。 */
export function extractJson(text: unknown): unknown {
  let s = String(text ?? "").trim();
  if (!s) return null;
  if (s.startsWith("```")) {
    s = s.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(s);
  } catch {
    /* 继续尝试围栏 / 片段 */
  }
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* 继续尝试片段 */
    }
  }
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== "{" && ch !== "[") continue;
    const obj = decodeAt(s, i);
    if (obj !== undefined) return obj;
  }
  return null;
}

/** 调用聊天模型并解析 JSON；无密钥 / 网络失败 / 两次解析失败都返回 null。 */
export async function llmJson(
  system: string, user: string, maxTokens = 1800, source = "interview",
): Promise<unknown> {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return null;
  const messages: Dict[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  let text = "";
  try {
    text = await quickChat({ apiKey, apiUrl, apiModel, messages, maxTokens, source });
  } catch (e) {
    console.log(`[面试] 模型调用失败：${(e as Error).message}`);
    return null;
  }
  const obj = extractJson(text);
  if (obj !== null) return obj;
  // 格式纠正重试一次：把上一次输出带上，明确要求只回 JSON
  try {
    const text2 = await quickChat({
      apiKey,
      apiUrl,
      apiModel,
      messages: [
        ...messages,
        { role: "assistant", content: clip(text, 4000) },
        {
          role: "user",
          content: "上面的输出不是合法 JSON。请只输出一个合法 JSON 对象，"
            + "不要代码围栏、不要解释、不要前后缀。",
        },
      ],
      maxTokens,
      source,
    });
    return extractJson(text2);
  } catch (e) {
    console.log(`[面试] 模型纠正重试失败：${(e as Error).message}`);
    return null;
  }
}

// ---------------- 简历：文本统计与本地兜底 ----------------

const SEC_KEYS: Array<[string, string[]]> = [
  ["教育", ["教育", "学历", "学校", "专业", "GPA", "education"]],
  ["实习/工作", ["实习", "工作经历", "任职", "experience", "intern"]],
  ["项目", ["项目", "project"]],
  ["技能", ["技能", "skill", "技术栈"]],
  ["奖项/证书", ["奖", "证书", "荣誉", "award", "certificate"]],
];

const ACTION_WORDS = [
  "负责", "主导", "搭建", "设计", "优化", "实现", "推动", "落地", "提升",
  "降低", "增长", "解决", "独立", "协调", "带领",
  "led", "built", "designed", "optimized", "improved", "launched", "owned",
];

const SKILL_WORDS = [
  "Python", "Java", "JavaScript", "TypeScript", "Go", "C++", "C#", "SQL", "Linux",
  "React", "Vue", "Angular", "Node", "Spring", "Django", "Flask", "FastAPI",
  "MySQL", "PostgreSQL", "Redis", "MongoDB", "Kafka", "Docker", "Kubernetes",
  "Git", "AWS", "Azure", "Excel", "Tableau", "PowerBI",
  "数据分析", "机器学习", "深度学习", "算法", "前端", "后端", "测试", "运维",
  "产品", "运营", "项目管理", "沟通", "团队协作", "英语",
];

interface ResumeStats {
  chars: number;
  numbers: number;
  action_words: number;
  sections: string[];
  bullets: number;
  skills: string[];
}

/** 简历的可计算指标：本地兜底评分与前端展示共用。 */
export function resumeStats(textInput: unknown): ResumeStats {
  const text = String(textInput ?? "");
  const plain = text.replace(/\s+/g, "");
  const low = text.toLowerCase();
  return {
    chars: plain.length,
    numbers: (text.match(/\d+(?:\.\d+)?\s*%?/g) ?? []).length,
    action_words: ACTION_WORDS.filter((w) => low.includes(w.toLowerCase())).length,
    sections: SEC_KEYS.filter(([, keys]) => keys.some((k) => low.includes(k.toLowerCase())))
      .map(([name]) => name),
    bullets: (text.match(/^\s*[-*•·]\s+/gm) ?? []).length,
    skills: SKILL_WORDS.filter((w) => low.includes(w.toLowerCase())),
  };
}

function localResumeReport(text: string, targetRole = ""): Dict {
  const st = resumeStats(text);
  const issues: Dict[] = [];

  const completeness = Math.min(100, 30 + st.sections.length * 14);
  if (st.sections.length < 3) {
    issues.push({
      severity: "high", section: "整体结构", quote: "",
      problem: "简历缺少明确的板块（教育 / 经历 / 项目 / 技能），招聘方很难快速定位信息。",
      fix: "按「基本信息 → 教育 → 实习/项目 → 技能 → 奖项」的顺序分块，每块加小标题。",
    });
  }
  const structure = Math.min(100, 35 + st.bullets * 5);
  if (st.bullets < 4) {
    issues.push({
      severity: "medium", section: "排版", quote: "",
      problem: "要点句偏少，经历容易写成大段叙述。",
      fix: "每段经历拆成 2-4 条以动词开头的要点，一条只讲一件事。",
    });
  }
  const impact = Math.min(100, 25 + st.numbers * 8 + st.action_words * 3);
  if (st.numbers < 3) {
    issues.push({
      severity: "high", section: "成果量化", quote: "",
      problem: "几乎看不到数字，成果难以判断。",
      fix: "给每条经历补一个可核实的数字：规模、时长、效率提升、用户量、准确率等。",
    });
  }
  let match = 55;
  if (targetRole) {
    const lowRole = targetRole.toLowerCase();
    const lowText = text.toLowerCase();
    const hits = SKILL_WORDS.filter((w) => lowRole.includes(w.toLowerCase())
      && lowText.includes(w.toLowerCase()));
    match = Math.min(95, 45 + hits.length * 12);
  }
  const expression = Math.min(100, 40 + st.action_words * 5);
  if (st.chars < 300) {
    issues.push({
      severity: "high", section: "篇幅", quote: "",
      problem: "内容过短，无法支撑一次完整筛选。",
      fix: "至少写满一页：教育、2 段经历/项目、技能与成果。",
    });
  } else if (st.chars > 4000) {
    issues.push({
      severity: "medium", section: "篇幅", quote: "",
      problem: "内容偏长，重点不够集中。",
      fix: "压缩到 1-2 页，删掉与目标岗位无关的经历细节。",
    });
  }

  const dims = [
    { name: "完整度", score: completeness, comment: "按可识别的板块数量估算。" },
    { name: "结构清晰", score: structure, comment: "按要点句数量估算。" },
    { name: "成果量化", score: impact, comment: "按数字与动词密度估算。" },
    { name: "岗位匹配", score: match, comment: "按目标岗位关键词命中估算。" },
    { name: "表达专业", score: expression, comment: "按动作词使用情况估算。" },
  ];
  const overall = Math.round(dims.reduce((a, d) => a + d.score, 0) / dims.length);
  const highlights: string[] = [];
  if (st.sections.length) highlights.push("已包含板块：" + st.sections.join("、"));
  if (st.numbers) highlights.push(`检测到 ${st.numbers} 处数字/量化表达`);
  if (st.skills.length) highlights.push("可识别的技能关键词：" + st.skills.slice(0, 10).join("、"));
  return {
    overall,
    dimensions: dims,
    summary: "这是本地规则版分析（未连接聊天模型）：先按结构与量化补齐，再让 AI 做逐条润色。",
    highlights,
    issues: issues.slice(0, 10),
    missing: [],
    keywords: st.skills.slice(0, 12),
    stats: st,
    degraded: true,
  };
}

function normalizeResumeReport(obj: Dict): Dict {
  const pool = asList(obj["dimensions"]);
  const dims = RESUME_DIMENSIONS.map((name, i) => {
    let item: Dict = i < pool.length && isDict(pool[i]) ? pool[i] as Dict : {};
    const named = pool.find((d) => isDict(d) && str(d["name"] || d["dimension"]) === name);
    if (isDict(named)) item = named;
    return {
      name,
      score: score100(item["score"], 60),
      comment: str(item["comment"] || item["advice"] || item["reason"]).slice(0, 300),
    };
  });
  const issues: Dict[] = [];
  for (const it of asList(obj["issues"]).slice(0, 12)) {
    if (!isDict(it)) continue;
    const sev = str(it["severity"] || it["level"]).toLowerCase();
    issues.push({
      severity: ["high", "medium", "low"].includes(sev) ? sev : "medium",
      section: str(it["section"] || it["where"]).slice(0, 60),
      quote: str(it["quote"] || it["original"]).slice(0, 300),
      problem: str(it["problem"] || it["issue"]).slice(0, 400),
      fix: str(it["fix"] || it["suggestion"] || it["action"]).slice(0, 500),
    });
  }
  const avg = Math.round(dims.reduce((a, d) => a + d.score, 0) / dims.length);
  return {
    overall: score100(obj["overall"] || obj["score"], avg),
    dimensions: dims,
    summary: str(obj["summary"] || obj["comment"]).slice(0, 800),
    highlights: textList(obj["highlights"], 8, 300),
    issues,
    missing: textList(obj["missing"], 8, 200),
    keywords: textList(obj["keywords"], 16, 40),
    stats: resumeStats(""),
    degraded: false,
  };
}

// ---------------- 简历：三个 AI 能力 ----------------

const ANALYZE_SYSTEM = (
  "你是一位有 10 年招聘经验的简历顾问，服务对象是职场新人。"
  + "请严格依据用户给出的简历原文分析，不要臆测或编造简历里没有的信息。"
  + "评分维度固定为：完整度、结构清晰、成果量化、岗位匹配、表达专业（各 0-100）。"
  + "问题必须可定位：能引用原文就引用；quote 找不到对应原文时留空字符串。"
  + "只输出 JSON 对象，不要 Markdown 代码围栏，不要任何解释。JSON 结构："
  + '{"overall":0-100,"dimensions":[{"name":"完整度","score":0-100,"comment":""},'
  + '{"name":"结构清晰","score":0-100,"comment":""},{"name":"成果量化","score":0-100,"comment":""},'
  + '{"name":"岗位匹配","score":0-100,"comment":""},{"name":"表达专业","score":0-100,"comment":""}],'
  + '"summary":"两三句话总评","highlights":["亮点"],'
  + '"issues":[{"severity":"high|medium|low","section":"板块","quote":"原文",'
  + '"problem":"为什么是问题","fix":"具体怎么改"}],'
  + '"missing":["缺失的关键信息"],"keywords":["岗位相关关键词"]}'
);

export async function analyzeResume(
  resumeText: unknown, targetRole = "", jd = "",
): Promise<Dict> {
  const text = clip(resumeText, MAX_RESUME).trim();
  if (text.length < 50) throw new InterviewError("简历内容太短，至少粘贴 50 个字符");
  const role = clip(targetRole, 120);
  const jdText = clip(jd, MAX_JD);
  const user = `目标岗位：${role || "未填写"}\n\n岗位 JD（可能为空）：\n${jdText || "（无）"}\n\n简历原文：\n${text}`;
  const obj = await llmJson(ANALYZE_SYSTEM, user, 2200, "interview_resume");
  if (isDict(obj)) {
    const out = normalizeResumeReport(obj);
    out["stats"] = resumeStats(text);
    return out;
  }
  return localResumeReport(text, role);
}

const BUILD_SYSTEM = (
  "你是简历撰写教练，帮助职场新人把真实经历整理成一份可投递的简历。"
  + "硬性规则："
  + "1) 只能使用用户明确提供的事实；缺失的公司名、时间、数字一律不要编造，"
  + "数字缺失时在该条末尾写「（量级待补）」，不要编；"
  + "2) 只写一页，按相关度排序：最相关的经历 → 项目 → 教育 → 技能；"
  + "3) 每条经历 1-2 行，统一写成「动作 + 方法/工具 + 结果」，"
  + "去掉「认真负责、学习能力强」这类空泛描述；"
  + "4) 有目标岗位 / JD 时，优先保留与之相关的证据，按岗位关键词排序；"
  + "5) 结构化事实优先于访谈原文，两者冲突时以事实为准。"
  + "输出 Markdown 简历（不要代码围栏），并给出最多 5 个补齐关键信息的追问。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"resume_markdown":"完整简历 Markdown","followups":["具体问题"],'
  + '"gaps":[{"section":"projects","need":"缺结果数字"}],'
  + '"used_facts":["用到的用户事实"],"warnings":["需要用户确认或补充的地方"]}'
  + "gaps 的 section 取值：basic / education / experience / projects / skills / extra。"
);

const GUIDE_SECTIONS = ["basic", "education", "experience", "projects", "skills", "extra"];

const GUIDE_TITLES: Record<string, string> = {
  basic: "基本信息",
  education: "教育背景",
  experience: "实习 / 工作经历",
  projects: "项目经历",
  skills: "技能与证书",
  extra: "其他信息",
};

const GUIDE_NEEDS: Record<string, string> = {
  basic: "补姓名、城市、联系方式和求职意向",
  education: "补学校、专业、就读时间；有 GPA 或排名更好",
  experience: "补一段实习 / 兼职：你负责什么 → 用什么方法 → 做出什么结果",
  projects: "补一段项目：你负责什么 → 用什么方法 → 做出什么结果",
  skills: "补技能，并各配一句「用它做过什么」",
};

function normalizeFacts(v: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isDict(v)) return out;
  for (const key of GUIDE_SECTIONS) {
    const raw = v[key];
    let items: unknown[];
    if (typeof raw === "string") items = [raw];
    else if (Array.isArray(raw)) items = raw;
    else continue;
    const vals: string[] = [];
    for (const item of items.slice(0, 8)) {
      let one: unknown = item;
      if (isDict(one)) one = one["text"] || one["content"] || "";
      const s = str(one).slice(0, 300);
      if (s && !vals.includes(s)) vals.push(s);
    }
    if (vals.length) out[key] = vals;
  }
  return out;
}

function mergeFacts(a: Record<string, string[]>, b: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of GUIDE_SECTIONS) {
    const vals: string[] = [];
    for (const it of [...(a[key] ?? []), ...(b[key] ?? [])]) {
      const s = str(it);
      if (s && !vals.includes(s)) vals.push(s);
    }
    if (vals.length) out[key] = vals.slice(0, 8);
  }
  return out;
}

function factsText(facts: Record<string, string[]>): string {
  const lines: string[] = [];
  for (const key of GUIDE_SECTIONS) {
    const vals = facts[key] ?? [];
    if (!vals.length) continue;
    lines.push("[" + GUIDE_TITLES[key] + "]");
    for (const v of vals) lines.push("- " + v);
  }
  return lines.join("\n");
}

function normalizeGaps(v: unknown, followups?: unknown): Dict[] {
  const out: Dict[] = [];
  for (const it of asList(v).slice(0, 6)) {
    if (isDict(it)) {
      const need = str(it["need"] || it["text"] || it["question"]).slice(0, 200);
      if (!need) continue;
      const sec = str(it["section"]);
      out.push({ section: GUIDE_SECTIONS.includes(sec) ? sec : "extra", need });
    } else {
      const s = str(it).slice(0, 200);
      if (s) out.push({ section: "extra", need: s });
    }
  }
  if (!out.length) {
    for (const s of textList(followups, 5, 200)) out.push({ section: "extra", need: s });
  }
  return out.slice(0, 6);
}

function guideCoverage(
  profile: Dict, facts?: Record<string, string[]>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of GUIDE_SECTIONS) {
    const text = sectionText(profile, facts ?? {}, key);
    const n = text.length;
    let score = 0;
    if (key === "basic") score = n >= 12 ? 100 : (n >= 6 ? 60 : 0);
    else if (key === "education") {
      score = n >= 6 ? 40 : 0;
      if (n >= 15) score += 30;
      if (/GPA|绩点|排名|奖学金|课程/i.test(text)) score += 30;
    } else if (key === "experience" || key === "projects") {
      score = n >= 10 ? 40 : 0;
      if (n >= 30) score += 30;
      if (/\d/.test(text)) score += 30;
    } else if (key === "skills") score = n >= 6 ? 100 : (n >= 3 ? 50 : 0);
    else score = n >= 4 ? 60 : 0;
    out[key] = Math.min(100, score);
  }
  return out;
}

function guideMissing(cov: Record<string, number>): string[] {
  const out: string[] = [];
  if ((cov["basic"] ?? 0) < 60) out.push(GUIDE_NEEDS["basic"]);
  if ((cov["education"] ?? 0) < 40) out.push(GUIDE_NEEDS["education"]);
  if (Math.max(cov["experience"] ?? 0, cov["projects"] ?? 0) < 70) out.push(GUIDE_NEEDS["projects"]);
  if ((cov["skills"] ?? 0) < 50) out.push(GUIDE_NEEDS["skills"]);
  return out;
}

function guideEnough(cov: Record<string, number>): boolean {
  return (cov["basic"] ?? 0) >= 60
    && (cov["education"] ?? 0) >= 40
    && Math.max(cov["experience"] ?? 0, cov["projects"] ?? 0) >= 70
    && (cov["skills"] ?? 0) >= 50;
}

function sectionText(profile: Dict, facts: Record<string, string[]>, key: string): string {
  const parts: string[] = [];
  const val = profile[key];
  if (typeof val === "string") parts.push(val);
  else if (Array.isArray(val)) {
    for (const x of val) parts.push(str(x));
  }
  parts.push(...(facts[key] ?? []));
  return parts.filter(Boolean).join("\n").trim();
}

function localGaps(
  profile: Dict, facts: Record<string, string[]>, skipped: string[], qa?: unknown,
): Dict[] {
  const cov = guideCoverage(profile, mergeFacts(facts, qaFacts(qa)));
  const out: Dict[] = [];
  if ((cov["basic"] ?? 0) < 60) out.push({ section: "basic", need: GUIDE_NEEDS["basic"] });
  if ((cov["education"] ?? 0) < 40) out.push({ section: "education", need: GUIDE_NEEDS["education"] });
  if (Math.max(cov["experience"] ?? 0, cov["projects"] ?? 0) < 70) {
    out.push({ section: "projects", need: GUIDE_NEEDS["projects"] });
  }
  if ((cov["skills"] ?? 0) < 50) out.push({ section: "skills", need: GUIDE_NEEDS["skills"] });
  for (const q of skipped) out.push({ section: "extra", need: "你跳过了这题，可以补充：" + q });
  return out.slice(0, 6);
}

function qaText(qa: unknown, limit = 30, each = 1200): string {
  const lines: string[] = [];
  for (const it of asList(qa).slice(0, limit)) {
    if (!isDict(it)) continue;
    const q = str(it["q"] || it["question"]).slice(0, 400);
    const a = str(it["a"] || it["answer"]).slice(0, each);
    if (q || a) lines.push("问：" + q + "\n答：" + (a || "（未回答）"));
  }
  return lines.join("\n\n");
}

const SKIP_ANSWER = "（跳过这题）";

function skippedQuestions(qa: unknown): string[] {
  const out: string[] = [];
  for (const it of asList(qa)) {
    if (!isDict(it)) continue;
    const a = str(it["a"] || it["answer"]).trim();
    const q = str(it["q"] || it["question"]).slice(0, 400);
    if (q && a.includes(SKIP_ANSWER)) out.push(q);
  }
  return out;
}

function withSkipped(followups: unknown, skipped: string[]): string[] {
  const out = [...(Array.isArray(followups) ? followups as string[] : [])];
  for (const q of skipped) {
    const item = "你跳过了这题，可以补充：" + q;
    if (!out.includes(item)) out.push(item);
  }
  return out.slice(0, 8);
}

function localResumeMarkdown(
  profile: unknown, role = "", qa?: unknown, factsInput?: unknown,
): string {
  const data: Record<string, string> = {};
  if (isDict(profile)) {
    for (const k of ["basic", "education", "experience", "projects", "skills", "extra"]) {
      data[k] = str(profile[k]);
    }
  } else {
    data["basic"] = "";
    data["education"] = "";
    data["experience"] = "";
    data["projects"] = "";
    data["skills"] = "";
    data["extra"] = str(profile);
  }

  const facts = normalizeFacts(factsInput);
  for (const key of Object.keys(data)) {
    const items = facts[key] ?? [];
    if (!items.length) continue;
    const extraLines = items.map((x) => "- " + x).join("\n");
    data[key] = data[key] ? (data[key].replace(/\s+$/, "") + "\n" + extraLines).trim() : extraLines;
  }

  const lines: string[] = ["# 简历" + (role ? "｜" + role : ""), ""];
  if (role) lines.push("## 求职意向", "", role, "");
  if (data["basic"]) lines.push("## 基本信息", "", ...data["basic"].split(/\r?\n/), "");
  for (const [key, title] of [
    ["education", "教育背景"],
    ["experience", "实习 / 工作经历"],
    ["projects", "项目经历"],
    ["skills", "技能与证书"],
  ] as Array<[string, string]>) {
    const body = data[key];
    if (!body) continue;
    lines.push("## " + title, "");
    for (const line of body.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      lines.push("-*•·".includes(s.slice(0, 1)) ? s : "- " + s);
    }
    lines.push("");
  }

  const qaLines: string[] = [];
  for (const it of asList(qa)) {
    if (!isDict(it)) continue;
    const a = str(it["a"] || it["answer"]);
    const q = str(it["q"] || it["question"]).slice(0, 200);
    if (!a || a.includes(SKIP_ANSWER)) continue;
    if (q) qaLines.push("**" + q + "**", "");
    qaLines.push(a, "");
  }

  const extra = data["extra"];
  if (extra || qaLines.length) {
    lines.push("## 补充信息", "");
    if (extra) lines.push(extra, "");
    lines.push(...qaLines);
  }

  if (!["basic", "education", "experience", "projects", "skills"].some((k) => data[k])) {
    lines.push("> 目前只有零散信息。先把教育、项目、技能写成要点句，再生成一版。", "");
  }
  return lines.join("\n").replace(/\s+$/, "") + "\n";
}

export async function buildResume(
  profile: unknown, targetRole = "", jd = "", qa?: unknown, factsInput?: unknown,
): Promise<Dict> {
  const facts = normalizeFacts(factsInput);
  const factsTextValue = factsText(facts);
  let profileText: string;
  if (typeof profile === "string") profileText = clip(profile, MAX_PROFILE);
  else {
    try {
      profileText = JSON.stringify(profile ?? {}, null, 2);
    } catch {
      profileText = clip(profile, MAX_PROFILE);
    }
  }
  const qaTextValue = qaText(qa, 20, 900);
  const skipped = skippedQuestions(qa);
  if ((profileText + "\n" + qaTextValue + "\n" + factsTextValue).trim().length < 20) {
    throw new InterviewError("请先填写一些真实信息（教育、经历、项目、技能）");
  }
  const role = clip(targetRole, 120);
  let user = `目标岗位：${role || "未填写"}\n\n岗位 JD（可能为空）：\n${clip(jd, 5000) || "（无）"}\n\n用户提供的事实（JSON 或自由文本）：\n${clip(profileText, 8000)}`;
  if (factsTextValue) {
    user += "\n\n结构化事实（优先使用；这里已经是用户逐条确认过的内容，"
      + "与访谈原文冲突时以此为准）：\n" + clip(factsTextValue, 8000);
  }
  if (qaTextValue) user += "\n\n访谈原文（只作补充，不要照抄口语）：\n" + qaTextValue;
  if (skipped.length) {
    user += "\n\n用户跳过了这些问题，没有提供任何信息，绝对不要替对方编造。"
      + "请在 followups 里列出这些需要补充的主题：\n"
      + skipped.map((q) => "- " + q).join("\n");
  }
  const obj = await llmJson(BUILD_SYSTEM, user, 3000, "interview_build");
  if (isDict(obj)) {
    const md = str(obj["resume_markdown"] || obj["markdown"]);
    if (md) {
      const followups = withSkipped(textList(obj["followups"], 5, 240), skipped);
      return {
        resume_markdown: md,
        followups,
        gaps: normalizeGaps(obj["gaps"], followups),
        used_facts: textList(obj["used_facts"], 20, 200),
        warnings: textList(obj["warnings"], 8, 240),
        degraded: false,
      };
    }
  }
  // 本地兜底：按六个栏目拼结构化简历，只搬用户写下的原话，不新增任何事实
  const source = isDict(profile) ? profile : profileText;
  const out: Dict = {
    resume_markdown: localResumeMarkdown(source, role, qa, facts),
    followups: withSkipped([
      "每段经历分别做出了什么可量化的结果（数字 / 比例 / 规模）？",
      "你在每段经历里具体负责哪一部分，团队还有谁？",
      "目标岗位最看重的 2-3 项技能，你有对应的项目证据吗？",
    ], skipped),
    gaps: localGaps(isDict(profile) ? profile : {}, facts, skipped, qa),
    used_facts: [],
    warnings: ["未连接聊天模型：这一版只是把栏目内容整理成简历结构，"
      + "数字、时间与措辞请自行核对。"],
    degraded: true,
  };
  if (isDict(obj)) {
    (out["warnings"] as string[]).unshift("模型没有返回简历正文，已按你填写的栏目整理了一版。");
  }
  return out;
}

// ---------------- 简历原文 → 六个栏目 ----------------

const IMPORT_SYSTEM = (
  "你是简历信息整理助手。把用户粘贴的简历原文拆进六个固定栏目，"
  + "只搬运原文里已有的事实：不要改写、不要补全、不要编造；原文没有的栏目留空字符串。"
  + "栏目说明：basic=姓名/城市/联系方式/求职意向；education=学校/专业/时间/GPA/课程；"
  + "experience=实习或工作；projects=项目；skills=技能/证书/奖项；extra=其他。"
  + "每栏保留原文的换行与要点（一行一条，保留 - 前缀）。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"basic":"","education":"","experience":"","projects":"","skills":"","extra":"",'
  + '"warnings":["需要用户自己核对或补充的地方"]}'
);

const PROFILE_KEYS = ["basic", "education", "experience", "projects", "skills", "extra"];

// 小标题 → 栏目。只做精确匹配，避免把「获校级一等奖学金」这类正文当成标题吃掉。
const IMPORT_TITLES: Record<string, string> = {
  基本信息: "basic", 个人信息: "basic", 联系方式: "basic", 个人资料: "basic",
  教育: "education", 教育背景: "education", 教育经历: "education",
  学历: "education", 学习经历: "education",
  实习: "experience", 实习经历: "experience", 工作经历: "experience",
  工作履历: "experience", 职业经历: "experience", 实践经历: "experience",
  项目: "projects", 项目经历: "projects", 项目经验: "projects", 科研经历: "projects",
  技能: "skills", 专业技能: "skills", 技能证书: "skills", 技能与证书: "skills",
  证书: "skills", 奖项: "skills", 荣誉: "skills", 获奖情况: "skills",
  荣誉奖项: "skills", 获奖: "skills",
};

function sectionKey(line: unknown): string | undefined {
  let probe = String(line ?? "").replace(/^[#\s>*\-•·]+|[:：\s]+$/g, "");
  probe = probe.replace(/^[一二三四五六七八九十\d]+[、.．)]\s*/, "");
  probe = probe.replace(/[（(][^）)]{0,12}[）)]$/, "").trim();
  return IMPORT_TITLES[probe];
}

function localImportProfile(text: unknown): Record<string, string> {
  const data: Record<string, string[]> = {};
  for (const k of PROFILE_KEYS) data[k] = [];
  let current = "extra";
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const key = sectionKey(line);
    if (key) {
      current = key;
      continue;
    }
    // 「技能：Python / Vue」这种一行式：标题 + 冒号 + 内容，直接归到对应栏目
    const m = line.match(/^([^：:]{2,10})[：:]\s*(.+)$/);
    if (m) {
      const k2 = IMPORT_TITLES[m[1].replace(/^[#\s>*\-•·]+/, "").trim()];
      if (k2) {
        data[k2].push(m[2].trim());
        current = k2;
        continue;
      }
    }
    data[current].push(line);
  }
  const out: Record<string, string> = {};
  for (const k of PROFILE_KEYS) out[k] = data[k].join("\n").trim();
  return out;
}

function profileTextOf(v: unknown): string {
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (const itemRaw of v.slice(0, 30)) {
      let item: unknown = itemRaw;
      if (isDict(item)) item = item["text"] || item["content"] || "";
      const s = str(item);
      if (s) out.push(s);
    }
    return out.join("\n");
  }
  return str(v);
}

export async function extractProfile(resumeText: unknown): Promise<Dict> {
  const text = clip(resumeText, MAX_RESUME).trim();
  if (text.length < 50) throw new InterviewError("简历内容太短，至少粘贴 50 个字符");
  const obj = await llmJson(IMPORT_SYSTEM, "简历原文：\n" + text, 2200, "interview_import");
  if (isDict(obj)) {
    const profile: Record<string, string> = {};
    for (const k of PROFILE_KEYS) profile[k] = profileTextOf(obj[k]).slice(0, 3000);
    if (Object.values(profile).some(Boolean)) {
      return {
        profile,
        warnings: textList(obj["warnings"], 6, 120),
        degraded: false,
      };
    }
  }
  return {
    profile: localImportProfile(text),
    warnings: ["未连接聊天模型：按小标题拆分，结果需要你核对一遍。"],
    degraded: true,
  };
}

const POLISH_SYSTEM = (
  "你是简历润色师。只改措辞与结构，不新增事实、不虚构数字。"
  + "逐条处理用户给出的简历要点：original 保留原文，rewritten 给出改写，"
  + "reason 用一句话说明改了什么（动词、量化、结构、去冗余）。"
  + "若原文没有数字，不要替用户编造，可在 warnings 里提醒补充。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"summary":"整体改写说明","bullets":[{"original":"","rewritten":"","reason":""}],'
  + '"resume_markdown":"应用改写后的完整简历 Markdown","warnings":[""]}'
);

export async function polishResume(
  resumeText: unknown, targetRole = "", mode = "impact",
): Promise<Dict> {
  const text = clip(resumeText, MAX_RESUME).trim();
  if (text.length < 30) throw new InterviewError("简历内容太短，至少粘贴 30 个字符");
  const modeName = ({
    impact: "强化成果量化（补数字、补结果，但不许编造）",
    concise: "精简去冗余，一条只讲一件事",
    professional: "换成更专业的书面表达",
    star: "按 STAR（情境-任务-行动-结果）展开",
  } as Record<string, string>)[str(mode)] ?? "强化成果量化";
  const user = `目标岗位：${clip(targetRole, 120) || "未填写"}\n润色模式：${modeName}\n\n简历原文：\n${text}`;
  const obj = await llmJson(POLISH_SYSTEM, user, 3000, "interview_polish");
  if (isDict(obj)) {
    const bullets: Dict[] = [];
    for (const it of asList(obj["bullets"]).slice(0, 30)) {
      if (!isDict(it)) continue;
      bullets.push({
        original: str(it["original"]).slice(0, 500),
        rewritten: str(it["rewritten"] || it["after"]).slice(0, 800),
        reason: str(it["reason"]).slice(0, 300),
      });
    }
    return {
      summary: str(obj["summary"]).slice(0, 600),
      bullets,
      resume_markdown: str(obj["resume_markdown"] || obj["markdown"]),
      warnings: textList(obj["warnings"], 8, 240),
      degraded: false,
    };
  }
  return {
    summary: "未连接聊天模型：下面按本地规则给出可执行的润色方向。",
    bullets: localPolishBullets(text),
    resume_markdown: "",
    warnings: ["AI 润色不可用时不会改写原文，请参考每条建议手动调整。"],
    degraded: true,
  };
}

function localPolishBullets(text: unknown): Dict[] {
  const out: Dict[] = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim().replace(/^[-*•·\s]+/, "").trim();
    if (s.length < 8) continue;
    const reason: string[] = [];
    if (!/\d/.test(s)) reason.push("补一个可核实的数字（规模 / 比例 / 时长 / 结果）");
    if (!ACTION_WORDS.some((w) => s.includes(w))) reason.push("用动词开头（负责 / 搭建 / 优化 / 推动）");
    if (s.length > 120) reason.push("一句话只讲一件事，超过 120 字就拆分");
    if (!reason.length) reason.push("保留事实，可再压缩修饰语");
    out.push({ original: s.slice(0, 500), rewritten: "", reason: reason.join("；") });
    if (out.length >= 12) break;
  }
  return out;
}

// ---------------- JD 匹配 ----------------

const JD_SYSTEM = (
  "你是招聘顾问。对照岗位 JD 审核简历，判断关键词与能力的覆盖情况。"
  + "只能依据简历原文举证，不要编造经历。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"match_score":0-100,"summary":"","covered":[{"keyword":"","evidence":"简历原文"}],'
  + '"missing":[{"keyword":"","suggestion":"怎么补"}],"questions":["针对该岗位可能被问到的问题"]}'
);

export async function matchJd(
  resumeText: unknown, jd: unknown, targetRole = "",
): Promise<Dict> {
  const text = clip(resumeText, MAX_RESUME).trim();
  const jdText = clip(jd, MAX_JD).trim();
  if (text.length < 50) throw new InterviewError("请先提供简历内容");
  if (jdText.length < 20) throw new InterviewError("请粘贴完整的岗位 JD");
  const user = `目标岗位：${clip(targetRole, 120) || "未填写"}\n\n岗位 JD：\n${jdText}\n\n简历原文：\n${text}`;
  const obj = await llmJson(JD_SYSTEM, user, 1800, "interview_jd");
  if (isDict(obj)) {
    const covered: Dict[] = [];
    for (const it of asList(obj["covered"]).slice(0, 20)) {
      if (isDict(it)) {
        covered.push({
          keyword: str(it["keyword"]).slice(0, 60),
          evidence: str(it["evidence"]).slice(0, 300),
        });
      }
    }
    const missing: Dict[] = [];
    for (const it of asList(obj["missing"]).slice(0, 20)) {
      if (isDict(it)) {
        missing.push({
          keyword: str(it["keyword"]).slice(0, 60),
          suggestion: str(it["suggestion"]).slice(0, 300),
        });
      }
    }
    return {
      match_score: score100(obj["match_score"] || obj["score"], 60),
      summary: str(obj["summary"]).slice(0, 600),
      covered,
      missing,
      questions: textList(obj["questions"], 10, 240),
      degraded: false,
    };
  }
  return localJdMatch(text, jdText);
}

function localJdMatch(resumeText: string, jdText: string): Dict {
  let jdSkills = SKILL_WORDS.filter((w) => jdText.toLowerCase().includes(w.toLowerCase()));
  if (!jdSkills.length) {
    const found = jdText.match(/[A-Za-z][A-Za-z0-9+#.]{1,20}/g) ?? [];
    jdSkills = Array.from(new Set(found)).slice(0, 12);
  }
  const covered: Dict[] = [];
  const missing: Dict[] = [];
  const low = resumeText.toLowerCase();
  for (const w of jdSkills) {
    if (low.includes(w.toLowerCase())) {
      covered.push({ keyword: w, evidence: "简历中出现该关键词" });
    } else {
      missing.push({
        keyword: w,
        suggestion: "如果确有相关经历，补一条项目证据；没有就不要硬写。",
      });
    }
  }
  const total = Math.max(1, jdSkills.length);
  const score = jdSkills.length ? Math.round(100 * covered.length / total) : 50;
  return {
    match_score: Math.max(20, Math.min(95, score)),
    summary: "本地关键词比对结果（未连接聊天模型）。",
    covered,
    missing,
    questions: [],
    degraded: true,
  };
}

// ---------------- AI 访谈：简历引导 / 职业盘点 ----------------

const MAX_GUIDE_STEPS = 10;

// 题库按「整块经历」设计：一次问负责什么 → 怎么做 → 结果如何。
const RESUME_GUIDE_BANK: Array<Dict> = [
  {
    field: "role",
    question: "这份简历准备投什么岗位或方向（比如数据分析、后端开发、产品运营）？",
    why: "岗位决定简历筛什么、按什么顺序写。",
    examples: ["数据分析", "后端开发", "产品运营", "还没定"],
  },
  {
    field: "basic",
    question: "先补抬头：你的姓名、所在城市、联系方式，以及求职意向是什么？",
    why: "抬头不完整，HR 没法联系你。",
    examples: ["张三，深圳，138xxxx，求职方向：数据分析"],
  },
  {
    field: "education",
    question: "教育背景说一下：学校、专业、就读时间，有 GPA、排名或奖学金吗？",
    why: "应届生的教育背景是重要证据。",
    examples: ["深圳大学 数学与应用数学 2023.09-2027.06，GPA 3.6/4.0",
      "专业前 10%，拿过校级奖学金"],
  },
  {
    field: "experience",
    question: "挑一段最拿得出手的经历（实习、课程项目、竞赛、社团都算），"
      + "一句话说清：你负责什么 → 用什么方法 → 做出什么结果？",
    why: "一段完整经历胜过十句自我评价。",
    examples: ["我负责清洗数据，用 Python 处理 3 万条记录，把整理时间从 2 小时降到 20 分钟",
      "我在竞赛里做建模，负责模型和论文，拿了省三"],
  },
  {
    field: "experience",
    question: "这段经历有什么数字或规模吗（人数、时长、准确率、排名都行，"
      + "记不清就说个大概量级）？",
    why: "数字决定这条经历可信不可信。",
    examples: ["大约几十人", "准确率六成左右", "一周左右", "确实没有数字"],
  },
  {
    field: "projects",
    question: "除了刚才那段，还有没有课程设计、毕设或自己做的作品？"
      + "一句话说清做了什么、你负责哪部分。",
    why: "项目能证明你会做什么，课程名本身没有说服力。",
    examples: ["做过成绩表处理脚本，用 pandas 按学号排序并导出 Excel",
      "毕设做了一个推荐系统，负责特征和评估"],
  },
  {
    field: "skills",
    question: "你实际用过哪些工具或技能？每个配一句「用它做过什么」。",
    why: "技能栏要真实，面试会追问。",
    examples: ["Python：写过数据清洗脚本", "Excel：做过成绩统计", "SQL：课程里查过数据"],
  },
  {
    field: "extra",
    question: "还有没有奖项、证书、志愿活动、班级工作或自学作品？",
    why: "这些能补足经历空白。",
    examples: ["数学建模省三", "CET-6", "班级学习委员"],
  },
  {
    field: "education",
    question: "教育里还有能加分的吗：核心课程、课程成绩、毕业设计或论文题目？",
    why: "课程和成绩能证明你和岗位相关。",
    examples: ["主修数学分析、高等代数、Python 程序设计", "专业课平均 85"],
  },
  {
    field: "skills",
    question: "目标岗位最看重的 2-3 项能力，你有对应的例子吗？没有就说说你最强的一项。",
    why: "把能力对上岗位要求，简历才有针对性。",
    examples: ["Python 数据分析", "沟通协作", "自学能力"],
  },
];

const CAREER_GUIDE_BANK: Array<Dict> = [
  {
    question: "先介绍一下：你的专业、年级、学校，以及目前最困惑的是什么？",
    why: "先确定你站在哪里。",
    examples: ["数学专业大四，不知道投什么", "计算机应届，想做技术但怕卷", "不知道自己能做什么"],
  },
  {
    question: "过去一年里，做什么事时你会比较投入，甚至忘记时间？",
    why: "兴趣往往藏在注意力里。",
    examples: ["写代码 / 做数据分析", "写文章 / 做视频", "和人聊天、组织活动", "解数学题"],
  },
  {
    question: "有没有什么事是你明显不喜欢、做起来很消耗的？",
    why: "排除项和喜欢同样重要。",
    examples: ["不喜欢频繁应酬", "不喜欢长时间对着表格", "不喜欢纯销售"],
  },
  {
    question: "别人常找你帮什么忙？这通常是你相对擅长的地方。",
    why: "外部反馈比自我评价更可靠。",
    examples: ["帮同学讲题", "帮忙修电脑 / 做表格", "组织活动", "写文案"],
  },
  {
    question: "你更看重工作的哪一面：成长、稳定、薪资、兴趣、城市、工作强度？可以排序。",
    why: "价值观决定方向取舍。",
    examples: ["成长 > 薪资 > 稳定", "稳定 > 城市 > 兴趣", "先赚钱再谈兴趣"],
  },
  {
    question: "你能接受的城市、行业或岗位类型有哪些？有没有明确不能接受的？",
    why: "现实约束会直接排除一些方向。",
    examples: ["只想留深圳", "可以接受出差", "不考虑销售岗"],
  },
  {
    question: "你目前已有的技能、证书、经历有哪些？包括课程、项目、兼职。",
    why: "方向要建立在已有积累上。",
    examples: ["Python、SQL", "教师资格证", "社团运营", "家教经历"],
  },
  {
    question: "如果三年后回头看，你希望自己已经拥有了什么？",
    why: "把模糊的愿望变成可验证的目标。",
    examples: ["能独立负责一个项目", "有一份稳定的工作", "攒到第一桶金", "成为某个领域的高手"],
  },
  {
    question: "有没有现实约束，比如经济压力、家庭期待、时间限制？",
    why: "规划必须能执行。",
    examples: ["需要尽快赚钱", "家里希望考编", "只能边工作边准备"],
  },
];

interface QaItem {
  q: string;
  a: string;
  f: string;
}

function normalizeQa(qa: unknown): QaItem[] {
  const out: QaItem[] = [];
  for (const it of asList(qa).slice(0, 30)) {
    if (!isDict(it)) continue;
    const q = str(it["q"] || it["question"]).slice(0, 500);
    const a = str(it["a"] || it["answer"]).slice(0, 2000);
    const f = str(it["f"] || it["field"]).slice(0, 20);
    if (q || a) out.push({ q, a, f });
  }
  return out;
}

function qaFacts(qa: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const it of asList(qa)) {
    if (!isDict(it)) continue;
    const field = str(it["f"]);
    const a = str(it["a"]);
    if (GUIDE_SECTIONS.includes(field) && a && !a.includes(SKIP_ANSWER)) {
      (out[field] ??= []).push(a.slice(0, 300));
    }
  }
  return out;
}

function roleSet(role: unknown): boolean {
  const r = str(role);
  if (!r) return false;
  return !(["未填写", "不知道", "不确定", "未定", "无"].includes(r)
    || r.startsWith("还没") || r.startsWith("暂不"));
}

function looksLikeQuestion(q: unknown): boolean {
  const s = str(q);
  return s.length >= 4 && (s.endsWith("？") || s.endsWith("?"));
}

function localGuide(
  domain: string, step: number, profile: Dict, hint: boolean,
  facts: Record<string, string[]>, role = "",
): Dict {
  const bank = domain === "career" ? CAREER_GUIDE_BANK : RESUME_GUIDE_BANK;
  let index = Math.max(0, Math.min(step, bank.length));
  if (domain === "resume" && !hint) {
    // 表单里已经填过的板块、已经问过的岗位不用重复问；游标要跟着一起前移
    while (index < bank.length) {
      const field = str(bank[index]["field"]);
      if (field === "role" && roleSet(role)) index += 1;
      else if (field && field !== "role" && sectionText(profile, facts, field)) index += 1;
      else break;
    }
  }
  const cov = guideCoverage(profile, facts);
  const missing = guideMissing(cov);
  if (index >= bank.length) {
    return {
      question: "", why: "", examples: [], hint: "", field: "",
      done: true, summary: "信息已经比较完整，可以生成简历了。",
      step: index, facts: {}, coverage: cov, missing,
      enough: guideEnough(cov), degraded: true,
    };
  }
  const item = bank[index];
  const examples = asList(item["examples"]).slice(0, 4).map(str);
  let hintText = "";
  if (hint) hintText = "可以从这些里挑一个，或者只说你记得的部分：" + examples.join("；");
  return {
    question: item["question"], why: item["why"], examples,
    hint: hintText, field: item["field"] || "", done: false, summary: "",
    step: hint ? step : index + 1, facts: {},
    coverage: cov, missing, enough: guideEnough(cov), degraded: true,
  };
}

const GUIDE_SYSTEM = (
  "你是简历访谈教练。目标：用尽量少的问题，把用户真实经历变成可直接写进简历的素材。"
  + "硬性规则："
  + "1) 一次只问一个问题，必须是疑问句，20-60 字，以「？」结尾；"
  + "2) 问题要围绕目标岗位需要什么证据，不要跟着上一句闲聊跑偏；"
  + "3) 优先一次问一整段经历：负责什么 → 用什么方法 → 做出什么结果（数字/规模），"
  + "不要把同一段经历拆成多轮；"
  + "4) 不要复述用户原话，不要问「记不清也没关系」这类空话，绝对不要替用户编造事实；"
  + "5) 用户说不知道 / 没有 / 想不起来时，给 2-3 条具体回忆线索，然后换板块，不要纠缠；"
  + "6) 已覆盖的板块不要再问，优先补 missing 里最缺的；"
  + "7) 用户已答 3 题以上且核心板块都有内容时，可以 done=true 结束。"
  + "同时把用户最新回答里的事实抽成要点句，按板块放进 facts（只写用户说过的内容）。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"question":"下一个问题","section":"板块","examples":["可点的句式模板或量级选项"],'
  + '"why":"为什么问","facts":{"projects":["从回答里抽出的要点句"]},'
  + '"hint":"用户求助时的提示","done":false,"summary":""}'
  + "section 取值：basic / education / experience / projects / skills / extra / role。"
);

export async function guideTurn(domainRaw: unknown, payload: Dict): Promise<Dict> {
  const domain = domainRaw === "career" ? "career" : "resume";
  const profile = isDict(payload["profile"]) ? payload["profile"] : {};
  const qa = normalizeQa(payload["qa"]);
  const facts = normalizeFacts(payload["facts"]);
  const qaFactsValue = qaFacts(qa);
  const known = mergeFacts(facts, qaFactsValue);
  const hint = Boolean(payload["hint"]);
  const skip = Boolean(payload["skip"]);
  const stepRaw = payload["step"];
  let step = stepRaw === null || stepRaw === undefined || stepRaw === "" || stepRaw === 0
    ? qa.length
    : Math.max(0, toInt(stepRaw, qa.length));
  // qa 里每条都是「已经问过一轮」：用它兜底，避免没接模型时本地题库反复问同一题
  step = Math.max(step, qa.length);
  const answered = qa.length;
  const current = clip(str(payload["current_question"]), 800);
  const role = clip(str(payload["role"]), 120);
  const jd = clip(str(payload["jd"]), 4000);
  const focus = clip(str(payload["focus"]), 800);

  const local = localGuide(domain, step, profile, hint, known, role);
  if (hint && current) {
    local["question"] = current; // 提示只给回忆线索，不换题
    local["field"] = str(payload["current_field"]) || local["field"];
  }

  // 第一题先把目标岗位定下来：岗位为空时不让模型自由发挥
  if (domain === "resume" && !hint && !skip && answered === 0 && !roleSet(role)) {
    return local;
  }

  const label = domain === "career" ? "职业规划" : "简历";
  let system = GUIDE_SYSTEM + ` 当前领域：${label}。`;
  if (domain === "career") {
    system += " 用户可能是没有工作经历的应届生：不要问「最近这份工作」，"
      + "先从专业、年级、学校、课程项目和目前困惑入手。";
  } else {
    system += " 用户可能是没有实习经历的应届生：先从教育、课程项目、竞赛、"
      + "社团、兼职等入手，不要假设对方有工作经历。";
  }
  let user = `访谈领域：${label}\n目标岗位：${role ? (roleSet(role) ? role : "还没确定，按应届通用模板") : "未填写"}\n岗位 JD：\n${jd || "（无）"}\n\n已有表单信息：\n${JSON.stringify(profile).slice(0, 3000)}\n\n`
    + `已抽出的结构化事实：\n${factsText(facts) || "（暂无）"}\n\n`
    + `已问答记录：\n${qaText(qa, 10, 600) || "（暂无）"}\n\n当前问题：${current || "（尚未开始）"}\n`;
  if (hint) {
    user += "\n用户表示想不起来，请只给 2-3 条回忆线索或例子；question 必须保持当前问题不变。";
  } else if (skip) {
    user += "\n用户跳过了当前问题。请换一个不同的问题（换方向或换角度），不要重复当前问题。";
  } else {
    user += "\n请决定下一个问题，同时抽取这一轮回答里的事实。";
  }
  if (focus) {
    user += "\n这一轮访谈要优先补齐这个缺口（仍要一次只问一个问题）：\n" + focus;
  }
  const obj = await llmJson(system, user, 800, "interview_guide");
  if (isDict(obj)) {
    const newFacts = normalizeFacts(obj["facts"]);
    const merged = mergeFacts(mergeFacts(facts, newFacts), qaFactsValue);
    const cov = guideCoverage(profile, merged);
    const missing = guideMissing(cov);
    const enough = guideEnough(cov);
    let done = Boolean(obj["done"]) && !hint;
    if (answered + 1 >= MAX_GUIDE_STEPS) done = true;
    if (enough && answered + 1 >= 3) done = true;
    const rawQ = str(obj["question"]).slice(0, 400);
    if (skip && rawQ && rawQ === current) {
      // 模型仍然重复了被跳过的问题：用本地题库往前走一题，保证「跳过」有效
      return {
        ...local, facts: newFacts, coverage: cov, missing, enough,
      };
    }
    let q = rawQ;
    if (hint && current) q = current;
    let field = str(obj["section"] || obj["field"]);
    if (!GUIDE_SECTIONS.includes(field) && field !== "role") field = "";
    if (!looksLikeQuestion(q)) {
      // 模型给的是陈述句 / 空题：直接用本地题库，保证每题都能回答
      q = String(local["question"] ?? "");
      field = str(local["field"]);
    }
    if (done) q = "";
    let summary = str(obj["summary"]).slice(0, 400);
    if (done && !summary) {
      summary = "核心信息已经够了，可以先生成一版；剩下的缺口在结果页继续补。";
    }
    return {
      question: q,
      why: str(obj["why"]).slice(0, 300),
      examples: textList(obj["examples"] || obj["options"], 4, 120),
      field,
      hint: str(obj["hint"]).slice(0, 800),
      done,
      summary,
      step: hint ? step : step + 1,
      facts: newFacts,
      coverage: cov,
      missing,
      enough,
      degraded: false,
    };
  }
  return { ...local, facts: {} };
}

// ---------------- 职业生涯规划 ----------------

interface CareerTemplate {
  name: string;
  one_liner: string;
  keywords: string[];
  entry_roles: string[];
  skills: string[];
  path: Array<[string, string]>;
  risks: string[];
  verify: string[];
}

const CAREER_TEMPLATES: CareerTemplate[] = [
  {
    name: "数据分析 / 商业分析", one_liner: "用数据回答业务问题，做决策支持。",
    keywords: ["数据", "统计", "sql", "excel", "python", "数学", "分析", "报表", "指标"],
    entry_roles: ["数据分析师", "商业分析", "数据运营"],
    skills: ["SQL", "Excel", "Python / pandas", "统计基础", "可视化"],
    path: [["0-1 年", "独立完成取数、清洗、报表"],
      ["1-3 年", "能定义指标并推动业务决策"],
      ["3-5 年", "负责分析体系或带小团队"]],
    risks: ["容易停留在取数，需要主动理解业务", "对沟通和业务表达要求高于想象"],
    verify: ["在招聘平台搜 10 个「数据分析师」JD，记录高频要求",
      "用公开数据做一份 1 页分析报告", "找 1 位从业者聊 30 分钟"],
  },
  {
    name: "前端开发", one_liner: "把产品需求变成可用的网页和交互。",
    keywords: ["前端", "vue", "react", "javascript", "typescript", "页面", "ui", "css"],
    entry_roles: ["前端开发工程师", "Web 开发", "小程序开发"],
    skills: ["HTML / CSS / JavaScript", "Vue 或 React", "TypeScript", "构建工具", "Git"],
    path: [["0-1 年", "独立完成页面与组件"],
      ["1-3 年", "负责模块设计、性能与工程化"],
      ["3-5 年", "负责前端架构或团队"]],
    risks: ["技术更新快，需要持续学习", "初级岗位竞争激烈，作品集很重要"],
    verify: ["做 1 个可部署的小作品", "对照 10 个前端 JD 查缺口", "复刻一个常用组件"],
  },
  {
    name: "后端 / 服务端开发", one_liner: "设计接口、数据和系统，让业务稳定运行。",
    keywords: ["后端", "java", "python", "go", "数据库", "接口", "服务", "linux", "并发"],
    entry_roles: ["后端开发工程师", "服务端开发", "Java / Python 开发"],
    skills: ["一门后端语言", "数据库", "接口设计", "Linux", "调试与排错"],
    path: [["0-1 年", "完成业务接口与排错"],
      ["1-3 年", "负责模块设计与性能"],
      ["3-5 年", "负责系统架构与稳定性"]],
    risks: ["需要理解业务而非只写代码", "线上问题排查压力较大"],
    verify: ["做一个带数据库的完整小项目", "读 5 个后端 JD", "练习一次线上问题排查"],
  },
  {
    name: "产品 / 运营", one_liner: "理解用户，把需求变成方案并推动落地。",
    keywords: ["产品", "需求", "用户", "沟通", "项目", "运营", "活动", "内容", "社群"],
    entry_roles: ["产品经理", "产品运营", "用户运营", "内容运营"],
    skills: ["需求分析", "用户调研", "数据分析", "沟通协作", "文档表达"],
    path: [["0-1 年", "独立负责一个小功能或活动"],
      ["1-3 年", "负责一条业务线"],
      ["3-5 年", "负责产品方向或团队"]],
    risks: ["入门门槛看似低，实际很看项目证据", "需要频繁沟通和推动他人"],
    verify: ["拆解 1 个常用产品的功能", "做一次小范围用户访谈", "写一份活动方案"],
  },
  {
    name: "测试 / 运维 / 技术支持", one_liner: "保障系统质量和稳定，问题定位能力强。",
    keywords: ["测试", "运维", "linux", "docker", "部署", "监控", "质量", "排错"],
    entry_roles: ["测试工程师", "运维工程师", "技术支持"],
    skills: ["测试方法", "Linux", "脚本", "监控与排错", "沟通"],
    path: [["0-1 年", "独立完成测试或值班"],
      ["1-3 年", "负责质量体系或自动化"],
      ["3-5 年", "负责稳定性与团队"]],
    risks: ["部分岗位成长天花板需要主动突破", "值班和线上问题可能带来压力"],
    verify: ["学一个测试/监控工具并实践", "找 5 个 JD 对照", "做一次故障演练"],
  },
  {
    name: "教育 / 教研", one_liner: "把知识讲清楚，帮助别人学会。",
    keywords: ["教育", "老师", "教学", "课程", "辅导", "讲题", "教研"],
    entry_roles: ["学科教师", "教研员", "课程设计", "教育产品"],
    skills: ["学科知识", "表达与讲课", "课程设计", "学生沟通"],
    path: [["0-1 年", "独立带课或教研支持"],
      ["1-3 年", "负责课程体系或班级"],
      ["3-5 年", "负责教研方向或团队"]],
    risks: ["收入与机构/地区差异大，需要核实", "需要长期面对学生和家长"],
    verify: ["试讲 1 次并收集反馈", "看 5 个教师/教研 JD", "设计 1 节 30 分钟课程"],
  },
  {
    name: "稳定型岗位（考编 / 国企 / 公共部门）", one_liner: "以稳定和长期确定性为优先。",
    keywords: ["稳定", "体制", "公务员", "编制", "国企", "家乡", "家庭"],
    entry_roles: ["公务员", "事业单位", "国企职能岗"],
    skills: ["行测 / 申论或专业考试", "公文写作", "流程执行", "沟通"],
    path: [["0-1 年", "完成考试准备与报名"],
      ["1-3 年", "适应岗位并积累资历"],
      ["3-5 年", "争取核心岗位或职级"]],
    risks: ["考试周期和竞争强度需要提前了解", "岗位与城市选择受招录限制"],
    verify: ["查最近一次招录公告与报录比", "做一套真题", "问 1 位在职人员真实体验"],
  },
];

function careerText(profile: unknown, qa: unknown, resume: string): string {
  const parts: string[] = [];
  if (isDict(profile)) parts.push(JSON.stringify(profile));
  else if (profile) parts.push(String(profile));
  parts.push(qaText(qa));
  parts.push(String(resume ?? ""));
  return parts.join("\n");
}

function localCareerPlan(text: string, selected = ""): Dict {
  const low = text.toLowerCase();
  const scored: Array<[CareerTemplate, string[]]> = [];
  for (const t of CAREER_TEMPLATES) {
    const hits = t.keywords.filter((k) => low.includes(k.toLowerCase()));
    if (hits.length) scored.push([t, hits]);
  }
  scored.sort((a, b) => b[1].length - a[1].length);
  const chosen: Array<[CareerTemplate, string[]]> = scored.slice(0, 4);
  // 信息不足时补充通用方向
  const generic: Array<CareerTemplate> = [
    {
      name: "专业相关岗位", one_liner: "先用专业背景换一张入场券。",
      keywords: [], entry_roles: ["专业对口岗位"], skills: ["专业核心课", "基础工具"],
      path: [["0-1 年", "完成从学生到职场人的过渡"],
        ["1-3 年", "找到擅长的细分方向"],
        ["3-5 年", "形成可迁移的核心能力"]],
      risks: ["专业对口不等于适合，需要用实习验证"],
      verify: ["找 5 个专业相关 JD", "问 1 位同专业前辈"],
    },
    {
      name: "技能型岗位", one_liner: "用一项可展示的技能切入职场。",
      keywords: [], entry_roles: ["专员 / 助理 / 初级工程师"], skills: ["一项硬技能", "作品集"],
      path: [["0-1 年", "做出可展示的作品"], ["1-3 年", "独立负责模块"], ["3-5 年", "形成专长"]],
      risks: ["技能需要持续练习，不能只停留在了解"],
      verify: ["做一个 1-2 周的小作品", "收集 5 个岗位要求"],
    },
    {
      name: "稳定型岗位", one_liner: "以稳定和确定性为优先。",
      keywords: [], entry_roles: ["国企 / 事业单位 / 职能岗"], skills: ["考试准备", "流程执行", "沟通"],
      path: [["0-1 年", "准备考试与报名"], ["1-3 年", "适应岗位"], ["3-5 年", "争取核心岗位"]],
      risks: ["招录周期与竞争强度需自行核实"],
      verify: ["查最近一次招录公告", "做一套真题"],
    },
  ];
  for (const g of generic) {
    if (chosen.length >= 3) break;
    if (!chosen.some((c) => c[0].name === g.name)) chosen.push([g, []]);
  }

  const directions: Dict[] = [];
  for (const [t, hits] of chosen.slice(0, 4)) {
    let fit = hits.length ? 72 : 55;
    fit = Math.min(92, fit + Math.min(18, hits.length * 4));
    const why = hits.length
      ? "你提供的信息里出现了：" + hits.slice(0, 5).join("、")
      : "目前信息不足，建议先用一个低成本项目验证兴趣。";
    directions.push({
      name: t.name, one_liner: t.one_liner, fit, why: [why],
      entry_roles: t.entry_roles, skills: t.skills,
      path: t.path.map(([stage, focus]) => ({ stage, focus, milestones: [focus] })),
      risks: t.risks, verify_actions: t.verify,
    });
  }
  const picked = directions.find((d) => d["name"] === selected) ?? directions[0];
  const comparison = directions.map((d) => ({
    name: d["name"],
    fit: d["fit"],
    entry_difficulty: (d["fit"] as number) >= 70 ? "中" : "低",
    growth: ((d["path"] as Dict[]).at(-1)?.["focus"] as string) ?? "",
    gap: (d["skills"] as string[]).slice(0, 3).join("、"),
    verify_cost: "1-2 周",
  }));
  const gaps = (picked["skills"] as string[]).slice(0, 4).map((s) => ({
    have: "目前信息里能看到的证据有限",
    need: s,
    action: "用一个课程 / 个人项目补一个可展示证据",
  }));
  const plan = [
    {
      period: "3 个月", goals: ["补齐一项核心技能", "做一个小作品"],
      outputs: ["可展示的项目或作品集"], checks: ["能讲清项目目标、做法和结果"],
    },
    {
      period: "6 个月", goals: ["投递并复盘 10 次", "补齐岗位高频要求"],
      outputs: ["一份针对方向的简历", "面试复盘记录"], checks: ["拿到至少 3 次面试"],
    },
    {
      period: "12 个月", goals: ["进入目标岗位并站稳", "形成可迁移能力"],
      outputs: ["工作成果或作品集更新"], checks: ["能独立负责一个模块"],
    },
  ];
  return {
    summary: "这是本地规则版规划：先按你提到的关键词给出方向，再补通用行动计划。",
    directions,
    comparison,
    selected: {
      name: picked["name"], gaps, plan,
      search_keywords: [picked["name"], ...(picked["skills"] as string[]).slice(0, 3)],
    },
    questions_for_user: ["你更看重成长还是稳定？", "可接受的城市和行业有哪些？"],
    degraded: true,
  };
}

const CAREER_SYSTEM = (
  "你是职业生涯规划教练，服务对象是迷茫的毕业生。"
  + "请基于用户提供的真实信息给出 3-5 个可验证的职业方向，不要编造薪资、招聘量或市场数据；"
  + "涉及外部信息时在文字里提醒用户去招聘平台核实。"
  + "每个方向都要说明为什么适合、入门岗位、要补的能力、1-3 年路径、风险和本周可做的验证动作。"
  + "再给出方向对比表，以及选定方向的差距分析和 3/6/12 个月行动计划。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"summary":"","directions":[{"name":"","one_liner":"","fit":0-100,"why":[""],'
  + '"entry_roles":[""],"skills":[""],"path":[{"stage":"","focus":"","milestones":[""]}],'
  + '"risks":[""],"verify_actions":[""]}],'
  + '"comparison":[{"name":"","fit":0-100,"entry_difficulty":"低|中|高","growth":"","gap":"","verify_cost":""}],'
  + '"selected":{"name":"","gaps":[{"have":"","need":"","action":""}],'
  + '"plan":[{"period":"3个月|6个月|12个月","goals":[""],"outputs":[""],"checks":[""]}],'
  + '"search_keywords":[""]},"questions_for_user":[""]}'
);

function normalizeCareerPlan(obj: Dict): Dict | null {
  const directions: Dict[] = [];
  for (const it of asList(obj["directions"]).slice(0, 5)) {
    if (!isDict(it)) continue;
    const path: Dict[] = [];
    for (const p of asList(it["path"]).slice(0, 5)) {
      if (isDict(p)) {
        path.push({
          stage: str(p["stage"]).slice(0, 40),
          focus: str(p["focus"]).slice(0, 200),
          milestones: textList(p["milestones"], 5, 200),
        });
      }
    }
    directions.push({
      name: str(it["name"]).slice(0, 80),
      one_liner: str(it["one_liner"]).slice(0, 200),
      fit: score100(it["fit"], 60),
      why: textList(it["why"], 5, 300),
      entry_roles: textList(it["entry_roles"], 6, 80),
      skills: textList(it["skills"], 8, 80),
      path,
      risks: textList(it["risks"], 5, 240),
      verify_actions: textList(it["verify_actions"], 6, 240),
    });
  }
  if (!directions.length) return null;
  const comparison: Dict[] = [];
  for (const it of asList(obj["comparison"]).slice(0, 5)) {
    if (isDict(it)) {
      comparison.push({
        name: str(it["name"]).slice(0, 80),
        fit: score100(it["fit"], 60),
        entry_difficulty: str(it["entry_difficulty"]).slice(0, 20) || "中",
        growth: str(it["growth"]).slice(0, 200),
        gap: str(it["gap"]).slice(0, 200),
        verify_cost: str(it["verify_cost"]).slice(0, 60),
      });
    }
  }
  const selRaw = obj["selected"];
  const sel = isDict(selRaw) ? selRaw : {};
  const gaps: Dict[] = [];
  for (const it of asList(sel["gaps"]).slice(0, 10)) {
    if (isDict(it)) {
      gaps.push({
        have: str(it["have"]).slice(0, 300),
        need: str(it["need"]).slice(0, 300),
        action: str(it["action"]).slice(0, 400),
      });
    }
  }
  const plan: Dict[] = [];
  for (const it of asList(sel["plan"]).slice(0, 6)) {
    if (isDict(it)) {
      plan.push({
        period: str(it["period"]).slice(0, 30),
        goals: textList(it["goals"], 6, 200),
        outputs: textList(it["outputs"], 6, 200),
        checks: textList(it["checks"], 6, 200),
      });
    }
  }
  return {
    summary: str(obj["summary"]).slice(0, 800),
    directions,
    comparison,
    selected: {
      name: str(sel["name"]).slice(0, 80) || directions[0]["name"],
      gaps,
      plan,
      search_keywords: textList(sel["search_keywords"], 10, 80),
    },
    questions_for_user: textList(obj["questions_for_user"], 8, 240),
    degraded: false,
  };
}

export async function careerPlan(payload: Dict): Promise<Dict> {
  const profile = isDict(payload["profile"]) ? payload["profile"] : {};
  const qa = normalizeQa(payload["qa"]);
  const resume = clip(str(payload["resume"]), 12000);
  const selected = clip(str(payload["selected"]), 80);
  const text = careerText(profile, qa, resume);
  if (text.trim().length < 20) {
    throw new InterviewError("先完成几道盘点问题，或粘贴简历，再生成规划");
  }
  const user = `用户自述 / 盘点问答：\n${qaText(qa, 20, 900) || "（无）"}\n\n简历：\n${resume || "（无）"}\n\n用户选定的方向：${selected || "（未选，请给出推荐）"}`;
  const obj = await llmJson(CAREER_SYSTEM, user, 4200, "interview_career");
  const out = isDict(obj) ? normalizeCareerPlan(obj) : null;
  if (out) return out;
  return localCareerPlan(text, selected);
}

// ---------------- 面试题库 ----------------

type QaPair = [string, string];

const BANK_ZH: Record<string, QaPair[]> = {
  hr: [
    ["请用 1 分钟做一个自我介绍，重点讲和这个岗位相关的经历。", "按「我是谁 → 我做过什么 → 为什么适合」三段，别复述简历全文。"],
    ["你为什么选择这个岗位 / 这个行业？", "把个人动机与岗位要求连起来，避免只说「喜欢」。"],
    ["讲一次你和同事意见不一致的经历，最后怎么解决的？", "用 STAR，重点讲你如何对齐目标，而不是证明谁对。"],
    ["你觉得自己最大的缺点是什么？", "选一个真实但不致命的点，并说明你正在怎么改。"],
    ["未来三年你的职业规划是什么？", "给出可验证的阶段目标，与岗位成长路径对齐。"],
    ["讲一次你在压力下完成任务的经历。", "说清压力来源、你的取舍、结果与复盘。"],
    ["你为什么离开上一份实习 / 为什么现在找工作？", "保持客观，不抱怨前团队，聚焦下一步发展。"],
    ["你还有什么问题想问我？", "问团队、业务、成长路径，不问薪资福利等终面再谈的事。"],
    ["介绍一下你最近一段实习 / 项目里最日常的工作内容。", "说清频率、协作对象和产出，别只讲感受。"],
    ["你为什么选择这个专业？现在还会选它吗？", "讲真实原因和变化，不要背招生简章。"],
    ["讲一次你说服别人的经历。", "说清对方顾虑、你的论据、最后结果。"],
    ["你在团队里通常扮演什么角色？", "给具体场景，比如推进、补位、记录。"],
    ["讲一次你没完成承诺的经历，后来怎么处理？", "承认问题 → 补救 → 之后怎么避免。"],
    ["你如何安排一周的学习 / 工作时间？", "给出真实方法：清单、优先级、固定时段。"],
    ["你最近关注这个行业的什么变化？", "只讲你真的看过的东西，并说明对你的判断。"],
    ["如果同时拿到两个 offer，你会怎么选？", "给出你的排序标准，别只说「看情况」。"],
    ["你怎么看待加班？", "先问清节奏，再给真实边界和底线。"],
    ["讲一次你主动做了分外之事的经历。", "说清动机、额外投入和结果。"],
    ["你和老师 / 上级意见不一致时怎么办？", "先对齐目标，再摆证据，最后执行决定。"],
    ["你希望第一份工作带给你什么？", "具体到能力、项目和反馈机制。"],
  ],
  technical: [
    ["请介绍一个你做过的最有挑战的项目，重点讲你的技术决策。", "讲清背景、约束、方案对比、你为何选它、结果。"],
    ["如果让你从零搭建这个岗位相关的一个系统，你会怎么拆？", "先讲需求与边界，再讲模块、数据、异常与验证。"],
    ["讲一次你排查线上 / 复杂问题的过程。", "按「现象 → 假设 → 验证 → 根因 → 修复 → 预防」讲。"],
    ["你如何保证自己交付的质量？", "说具体手段：测试、评审、监控、灰度、回滚。"],
    ["最近学过什么新技术？为什么学、怎么验证学会了？", "给出来源、练习方式与产出，不要只报名词。"],
    ["讲一次你做过的技术权衡（性能 vs 成本 / 速度 vs 质量）。", "把约束和代价说清楚，结论要能落地。"],
    ["如果需求频繁变更，你会怎么处理？", "讲沟通、优先级、可逆设计与记录。"],
    ["你如何和产品 / 设计 / 测试协作？", "用具体冲突场景说明你的协作方式。"],
    ["讲一个你最熟悉的工具或库，以及你用它做过什么。", "来源 → 练习 → 产出，别只报名词。"],
    ["你的项目里最薄弱的一环是什么？如果重做会怎么改？", "承认取舍，给出具体改法。"],
    ["如何定位一个「偶发」的线上问题？", "日志、指标、复现条件、灰度对比。"],
    ["你写过测试吗？怎么判断测够了？", "覆盖关键路径、边界和失败场景。"],
    ["介绍一次你做过的性能优化。", "先量基线，再定位瓶颈，最后验证收益。"],
    ["你怎么做技术选型？", "约束、备选、成本、退出成本。"],
    ["讲一次你读源码 / 文档解决问题的经历。", "问题 → 查证路径 → 结论。"],
    ["团队代码规范不统一，你会怎么办？", "先对齐规则，再用工具约束。"],
    ["如何保证交付时间？延期了怎么办？", "拆任务、暴露风险、提前沟通。"],
    ["说一个你熟悉的数据结构，以及你用它解决过的问题。", "讲清复杂度和适用场景。"],
    ["你如何学习一个陌生领域的知识？", "给出你的路径和验证方式。"],
    ["如果让你给一个新人讲你的项目，你会怎么讲？", "背景 → 架构 → 关键决策 → 坑。"],
  ],
  stress: [
    ["你的经历看起来并不突出，我为什么要录用你？", "不硬顶，先承认差距，再用一两个具体证据证明匹配。"],
    ["如果这次面试你没通过，你觉得原因会是什么？", "展示自我认知，不要过度自我否定。"],
    ["你刚才的回答很空，能给出具体例子吗？", "立刻切到 STAR，给时间、动作、结果。"],
    ["这个岗位经常加班，你能接受吗？", "先问清节奏与周期，再给出真实边界。"],
    ["你觉得自己比同届毕业生强在哪里？", "给可验证的差异点，不贬低他人。"],
    ["如果我告诉你，我们更想要有 3 年经验的人呢？", "强调可迁移能力与上手速度，给出证据。"],
    ["你的简历里这段经历看起来和你投的岗位没关系，怎么解释？", "找可迁移能力，给证据。"],
    ["你刚才说的数字是自己算的还是听来的？", "诚实说明口径，不要硬撑。"],
    ["如果我今天只能记住你一句话，你希望是哪句？", "给一个与岗位强相关的差异点。"],
    ["你觉得自己这次面试表现怎么样？", "客观评价，指出一处可改进。"],
    ["你为什么到现在还没有相关实习？", "说明客观原因，再讲你做了哪些替代准备。"],
    ["你的同学都比你强，你怎么看？", "不贬低他人，聚焦自己的进展。"],
    ["这个岗位可能需要做很多琐事，你能接受吗？", "问清比例，表达真实态度。"],
    ["你说的「团队合作」听起来很空，能举个例子吗？", "立刻切 STAR，给时间、动作、结果。"],
    ["如果入职后发现工作内容和你预期不符，你会怎么办？", "先沟通，再评估去留。"],
    ["你最大的不足是什么？我们为什么还要你？", "承认 + 正在改 + 其他优势。"],
    ["你刚才的回答前后矛盾，你怎么解释？", "先澄清定义，再补充信息。"],
    ["你觉得自己值这个薪资吗？", "用能力和市场信息支撑，不硬顶。"],
    ["给你一周时间，你能学会这个工具吗？", "给出计划与验收标准。"],
    ["如果这次没通过，你下一步打算做什么？", "展示复盘与持续行动。"],
  ],
  mixed: [
    ["请做一个 1 分钟自我介绍。", "三段式：背景 → 相关经历 → 匹配点。"],
    ["讲一个你最有成就感的项目，以及你在其中的具体贡献。", "用 STAR，数字优先。"],
    ["你为什么适合这个岗位？", "把岗位要求逐条对应到你的证据。"],
    ["讲一次失败经历，你从中学到了什么？", "重点在复盘与之后的改变。"],
    ["你如何处理多任务冲突？", "讲优先级判断与沟通机制。"],
    ["你希望加入什么样的团队？", "说协作方式与成长诉求，避免空泛。"],
    ["你最近一次主动学习是什么？", "给出学习动机、方法与产出。"],
    ["你还有什么问题？", "问业务与成长，不问敏感福利。"],
    ["用一个具体例子说明你的学习能力。", "新领域 → 方法 → 结果。"],
    ["讲一次你拒绝别人的经历。", "说清边界和替代方案。"],
    ["你怎么判断一件事值不值得做？", "给判断标准，不只讲感觉。"],
    ["讲一次你犯了错但及时止损的经历。", "发现 → 上报 → 补救。"],
    ["你更擅长独立工作还是协作？", "给场景，别二选一。"],
    ["讲一个你坚持很久的习惯。", "时长、频率、带来的变化。"],
    ["你如何面对重复性的工作？", "讲提效或质量提升的做法。"],
    ["讲一次你帮助他人的经历。", "对方的问题、你的动作、结果。"],
    ["你怎么处理负面情绪？", "给真实方法，别喊口号。"],
    ["你对这份工作最担心的是什么？", "说真实顾虑，并说明怎么应对。"],
    ["如果让你改进我们产品的某个功能，你会改什么？", "先讲用户问题，再讲方案。"],
    ["用三句话介绍你自己。", "身份 → 证据 → 求职意向。"],
  ],
};

const BANK_EN: Record<string, QaPair[]> = {
  hr: [
    ["Tell me about yourself in one minute.", "Background → relevant experience → why this role."],
    ["Why do you want this role and this industry?", "Connect motivation with the job requirements."],
    ["Tell me about a time you disagreed with a teammate.", "Use STAR; focus on alignment, not winning."],
    ["What is your greatest weakness?", "Pick a real but manageable one and show how you improve."],
    ["Where do you see yourself in three years?", "Give concrete, verifiable milestones."],
    ["Describe a time you worked under pressure.", "Explain the pressure, your trade-offs, the result."],
    ["Why are you leaving your current internship?", "Stay objective and focus on growth."],
    ["Do you have any questions for me?", "Ask about the team, product, and growth path."],
    ["Walk me through a typical day in your most recent internship or project.", "Cover frequency, collaborators, and output."],
    ["Why did you choose your major? Would you choose it again?", "Give your real reason, not a brochure answer."],
    ["Tell me about a time you persuaded someone.", "Explain their concern, your argument, and the result."],
    ["What role do you usually play in a team?", "Use a concrete example: driver, filler, recorder."],
    ["Tell me about a commitment you failed to keep. What did you do next?", "Own it → fix it → prevent it."],
    ["How do you plan your week?", "Share a real method: list, priority, fixed slots."],
    ["What recent change in this industry caught your attention?", "Only cite what you actually read, and say what it means to you."],
    ["How would you choose between two offers?", "State your ranking criteria instead of saying it depends."],
    ["How do you feel about overtime?", "Ask about the actual cadence, then state real boundaries."],
    ["Tell me about a time you did more than you were asked.", "Motivation, extra effort, and result."],
    ["What do you do when you disagree with a teacher or manager?", "Align on the goal, present evidence, then commit to the decision."],
    ["What do you want from your first job?", "Be specific: skills, projects, and feedback."],
  ],
  technical: [
    ["Walk me through the most challenging project you have built.", "Context, constraints, options, decision, result."],
    ["How would you design a system related to this role from scratch?", "Clarify requirements, then modules, data, failure modes."],
    ["Tell me about a difficult bug you debugged.", "Symptom → hypothesis → verification → root cause → fix."],
    ["How do you ensure the quality of your work?", "Tests, reviews, monitoring, rollout, rollback."],
    ["What have you learned recently, and how did you verify it?", "Show sources, practice, and output."],
    ["Describe a technical trade-off you made.", "State constraints and costs clearly."],
    ["How do you handle frequently changing requirements?", "Communication, prioritization, reversible design."],
    ["How do you collaborate with product and QA?", "Use a concrete conflict example."],
    ["Which tool or library do you know best, and what have you shipped with it?", "Source → practice → output."],
    ["What is the weakest part of your project, and how would you rebuild it?", "Admit the trade-off and give a concrete fix."],
    ["How do you debug an intermittent production issue?", "Logs, metrics, reproduction conditions, canary comparison."],
    ["How do you decide you have enough tests?", "Critical paths, boundaries, and failure cases."],
    ["Walk me through a performance optimization you made.", "Baseline first, then bottleneck, then verified gain."],
    ["How do you make a technology choice?", "Constraints, alternatives, cost, exit cost."],
    ["Tell me about a time you solved a problem by reading source code or docs.", "Problem → evidence path → conclusion."],
    ["What would you do if the team's coding standards are inconsistent?", "Agree on rules first, then enforce with tooling."],
    ["How do you protect a delivery deadline, and what if you slip?", "Break down tasks, surface risk early, communicate."],
    ["Describe a data structure you know well and a problem you solved with it.", "Complexity and fit for the scenario."],
    ["How do you learn an unfamiliar domain?", "Your path and how you verify understanding."],
    ["How would you explain your project to a new teammate?", "Background → architecture → key decisions → pitfalls."],
  ],
  stress: [
    ["Your experience does not look impressive. Why should we hire you?", "Acknowledge the gap, then give concrete evidence."],
    ["If you fail this interview, what would be the reason?", "Show self-awareness without over-apologizing."],
    ["Your last answer was vague. Can you give a specific example?", "Immediately switch to STAR with facts."],
    ["This role requires frequent overtime. Is that acceptable?", "Ask about the actual cadence, then state real boundaries."],
    ["What makes you better than other graduates?", "Give verifiable differentiators without putting others down."],
    ["We prefer candidates with three years of experience. What do you say?", "Emphasize transferable skills and ramp-up evidence."],
    ["This experience on your resume seems unrelated to the role. Explain.", "Find transferable skills and give evidence."],
    ["Are those numbers your own calculation or something you heard?", "Be honest about how you measured them."],
    ["If I remember only one sentence from this interview, what should it be?", "Give a differentiator relevant to the role."],
    ["How do you think you did today?", "Be objective and name one thing to improve."],
    ["Why do you still have no relevant internship?", "Explain the situation and what you did instead."],
    ["Your classmates seem stronger. What do you think?", "Do not put others down; focus on your progress."],
    ["This role involves a lot of repetitive work. Is that acceptable?", "Ask about the proportion and answer honestly."],
    ["Your example about teamwork sounds vague. Can you be specific?", "Switch to STAR immediately."],
    ["What if the job turns out different from what you expected?", "Talk first, then decide whether to stay."],
    ["What is your biggest weakness, and why should we hire you anyway?", "Admit it, show progress, add other strengths."],
    ["Your answers seem contradictory. How do you explain that?", "Clarify definitions, then add information."],
    ["Do you think you deserve this salary?", "Support it with skills and market information."],
    ["Could you learn this tool in one week?", "Give a plan and an acceptance standard."],
    ["If you fail this interview, what will you do next?", "Show review and consistent action."],
  ],
  mixed: [
    ["Tell me about yourself in one minute.", "Background → relevant experience → fit."],
    ["Describe your most proud project and your contribution.", "STAR, numbers first."],
    ["Why are you a good fit for this role?", "Map each requirement to evidence."],
    ["Tell me about a failure and what you learned.", "Focus on the review and what changed afterwards."],
    ["How do you handle competing priorities?", "Explain prioritization and communication."],
    ["What kind of team do you want to join?", "Talk about collaboration and growth."],
    ["What did you learn proactively recently?", "Motivation, method, output."],
    ["Any questions for me?", "Ask about business and growth, not perks."],
    ["Give a concrete example of your learning ability.", "New field → method → result."],
    ["Tell me about a time you said no.", "Explain the boundary and the alternative you offered."],
    ["How do you decide whether something is worth doing?", "Give criteria, not just a feeling."],
    ["Tell me about a mistake you caught early.", "Spot it → report it → fix it."],
    ["Are you better working alone or in a team?", "Use scenarios instead of picking one."],
    ["Tell me about a habit you have kept for a long time.", "Duration, frequency, and the change it brought."],
    ["How do you handle repetitive work?", "Talk about efficiency or quality improvements."],
    ["Tell me about a time you helped someone.", "Their problem, your action, the result."],
    ["How do you deal with negative emotions?", "Share a real method, not a slogan."],
    ["What worries you most about this job?", "Name the concern and how you would handle it."],
    ["If you could improve one feature of our product, what would it be?", "Start from the user problem, then the solution."],
    ["Introduce yourself in three sentences.", "Identity → evidence → intent."],
  ],
};

export function presetQuestions(
  kind = "mixed", lang = "zh", n = 8, shuffle = false,
): Dict[] {
  const bank = langOf(lang) === "en" ? BANK_EN : BANK_ZH;
  const items = [...(bank[interviewType(kind)] ?? bank["mixed"])];
  if (shuffle) {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }
  const out: Dict[] = [];
  const count = Math.max(1, Math.min(toInt(n, 8) || 8, 30));
  items.slice(0, count).forEach(([q, tip], i) => {
    const type = interviewType(kind);
    out.push({
      id: `${type}-${langOf(lang)}-${i + 1}`,
      category: INTERVIEW_TYPES[type],
      question: q,
      tip,
    });
  });
  return out;
}

// ---------------- 表达力统计 ----------------

const FILLERS_ZH = ["嗯", "呃", "额", "那个", "然后", "就是说", "其实", "这个", "反正"];
const FILLERS_EN = ["um", "uh", "like", "you know", "basically", "actually", "so yeah"];

function countOf(text: string, word: string): number {
  if (!word) return 0;
  return text.split(word).length - 1;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 根据作答文本与时长统计语速、口头禅。 */
export function expressionStats(itemsInput: unknown, langInput = "zh"): Dict {
  const lang = langOf(langInput);
  const rows: Dict[] = [];
  let totalUnits = 0;
  let totalSec = 0;
  let estimated = false;
  let fillerTotal = 0;
  for (const it of asList(itemsInput)) {
    if (!isDict(it)) continue;
    const text = str(it["text"]);
    if (!text) continue;
    let units: number;
    let fillers: Record<string, number>;
    if (lang === "en") {
      units = (text.match(/[A-Za-z0-9']+/g) ?? []).length;
      fillers = {};
      for (const w of FILLERS_EN) {
        const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi");
        fillers[w] = (text.match(re) ?? []).length;
      }
    } else {
      units = text.replace(/[^\p{L}\p{N}_]/gu, "").length;
      fillers = {};
      for (const w of FILLERS_ZH) fillers[w] = countOf(text, w);
    }
    const rawMs = Number(it["duration_ms"] ?? 0);
    let sec = Number.isFinite(rawMs) ? Math.max(0, rawMs / 1000) : 0;
    if (sec <= 0) {
      sec = units / (lang !== "en" ? 4.0 : 2.5);
      estimated = true;
    }
    const fc = Object.values(fillers).reduce((a, b) => a + b, 0);
    fillerTotal += fc;
    totalUnits += units;
    totalSec += sec;
    rows.push({
      units,
      seconds: round1(sec),
      speed: sec > 0 ? Math.round(units / sec * 60) : 0,
      fillers: Object.fromEntries(Object.entries(fillers).filter(([, v]) => v)),
      filler_count: fc,
    });
  }
  const speed = totalSec > 0 ? Math.round(totalUnits / totalSec * 60) : 0;
  const ideal: [number, number] = lang === "en" ? [110, 180] : [180, 300];
  let level: string;
  if (!rows.length) level = "无数据";
  else if (speed < ideal[0]) level = "偏慢";
  else if (speed > ideal[1]) level = "偏快";
  else level = "适中";
  return {
    lang,
    unit: lang === "en" ? "words/min" : "字/分",
    answers: rows,
    chars: totalUnits,
    seconds: round1(totalSec),
    speed,
    ideal: { min: ideal[0], max: ideal[1] },
    speed_level: level,
    fillers: fillerTotal,
    filler_rate: totalUnits ? round1(fillerTotal / totalUnits * 100) : 0,
    estimated,
  };
}

// ---------------- 面试会话 ----------------

interface SessionConfig {
  role: string;
  company: string;
  type: string;
  lang: string;
  difficulty: number;
  count: number;
  resume_summary: string;
  jd: string;
}

interface PlanItem {
  question: string;
  focus: string;
  tip: string;
}

interface TranscriptItem {
  role: "interviewer" | "candidate";
  text: string;
  at: number;
  score?: number | null;
  feedback?: string;
  skipped?: boolean;
}

interface Session {
  id: string;
  config: SessionConfig;
  plan: PlanItem[];
  index: number;
  pending: string[];
  followups: number;
  current: string;
  transcript: TranscriptItem[];
  durations: Array<{ text: string; duration_ms: number }>;
  report: Dict | null;
  expression?: Dict;
  started_at: number;
  updated_at: number;
}

const SESSIONS = new Map<string, Session>();

/** 测试用：清空所有面试会话 */
export function resetSessions(): void {
  SESSIONS.clear();
}

function nowSec(): number {
  return Date.now() / 1000;
}

function sweep(): void {
  const now = nowSec();
  for (const [k, v] of SESSIONS) {
    if (now - (v.updated_at || 0) > SESSION_TTL) SESSIONS.delete(k);
  }
  if (SESSIONS.size > MAX_SESSIONS) {
    const sorted = [...SESSIONS.entries()].sort(
      (a, b) => (a[1].updated_at || 0) - (b[1].updated_at || 0),
    );
    for (const [k] of sorted.slice(0, SESSIONS.size - MAX_SESSIONS)) SESSIONS.delete(k);
  }
}

function sanitizeConfig(config: unknown): SessionConfig {
  const c = isDict(config) ? config : {};
  return {
    role: clip(str(c["role"]) || "目标岗位", 120),
    company: clip(str(c["company"]), 120),
    type: interviewType(str(c["type"])),
    lang: langOf(c["lang"]),
    difficulty: Math.max(1, Math.min(5, toInt(c["difficulty"], 3) || 3)),
    count: Math.max(3, Math.min(MAX_QUESTIONS, toInt(c["count"], 5) || 5)),
    resume_summary: clip(str(c["resume_summary"]), MAX_SUMMARY),
    jd: clip(str(c["jd"]), MAX_JD),
  };
}

const PLAN_SYSTEM = (
  "你是一名资深面试官。请根据目标岗位、面试类型、难度和候选人简历摘要，"
  + "设计一组主问题。问题要具体、可追问，覆盖不同维度；不要给答案。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"questions":[{"question":"","focus":"考察点","tip":"给候选人的一句话提示"}]}'
);

async function generatePlan(cfg: SessionConfig, n: number): Promise<[PlanItem[], boolean]> {
  const langNote = cfg.lang === "en" ? "请用英文提问。" : "请用中文提问。";
  const user = `岗位：${cfg.role}\n公司：${cfg.company || "未填写"}\n面试类型：${INTERVIEW_TYPES[cfg.type]}\n难度：${cfg.difficulty}/5\n`
    + `简历摘要：\n${cfg.resume_summary || "（无）"}\n\n岗位 JD：\n${cfg.jd || "（无）"}\n\n请设计 ${n} 道主问题。${langNote}`;
  const obj = await llmJson(PLAN_SYSTEM, user, 1600, "interview_plan");
  const out: PlanItem[] = [];
  if (isDict(obj)) {
    for (const it of asList(obj["questions"])) {
      if (isDict(it)) {
        const q = str(it["question"]);
        if (q) {
          out.push({
            question: q.slice(0, 400),
            focus: str(it["focus"]).slice(0, 80),
            tip: str(it["tip"]).slice(0, 300),
          });
        }
      } else if (str(it)) {
        out.push({ question: str(it).slice(0, 400), focus: "", tip: "" });
      }
    }
  }
  const aiUsed = out.length > 0;
  if (out.length < n) {
    const bank = presetQuestions(cfg.type, cfg.lang, n);
    const have = new Set(out.map((x) => x.question));
    for (const b of bank) {
      if (out.length >= n) break;
      const q = String(b["question"]);
      if (!have.has(q)) out.push({ question: q, focus: "", tip: String(b["tip"] ?? "") });
    }
  }
  return [out.slice(0, n), aiUsed];
}

export async function startSession(config: unknown): Promise<Dict> {
  const cfg = sanitizeConfig(config);
  const [plan, aiUsed] = await generatePlan(cfg, cfg.count);
  const sid = randomBytes(6).toString("hex");
  const now = nowSec();
  const first = plan[0]?.question ?? "请先做一个自我介绍。";
  const session: Session = {
    id: sid,
    config: cfg,
    plan,
    index: 0,
    pending: [],
    followups: 0,
    current: first,
    transcript: [{ role: "interviewer", text: first, at: now }],
    durations: [],
    report: null,
    started_at: now,
    updated_at: now,
  };
  sweep();
  SESSIONS.set(sid, session);
  return {
    session_id: sid,
    question: first,
    tip: plan[0]?.tip ?? "",
    index: 0,
    total: plan.length,
    config: cfg,
    degraded: !aiUsed,
  };
}

function getSession(sid: unknown): Session {
  const s = SESSIONS.get(str(sid));
  if (!s) throw new InterviewError("面试会话不存在或已过期，请重新开始");
  return s;
}

const TURN_SYSTEM = (
  "你是正在面试候选人的面试官。请根据岗位与问答记录，对候选人刚才的回答给出："
  + "1) 一句现场反馈（指出优点或问题，但不要给出标准答案）；"
  + "2) 0-100 的本题得分；3) 如果需要澄清，给一个追问（否则留空）。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"score":0-100,"feedback":"","followup":""}'
);

function localTurnEval(answer: string, lang: string): Dict {
  const n = answer.length;
  const star = ["情境", "任务", "行动", "结果", "situation", "task", "action", "result"];
  const low = answer.toLowerCase();
  const hits = star.filter((w) => low.includes(w.toLowerCase())).length;
  let score = 45;
  if (n >= 60) score += 15;
  if (n >= 150) score += 10;
  if (hits >= 2) score += 15;
  if (/\d/.test(answer)) score += 10;
  score = Math.min(95, score);
  let feedback: string;
  if (lang === "en") {
    feedback = `Answer recorded (${n} characters). `
      + (n >= 60 ? "Good: it includes concrete details. " : "Try to add a specific example. ")
      + (hits < 2 ? "Add structure like Situation-Task-Action-Result."
        : "The structure is clear.");
  } else {
    feedback = `回答已记录（${n} 字）。`
      + (n >= 60 ? "有具体细节。" : "建议补一个具体例子。")
      + (hits < 2 ? "可以按 STAR 把结构讲清楚。" : "结构比较清楚。");
  }
  return { score, feedback, followup: "" };
}

function advance(s: Session): [string, boolean, string] {
  const now = nowSec();
  let nxt: string;
  if (s.pending.length) {
    nxt = s.pending.shift() ?? "";
  } else {
    s.index += 1;
    nxt = s.index < s.plan.length ? s.plan[s.index].question : "";
  }
  const done = !nxt;
  if (nxt) s.transcript.push({ role: "interviewer", text: nxt, at: now });
  s.current = nxt;
  s.updated_at = now;
  let tip = "";
  if (nxt && s.index < s.plan.length) tip = s.plan[s.index].tip || "";
  return [nxt, done, tip];
}

export async function interviewTurn(
  sid: unknown, answer: unknown, durationMs: unknown = 0, skip = false,
): Promise<Dict> {
  const s = getSession(sid);
  const text = clip(answer, MAX_ANSWER).trim();
  if (skip) {
    // 跳过：不评分、不计语速、不追问，直接进下一题
    s.transcript.push({
      role: "candidate", text: "（跳过）", score: null, skipped: true, at: nowSec(),
    });
    const [nxt, done, tip] = advance(s);
    return {
      score: null,
      feedback: "这题先跳过，之后可以在专项训练里补。",
      question: nxt, tip, index: s.index, total: s.plan.length, done,
      skipped: true, degraded: false,
    };
  }
  if (!text) throw new InterviewError("请先作答再提交");
  const cfg = s.config;
  const history: string[] = [];
  for (const item of s.transcript.slice(-8)) {
    const who = item.role === "interviewer" ? "面试官" : "候选人";
    history.push(`${who}：${clip(item.text, 1200)}`);
  }
  const user = `岗位：${cfg.role}\n面试类型：${INTERVIEW_TYPES[cfg.type]}\n当前问题：${s.current}\n\n最近问答：\n${history.join("\n")}\n\n候选人刚才的回答：\n${text}`;
  const obj = await llmJson(
    TURN_SYSTEM + (cfg.lang === "en" ? " Reply in English." : ""),
    user, 600, "interview_turn",
  );
  const usedAi = isDict(obj);
  let out: { score: number; feedback: string; followup: string } | null = null;
  if (usedAi) {
    const o = obj as Dict;
    out = {
      score: score100(o["score"], 60),
      feedback: str(o["feedback"]).slice(0, 500),
      followup: str(o["followup"]).slice(0, 300),
    };
  }
  if (!out) {
    const local = localTurnEval(text, cfg.lang);
    out = {
      score: local["score"] as number,
      feedback: local["feedback"] as string,
      followup: local["followup"] as string,
    };
  }
  const ms = Math.max(0, toInt(durationMs, 0));

  const now = nowSec();
  s.transcript.push({
    role: "candidate", text, score: out.score, feedback: out.feedback, at: now,
  });
  s.durations.push({ text, duration_ms: ms });
  if (out.followup && (s.followups || 0) < 3) {
    s.pending.push(out.followup);
    s.followups = (s.followups || 0) + 1;
  }

  const [nxt, done, tip] = advance(s);
  return {
    score: out.score,
    feedback: out.feedback,
    question: nxt, tip, index: s.index, total: s.plan.length, done,
    degraded: !usedAi, skipped: false,
  };
}

const REPORT_SYSTEM = (
  "你是面试教练。请根据完整面试记录与表达力统计，生成复盘报告。"
  + "评分维度固定为：表达清晰、逻辑结构、专业能力、岗位匹配、应变抗压（各 0-100）。"
  + "证据必须来自候选人原话；参考回答可以示范更好的结构，但不得编造候选人的经历。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"overall":0-100,"summary":"","dimensions":[{"name":"表达清晰","score":0-100,"comment":""},'
  + '{"name":"逻辑结构","score":0-100,"comment":""},{"name":"专业能力","score":0-100,"comment":""},'
  + '{"name":"岗位匹配","score":0-100,"comment":""},{"name":"应变抗压","score":0-100,"comment":""}],'
  + '"strengths":[""],"improvements":[{"issue":"","evidence":"","action":""}],'
  + '"per_question":[{"question":"","score":0-100,"comment":"","better_answer":""}],'
  + '"next_steps":[""]}'
);

function prevQuestion(s: Session, answerItem: TranscriptItem): string {
  const idx = s.transcript.indexOf(answerItem);
  if (idx < 0) return "";
  for (let j = idx - 1; j >= 0; j -= 1) {
    if (s.transcript[j].role === "interviewer") return s.transcript[j].text || "";
  }
  return "";
}

function localReport(s: Session, expr: Dict): Dict {
  // 跳过题不参与评分：没有分数、也没说话
  const answers = s.transcript.filter((t) => t.role === "candidate" && !t.skipped);
  const scores = answers.map((t) => Math.trunc(Number(t.score ?? 0)) || 0);
  const scoreList = scores.length ? scores : [0];
  const avg = Math.round(scoreList.reduce((a, b) => a + b, 0) / scoreList.length);
  const speedLevel = expr["speed_level"];
  let clear = avg;
  if (speedLevel === "偏快") clear -= 8;
  else if (speedLevel === "偏慢") clear -= 5;
  if (Number(expr["filler_rate"] ?? 0) > 4) clear -= 8;
  const logic = Math.min(95, avg + (answers.length && answers.every(
    (t) => (t.text || "").length >= 80) ? 5 : -5));
  const dims = [
    {
      name: "表达清晰", score: Math.max(20, clear),
      comment: `语速${speedLevel}，口头禅 ${expr["fillers"] ?? 0} 次。`,
    },
    { name: "逻辑结构", score: Math.max(20, logic), comment: "按回答完整度与结构词估算。" },
    { name: "专业能力", score: Math.max(20, avg), comment: "按逐题得分估算。" },
    { name: "岗位匹配", score: Math.max(20, avg), comment: "按回答与岗位的相关度估算。" },
    { name: "应变抗压", score: Math.max(20, avg), comment: "按追问与短回答的应对估算。" },
  ];
  const per = answers.map((t) => ({
    question: prevQuestion(s, t),
    score: Math.trunc(Number(t.score ?? 0)) || 0,
    comment: str(t.feedback),
    better_answer: "",
  }));
  return {
    overall: avg,
    summary: "本地规则版复盘（未连接聊天模型）：重点看语速、口头禅与回答完整度。",
    dimensions: dims,
    strengths: answers.length ? [`完成了 ${answers.length} 道题的作答。`] : [],
    improvements: [
      {
        issue: "回答结构", evidence: "部分回答缺少情境与结果。",
        action: "每题先用一句话给结论，再按 STAR 展开。",
      },
      {
        issue: "表达流畅度",
        evidence: `语速${speedLevel}，口头禅 ${expr["fillers"] ?? 0} 次。`,
        action: "回答前停 1 秒想结构，用短句替代「嗯 / 然后」。",
      },
    ],
    per_question: per,
    next_steps: ["挑 2 道低分题，按 STAR 重写并录音复听。"],
    degraded: true,
  };
}

function normalizeReport(obj: Dict): Dict {
  const pool = asList(obj["dimensions"]);
  const dims = INTERVIEW_DIMENSIONS.map((name, i) => {
    let item: Dict = i < pool.length && isDict(pool[i]) ? pool[i] as Dict : {};
    const named = pool.find((d) => isDict(d) && str(d["name"] || d["dimension"]) === name);
    if (isDict(named)) item = named;
    return {
      name,
      score: score100(item["score"], 60),
      comment: str(item["comment"] || item["advice"]).slice(0, 300),
    };
  });
  const improvements: Dict[] = [];
  for (const it of asList(obj["improvements"]).slice(0, 10)) {
    if (isDict(it)) {
      improvements.push({
        issue: str(it["issue"]).slice(0, 120),
        evidence: str(it["evidence"]).slice(0, 300),
        action: str(it["action"]).slice(0, 400),
      });
    } else if (str(it)) {
      improvements.push({ issue: str(it).slice(0, 120), evidence: "", action: "" });
    }
  }
  const per: Dict[] = [];
  for (const it of asList(obj["per_question"]).slice(0, 20)) {
    if (isDict(it)) {
      per.push({
        question: str(it["question"]).slice(0, 300),
        score: score100(it["score"], 60),
        comment: str(it["comment"]).slice(0, 400),
        better_answer: str(it["better_answer"]).slice(0, 1200),
      });
    }
  }
  const avg = Math.round(dims.reduce((a, d) => a + d.score, 0) / dims.length);
  return {
    overall: score100(obj["overall"] || obj["score"], avg),
    summary: str(obj["summary"]).slice(0, 800),
    dimensions: dims,
    strengths: textList(obj["strengths"], 8, 300),
    improvements,
    per_question: per,
    next_steps: textList(obj["next_steps"], 8, 300),
    degraded: false,
  };
}

export async function finishSession(sid: unknown): Promise<Dict> {
  const s = getSession(sid);
  if (s.report) {
    return {
      report: s.report,
      expression: s.expression ?? {},
      transcript: s.transcript,
    };
  }
  const cfg = s.config;
  const expr = expressionStats(s.durations, cfg.lang);
  const lines: string[] = s.transcript.map((t) => {
    const who = t.role === "interviewer" ? "面试官" : "候选人";
    return `${who}：${t.text}`;
  });
  const user = `岗位：${cfg.role}\n公司：${cfg.company || "未填写"}\n面试类型：${INTERVIEW_TYPES[cfg.type]}\n难度：${cfg.difficulty}/5\n\n`
    + `岗位 JD：\n${clip(cfg.jd || "", 3000) || "（无）"}\n\n简历摘要：\n${clip(cfg.resume_summary || "", 2000) || "（无）"}\n\n`
    + `表达力统计：${JSON.stringify(expr)}\n\n完整记录：\n${lines.join("\n").slice(-12000)}`;
  const obj = await llmJson(REPORT_SYSTEM, user, 3200, "interview_report");
  let report: Dict;
  if (isDict(obj)) {
    report = normalizeReport(obj);
    if (expr["fillers"]) report["strengths"] ??= [];
  } else {
    report = localReport(s, expr);
  }
  s.report = report;
  s.expression = expr;
  s.updated_at = nowSec();
  return { report, expression: expr, transcript: s.transcript };
}

// ---------------- 单题训练 ----------------

const DRILL_SYSTEM = (
  "你是面试教练。请点评候选人对这道面试题的作答，给出 0-100 分、"
  + "具体改进点和一份参考回答（可以示范结构，但不得编造候选人的经历）。"
  + "只输出 JSON 对象，不要解释。JSON 结构："
  + '{"score":0-100,"comment":"","strengths":[""],"improvements":[""],"better_answer":""}'
);

export async function evaluateAnswer(
  question: unknown, answer: unknown, langInput = "zh", tip = "",
): Promise<Dict> {
  const q = clip(str(question), 800);
  const a = clip(str(answer), MAX_ANSWER);
  if (!q) throw new InterviewError("缺少题目");
  if (a.length < 10) throw new InterviewError("回答太短，至少写 10 个字符");
  const lang = langOf(langInput);
  const user = `面试题：${q}\n提示：${clip(tip, 300) || "（无）"}\n候选人回答：${a}\n\n请用${lang === "en" ? "英文" : "中文"}点评。`;
  const obj = await llmJson(
    DRILL_SYSTEM + (lang === "en" ? " Reply in English." : ""),
    user, 1600, "interview_drill",
  );
  if (isDict(obj)) {
    return {
      score: score100(obj["score"], 60),
      comment: str(obj["comment"]).slice(0, 600),
      strengths: textList(obj["strengths"], 6, 240),
      improvements: textList(obj["improvements"], 8, 300),
      better_answer: str(obj["better_answer"]).slice(0, 1600),
      degraded: false,
    };
  }
  const local = localTurnEval(a, lang);
  return {
    score: local["score"],
    comment: local["feedback"],
    strengths: a.length >= 60 ? [`回答完整度 ${a.length} 字。`] : [],
    improvements: ["按 STAR 补全情境、任务、行动、结果。", "给一个可核实的数字结果。"],
    better_answer: "",
    degraded: true,
  };
}

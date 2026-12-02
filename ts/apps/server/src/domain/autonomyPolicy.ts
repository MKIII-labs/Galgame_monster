/**
 * 提问策略：对齐 app/autonomy_policy.py 的三档处理。
 *
 * - auto ：一律自决；不可逆操作也不执行，改选可回滚的最小方案。
 * - smart：可逆 / 低风险自决；不可逆或确实缺外部信息时停下来问用户。
 * - ask  ：一律弹卡（默认，保持旧行为）。
 *
 * 纯策略层：只做分类与「替用户回答」，不碰会话。
 */
import { getApiConf } from "./config.ts";
import { quickChat } from "./llm/quick.ts";

type Dict = Record<string, unknown>;

export const MODES = ["auto", "smart", "ask"] as const;
export const DEFAULT_MODE = "smart";
export const ANSWER_MAX_CHARS = 400;

// 不可逆 / 高风险：动钱、动凭据、动别人的东西、覆盖已有成果。
const HIGH_RISK_RE = new RegExp(
  "删除|删掉|移除|清空|格式化|"
  + "覆盖(?:原|已有|文件|数据|内容|掉)|"
  + "重置(?:数据库|配置|环境|系统|仓库|全部)|"
  + "回滚|撤销|不可逆|强制(?:执行|覆盖|推送|删除)|"
  + "发布|上线|部署|投产|生产环境|"
  + "付款|支付|购买|下单|充值|转账|退款|"
  + "api[_ ]?key|密钥|密码|凭据|访问令牌|授权|提升权限|"
  + "rm\\s+-rf|drop\\s+table|truncate\\s+table|"
  + "git\\s+(?:reset\\s+--hard|push\\s+--force|clean\\s+-[a-z]*f)",
  "i",
);

// 确实缺少外部信息：不是「选哪个好」，而是「没有这条就做不了」。
const MISSING_INFO_RE = new RegExp(
  "(?:需要|请|麻烦).{0,10}(?:提供|发给我|给我|上传|填写|补充)"
  + "|(?:你的|真实的|外部的|生产环境的).{0,10}"
  + "(?:账号|密钥|密码|访问令牌|地址|链接|文件|数据|素材|权限)"
  + "|(?:缺少|没有拿到|拿不到|无法获取|获取不到).{0,12}"
  + "(?:密钥|账号|链接|文件|数据|素材|权限|题面|题干)"
  + "|(?:需要|请|麻烦|必须).{0,10}(?:登录|扫码|验证码)"
  + "|(?:登录|扫码|验证码).{0,8}(?:账号|密码|手机号|邮箱)"
  + "|(?:哪个|哪台|哪一台).{0,6}(?:账号|环境|服务器|仓库|分支|链接|地址)",
  "i",
);

// 偏好类：可以按目标自行选一个合理默认值，选错了也能改。
const PREFERENCE_RE = new RegExp(
  "风格|配色|布局|命名|主题|文案|语气|语言|框架|库|技术栈|方案|版本|"
  + "尺寸|颜色|字体|图标|交互|动画|难度|范围|优先级|顺序|格式",
  "i",
);

export type Risk = "high" | "info" | "low";

export interface PolicyDecision {
  action: "auto" | "ask";
  answer: string;
  why: string;
  risk: Risk;
}

/** 把配置 / 请求里的策略值规整成三档之一；非法值回落 smart。 */
export function normalizeMode(value: unknown): (typeof MODES)[number] {
  const s = String(value ?? "").trim().toLowerCase();
  return (MODES as readonly string[]).includes(s)
    ? (s as (typeof MODES)[number])
    : DEFAULT_MODE;
}

/** 判断一个问题属于哪类风险，返回 [risk, why]。 */
export function classify(
  question: unknown,
  options: unknown = null,
): [Risk, string] {
  const q = String(question ?? "").trim();
  const opts = Array.isArray(options)
    ? options.map((x) => String(x)).filter((x) => x.trim())
    : [];
  const text = q + "\n" + opts.join("\n");
  if (!text.trim()) return ["low", "问题为空，按目标继续"];
  if (HIGH_RISK_RE.test(text)) {
    return ["high", "涉及删除 / 覆盖 / 发布 / 付款 / 凭据等不可逆操作"];
  }
  if (MISSING_INFO_RE.test(text)) {
    return ["info", "缺少外部信息，无法替用户编造"];
  }
  if (PREFERENCE_RE.test(text)) {
    return ["low", "偏好类选择，可按目标取合理默认值"];
  }
  return ["low", "可逆 / 低风险"];
}

/** 按策略给出处理方式；auto 返回可直接回灌的答案，ask 返回空答案。 */
export async function decide(
  question: unknown,
  options: unknown = null,
  context = "",
  mode = DEFAULT_MODE,
  goal = "",
  constraints: unknown[] = [],
): Promise<PolicyDecision> {
  const m = normalizeMode(mode);
  const [risk, why] = classify(question, options);
  if (m === "ask") return { action: "ask", answer: "", why, risk };
  if (risk === "high") {
    if (m === "smart") return { action: "ask", answer: "", why, risk };
    return {
      action: "auto",
      answer: "不要执行删除 / 覆盖 / 发布 / 付款 / 改凭据这类不可逆操作；"
        + "选择可回滚的最小方案，先做一步可验证的改动，并在正文里说明假设。",
      why: "自动模式下也避开不可逆操作",
      risk,
    };
  }
  if (risk === "info" && m === "smart") return { action: "ask", answer: "", why, risk };
  const answer = await llmAnswer(question, options, context, goal, constraints);
  return {
    action: "auto",
    answer,
    why: risk === "low" ? why : why + "；先按最小可逆方案推进",
    risk,
  };
}

/**
 * 按提问策略把 ask_user 的问题分成「系统代答」与「需要弹卡」两组。
 * 返回 [代答说明行, 仍需提问的问题, 代答日志]。
 */
export async function splitAskPolicy(
  qs: unknown,
  mode: string,
  context = "",
  goal = "",
): Promise<[string[], Dict[], Dict[]]> {
  const autoLines: string[] = [];
  const askQs: Dict[] = [];
  const logged: Dict[] = [];
  const list = Array.isArray(qs) ? qs : [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const it = raw as Dict;
    const q = String(it["question"] ?? "").trim();
    if (!q) continue;
    if (it["action"]) {
      askQs.push(it);
      continue;
    }
    const optsRaw = Array.isArray(it["options"]) ? (it["options"] as unknown[]) : [];
    const labels = optsRaw.map((o) =>
      o && typeof o === "object" && !Array.isArray(o)
        ? String((o as Dict)["label"] ?? "")
        : String(o ?? ""),
    ).filter(Boolean);
    const d = await decide(q, labels, context, mode, goal);
    if (d.action === "auto") {
      const ans = d.answer.trim();
      autoLines.push(`${q} → ${ans || "（按目标继续）"}（系统自决：${d.why}）`);
      logged.push({
        question: q,
        options: it["options"] ?? [],
        answer: ans,
        auto: true,
      });
    } else {
      askQs.push(it);
    }
  }
  return [autoLines, askQs, logged];
}

function optionList(options: unknown): string[] {
  return Array.isArray(options)
    ? options.map((x) => String(x)).filter((x) => x.trim())
    : [];
}

function fallbackAnswer(options: string[]): string {
  if (options.length) return options[0];
  return "按目标继续，采用最小可逆改动；完成后说明本次假设。";
}

function jsonLoose(text: unknown): Dict {
  let s = String(text ?? "").trim();
  s = s.replace(/^```[a-zA-Z]*\s*|\s*```$/g, "").trim();
  const i = s.indexOf("{");
  const j = s.lastIndexOf("}");
  if (i < 0 || j <= i) return {};
  try {
    const data = JSON.parse(s.slice(i, j + 1)) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Dict) : {};
  } catch {
    return {};
  }
}

/** 让轻量模型替用户选一个最合理的答案；失败时退回确定性默认值。 */
async function llmAnswer(
  question: unknown,
  options: unknown,
  context: string,
  goal: string,
  constraints: unknown[],
): Promise<string> {
  const opts = optionList(options);
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  const fallback = fallbackAnswer(opts);
  if (!apiKey) return fallback;
  const ctx = String(context ?? "").slice(-3000);
  const cons = (Array.isArray(constraints) ? constraints : [])
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, 8);
  const prompt = [
    "你在代替用户回答一个无人值守任务里的问题。只输出 JSON，不要解释。",
    "",
    "## 目标",
    String(goal ?? "").trim() || "（见上下文）",
    "",
    "## 用户约束",
    cons.length ? cons.map((c) => "- " + c).join("\n") : "（无）",
    "",
    "## 当前上下文",
    ctx || "（无）",
    "",
    "## 问题",
    String(question ?? "").trim(),
    "",
    "## 选项",
    opts.length ? opts.map((o) => "- " + o).join("\n") : "（无，自由回答）",
    "",
    '输出：{"answer":"你的回答","why":"一句话依据"}',
    "规则：优先可逆、可回滚、成本低的选项；不确定时选能先做小步验证的那个；"
    + "不要编造外部事实；答案尽量短。",
  ].join("\n");
  let out = "";
  try {
    out = await quickChat({
      apiKey,
      apiUrl,
      apiModel,
      messages: [{ role: "user", content: prompt }],
      maxTokens: 300,
      source: "autonomy",
      tries: 1,
    });
  } catch {
    return fallback;
  }
  const data = jsonLoose(out);
  let ans = String(data["answer"] ?? "").trim();
  if (!ans) return fallback;
  if (opts.length && !opts.includes(ans)) {
    // 模型没按选项回答时，至少把它往选项上靠；靠不上就保留原文
    ans = opts.find((o) => o && ans.includes(o)) || ans;
  }
  return ans.slice(0, ANSWER_MAX_CHARS);
}

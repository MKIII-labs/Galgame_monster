/**
 * 深改的独立评审（Phase 4）：用另一次调用按 rubric 评分，
 * 不复用生成模型的自评；不通过时给出一次“按评审意见改进”的修复提示。
 */
import { quickChat } from "../../domain/llm/quick.ts";
import { loadsLoose } from "../../domain/agent/registry.ts";
import { parseRubric, RUBRIC_KEYS } from "./validate.ts";
import type { Rubric } from "./validate.ts";

type Dict = Record<string, unknown>;

export interface JudgeResult {
  rubric: Rubric;
  reason: string;
}

export interface JudgeOptions {
  apiKey: string;
  apiUrl: string;
  apiModel: string;
  cfg: Dict;
  input: string;
  text: string;
  facts: string[];
  mode: string;
  domain: string;
  /** 生成模型声明的推断与缺口：评审据此区分“已声明未知”和“凭空编造”。 */
  assumptions?: string[];
  gaps?: string[];
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function judgeEnabled(cfg: Dict): boolean {
  return cfg["compose_judge"] !== false;
}

export function judgeFailed(rubric: Rubric): boolean {
  if (rubric.goal_preserved < 3 || rubric.factual_grounding < 3 || rubric.actionability < 3) {
    return true;
  }
  const mean = RUBRIC_KEYS.reduce((acc, k) => acc + rubric[k], 0) / RUBRIC_KEYS.length;
  return mean < 3.2;
}

function judgePrompt(o: JudgeOptions): string {
  const assumptions = (o.assumptions ?? []).filter(Boolean).slice(0, 10);
  const gaps = (o.gaps ?? []).filter(Boolean).slice(0, 10);
  return "你是输入优化质量评审。不要参考生成模型的自评，只根据下面几块内容打分。\n"
    + "每项 0–4：4=完全满足；3=基本满足；2=有明显缺口；1=大部分不满足；0=相反。\n"
    + "- goal_preserved：目标、对象、否定与限制是否保持，没有被扩大或改变。"
    + "在 assumptions 中已声明的推断不算改变目标。\n"
    + "- factual_grounding：正文中的具体名词（文件 / 路径 / 接口 / 版本 / 数字 / 时间）"
    + "是否都能在原文或事实中找到。写进 assumptions 或标注「（默认：…）」的推断不算编造；"
    + "只有未声明、与原文冲突或凭空出现的具体名词才扣分。\n"
    + "- actionability：假设执行者是有工具、能读代码库的 AI。看指令是否给出明确的目标、对象、动作、"
    + "验收与边界；文件路径、测试命令这类项目内可自行定位的信息缺失不扣分；"
    + "必要的未知项已用「（待确认：…）」标注也不扣分。只有目标含糊、没有可执行动作"
    + "或没有验收时，才降到 2 分及以下。\n"
    + "- structure：是否符合该模式的结构（澄清问句 / 分段改写 / 五问任务单）。\n"
    + "- voice：是否保留用户口吻，不写成公文。\n"
    + "- clarification_fit：该澄清时是否澄清，且没有用套话硬扩写。\n"
    + "只输出 JSON：{\"goal_preserved\":0,\"factual_grounding\":0,\"actionability\":0,"
    + "\"structure\":0,\"voice\":0,\"clarification_fit\":0,\"reason\":\"...\"}\n\n"
    + `<route>mode=${o.mode} domain=${o.domain}</route>\n`
    + "<facts>\n" + (o.facts.join("\n").slice(0, 2000) || "（无）") + "\n</facts>\n\n"
    + "<assumptions>\n" + (assumptions.join("\n") || "（无）") + "\n</assumptions>\n\n"
    + "<gaps>\n" + (gaps.join("\n") || "（无）") + "\n</gaps>\n\n"
    + "<original>\n" + o.input.slice(0, 4000) + "\n</original>\n\n"
    + "<optimized>\n" + o.text.slice(0, 5000) + "\n</optimized>";
}

export async function judgeCompose(o: JudgeOptions): Promise<JudgeResult | null> {
  try {
    const raw = await quickChat({
      apiKey: o.apiKey,
      apiUrl: o.apiUrl,
      apiModel: o.apiModel,
      messages: [{ role: "user", content: judgePrompt(o) }],
      maxTokens: 500,
      temperature: 0,
      source: "compose_judge",
      useCache: false,
      json: true,
      cfg: o.cfg,
    });
    const data = loadsLoose(raw);
    if (!isDict(data)) return null;
    const got = parseRubric(data);
    if (!got.rubric) return null;
    return { rubric: got.rubric, reason: String(data["reason"] ?? "").slice(0, 300) };
  } catch {
    return null;
  }
}

/** 各维度的具体改法：只给分数不够，修复模型需要知道往哪补。 */
const DIMENSION_HINTS: Record<string, string> = {
  actionability: "补执行入口（文件 / 函数 / 命令）、具体步骤与可观察验收（操作 + 预期结果）；"
    + "facts 里已有的路径 / 符号 / 测试命令必须用上，不要写「相关文件」；不要新增事实。",
  factual_grounding: "删掉原文与 facts 之外的具体名词，改成（待确认：…）或更泛的表述。",
  goal_preserved: "恢复原目标、对象、否定与限制，不扩大、不改变范围。",
  structure: "按本轮模式的结构输出：clarify 用问句；brief 五问五行；rewrite 分段。",
  voice: "改回用户口吻，去掉公文腔与套话。",
  clarification_fit: "信息不足时改成澄清问题，不要用套话硬扩写。",
};

/** 按评审意见改进：不改目标、不新增事实，仍然输出同一套 JSON。 */
export function buildQualityRepairPrompt(
  text: string, judge: JudgeResult, facts: string[], mode: string,
): string {
  const issues = RUBRIC_KEYS
    .filter((k) => judge.rubric[k] < 3)
    .map((k) => `- ${k}=${judge.rubric[k]}/4：${DIMENSION_HINTS[k]}`)
    .join("\n") || `- 总分偏低：${DIMENSION_HINTS["actionability"]}`;
  return "你是需求具体化器。上一版未通过独立评审。请在不改变目标、不新增事实的前提下，"
    + "按评审意见改进，输出同样格式的 JSON。\n"
    + "改进后正文里的「（待确认：…）」最多 2 处；执行参数可写成「（默认：…）」并放进 assumptions，"
    + "路径 / 版本不要编；不要写「见 gaps」。\n"
    + `<route>mode=${mode}</route>\n`
    + "评审问题：\n" + issues + (judge.reason ? "\n评审说明：" + judge.reason : "") + "\n"
    + "可用事实：\n" + (facts.join("\n").slice(0, 1600) || "（无）") + "\n"
    + "输出 JSON 字段：{\"style\":\"clarify|trae|task\",\"intent\":\"写作|翻译|代码|提问|闲聊|其他\","
    + "\"text\":\"...\",\"assumptions\":[\"...\"],\"gaps\":[\"...\"],"
    + "\"rubric\":{\"goal_preserved\":0,\"factual_grounding\":0,\"actionability\":0,"
    + "\"structure\":0,\"voice\":0,\"clarification_fit\":0}}\n"
    + "上一版：\n" + text.slice(0, 5000);
}

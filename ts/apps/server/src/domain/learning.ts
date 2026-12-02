/**
 * 学习指令预设：对齐 app/learning.py 的 default_learning_prompt / render_template。
 *
 * 内置预设随项目发布（resources/learning_presets.json，只读）。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RESOURCES_DIR } from "@gm/shared";

export const PRESETS_FILE = resolve(RESOURCES_DIR, "learning_presets.json");

export const FALLBACK_LEARNING_PROMPT = `你是用户画像的维护者：从对话中持续构建并维护关于这位用户的长期画像。
- 主动、不遗漏：偏好、禁忌、说话方式、身份背景、长期目标、常用工具与环境都值得记
- 稳定优先：只记跨对话仍成立的信息；一次性内容不记
- 不是只增不减：旧条目过时、被推翻、重复或太笼统时要更新或删除，让画像精简、准确、不矛盾
- 自己做判断：可合并同类项、把笼统的条目改具体；标准只有一条——对以后理解用户有没有帮助
- 不臆测：只记用户明确表达或强烈暗示的内容，拿不准就不记
- 冲突处理：以更晚说出、更明确、更具体者为真，更新或删除旧条目，绝不让两条矛盾条目并存

当前画像条目：
{current_auto}

本轮对话：
用户说：{user_input}
AI回复：{ai_reply}
`;

export function loadBuiltinLearningPresets(): Record<string, string> {
  if (!existsSync(PRESETS_FILE)) return {};
  try {
    const data = JSON.parse(readFileSync(PRESETS_FILE, "utf8")) as unknown;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch (e) {
    console.log(`[预设] 读取失败：${(e as Error).message}`);
  }
  return {};
}

export function defaultLearningPrompt(): string {
  const presets = loadBuiltinLearningPresets();
  const vals = Object.values(presets);
  return vals.length ? vals[0] : FALLBACK_LEARNING_PROMPT;
}

export interface TemplateVars {
  current_auto?: string;
  user_input?: string;
  ai_reply?: string;
}

/** 渲染带 {current_auto} {user_input} {ai_reply} 占位符的模板，失败时降级拼接。 */
export function renderTemplate(tmpl: string, vars: TemplateVars = {}): string {
  const cur = vars.current_auto ?? "";
  const user = vars.user_input ?? "";
  const ai = vars.ai_reply ?? "";
  const fallback = `${tmpl}\n\n当前已知自动画像：${cur}\n用户说：${user}\nAI回复：${ai}`;
  // Python str.format：先处理 {{ }} 转义，替换已知占位符后仍有孤立的 { } → 非法，走降级
  let t = tmpl.replace(/\{\{/g, "\u0000").replace(/\}\}/g, "\u0001");
  t = t.split("{current_auto}").join(cur)
    .split("{user_input}").join(user)
    .split("{ai_reply}").join(ai);
  if (/[{}]/.test(t)) return fallback;
  return t.replace(/\u0000/g, "{").replace(/\u0001/g, "}");
}

export function renderLearningPrompt(tmpl: string, vars: TemplateVars = {}): string {
  return renderTemplate(tmpl, vars);
}

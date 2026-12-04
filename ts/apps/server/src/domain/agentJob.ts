/**
 * 无人值守的只读巡检：对齐 app/agent_job.py。
 *
 * 与聊天主循环刻意不共用：没有 SSE / 演出 / TTS / 记忆写入；
 * 工具白名单只有只读五项，轮数与总时长双上限。
 */
import { statSync } from "node:fs";
import { getApiConf } from "./config.ts";
import { normalizeCall } from "./agent/calls.ts";
import { runReadTool } from "./agent/runTool.ts";
import { readOnlyToolSchemas } from "./agent/schemas.ts";
import { streamChat } from "./llm/stream.ts";
import { recordLlmUsage } from "./usage.ts";
import { cleanSandbox } from "./agent.ts";

type Dict = Record<string, unknown>;

export const READONLY_TOOLS = [
  "list_dir", "read_file", "search_files", "search_code", "repo_map",
];
export const NO_FINDINGS = "NO_FINDINGS";
export const MAX_RESULT_CHARS = 8000;

const SYSTEM = `你是被定时唤醒的巡检助手，只做只读调查。规则：
1. 只能使用给定的只读工具；不要尝试修改文件、执行命令或调用其他能力；
2. 调查完直接给结论，不要写寒暄、过程旁白或「我将要做什么」；
3. 如果没有任何值得报告的问题，只输出 NO_FINDINGS 这一个词。`;

function schemas(): Dict[] {
  return readOnlyToolSchemas().filter((s) => {
    const fn = s["function"];
    const name = fn && typeof fn === "object" && !Array.isArray(fn)
      ? String((fn as Dict)["name"] ?? "") : "";
    return READONLY_TOOLS.includes(name);
  });
}

/** 模型是否报告了值得一看的内容。 */
export function findingsOf(text: unknown): boolean {
  const body = String(text ?? "").trim();
  if (!body) return false;
  // 模型可能给哨兵加引号 / 加粗 / 句号：先归一化再比较
  const head = body.split(/\r?\n/)[0]
    .replace(/^[`"'*_\s]+|[`"'*_\s。.!！?？]+$/g, "")
    .toUpperCase();
  const normalized = head.replace(/[\s_-]+/g, "");
  const sentinel = head.startsWith(NO_FINDINGS) || normalized.startsWith("NOFINDINGS");
  return !(sentinel && body.length <= 80);
}

function fail(msg: string): Dict {
  return { ok: false, text: msg, findings: false, rounds: 0, tools: [], ms: 0 };
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 跑一轮只读巡检，返回 {ok, text, findings, rounds, tools, ms}。 */
export async function run(
  promptIn: unknown,
  sandbox = "",
  maxRounds = 6,
  timeout = 180,
  model = "",
): Promise<Dict> {
  const prompt = String(promptIn ?? "").trim();
  if (!prompt) return fail("提示词为空");
  const root = cleanSandbox(sandbox);
  if (!root) return fail("未指定沙箱目录");
  if (!isDir(root)) return fail("沙箱目录不存在：" + root);
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return fail("尚未配置聊天 API 密钥");
  const useModel = String(model ?? "").trim() || apiModel;

  const started = Date.now();
  const limit = Math.max(1, Math.trunc(Number(maxRounds) || 1));
  const budget = Math.max(5, Math.trunc(Number(timeout) || 180));
  const tools = schemas();
  const messages: Dict[] = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: `工作目录（沙箱根）：${root}\n工具里的 path 请用相对路径。\n\n任务：\n${prompt}`,
    },
  ];
  const used: string[] = [];
  let rounds = 0;
  let text = "";
  while (rounds < limit) {
    const left = budget - (Date.now() - started) / 1000;
    if (left <= 3) break;
    const rr = await streamChat(apiKey, apiUrl, useModel, messages, {
      allowTool: true,
      tools,
      maxTokens: null,
    });
    recordLlmUsage(rr["usage"] ?? {}, useModel, "automation", "chat", apiUrl);
    text = String(rr["visible"] ?? "").trim();
    if (text) messages.push({ role: "assistant", content: text });
    const rawCalls = Array.isArray(rr["tool_calls"]) ? (rr["tool_calls"] as unknown[]) : [];
    if (!rawCalls.length) break;
    const results: string[] = [];
    for (const raw of rawCalls) {
      const call = normalizeCall(raw);
      if (!call) continue;
      const name = String(call.tool ?? "").trim();
      if (!READONLY_TOOLS.includes(name)) {
        // 模型偶尔会自作主张调写工具：明确拒绝并告知边界
        results.push(`【${name}】\n❌ 自动化任务只允许只读工具：${READONLY_TOOLS.join("、")}`);
        continue;
      }
      const out = runReadTool(root, name, call.args ?? {});
      used.push(name);
      results.push(`【${name}】\n${String(out).slice(0, MAX_RESULT_CHARS)}`);
    }
    messages.push({
      role: "user",
      content: "工具执行结果如下，请据此继续：\n\n" + results.join("\n\n"),
    });
    rounds += 1;
  }
  if (rounds >= limit) {
    text = (text + `\n（已达最大轮数 ${limit}，自动结束，未给出结论）`).trim();
  }
  const ok = Boolean(text) || used.length > 0;
  return {
    ok,
    text: text || "模型没有返回内容",
    findings: findingsOf(text),
    rounds,
    tools: used,
    ms: Date.now() - started,
  };
}

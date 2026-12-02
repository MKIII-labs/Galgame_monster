/**
 * 自动审批的 LLM Guardian：本地判定为 ask 的灰区操作，交给轻量模型复核。
 *
 * 对齐 TRAE 的「自动审批」：危险命令 / 高危 Git / 桌面操作仍然由用户确认；
 * 只有灰区（写文件、MCP、显式 ask 规则）才进 Guardian。Guardian 只做
 * 「放行 / 交回用户」，异常、超时、坏 JSON 一律回退人工确认，绝不放行。
 */
import { createHash } from "node:crypto";

type Dict = Record<string, unknown>;

export type ReviewSource = "user" | "guardian" | "guardian_fallback" | "reviewer" | "local";

export interface ReviewResult {
  decision: "allow" | "ask" | "deny";
  reason: string;
  source: ReviewSource;
}

const REVIEWERS = ["user", "llm", "always_deny"];
const DEFAULT_REVIEWER = "llm";
const DEFAULT_TIMEOUT = 8;
const DEFAULT_CACHE_TTL = 600;
const DEFAULT_MAX_ARG_CHARS = 1200;

const NEVER_TOOLS = new Set(["run_command", "shell", "git_commit", "split_commit"]);
const NEVER_REASON = ["高危 git", "安装 / 联网", "语义重命名"];

const SYSTEM_PROMPT = [
  "你是本地开发助手的审批器，只负责判断一次工具调用能否自动放行。",
  "原则：",
  "- 只依据给定参数与工作区路径判断，不臆测未提供的信息。",
  "- 可能删除 / 覆盖重要内容、把数据发到外部、泄露密钥、写入系统目录 → deny。",
  "- 沙箱内新建或普通编辑、可逆的整理 → allow。",
  "- 不确定 → ask（交回用户）。",
  '只输出 JSON，不要解释：{"decision":"allow|deny|ask","reason":"一句话"}',
].join("\n");

interface CacheItem {
  ts: number;
  ttl: number;
  value: ReviewResult;
}

const CACHE = new Map<string, CacheItem>();

function intCfg(cfg: Dict, key: string, fallback: number): number {
  const n = Number(cfg[key]);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function reviewerOf(cfg: Dict): string {
  const raw = String(cfg["approval_reviewer"] ?? DEFAULT_REVIEWER).trim().toLowerCase();
  return REVIEWERS.includes(raw) ? raw : DEFAULT_REVIEWER;
}

/** 只有配置了可用的轻量模型才启用 Guardian，避免每次审批都烧主模型。 */
export function guardianAvailable(cfg: Dict): boolean {
  const lm = String(cfg["light_model"] ?? "").trim();
  if (!lm) return false;
  const hy = String(cfg["hybrid_mode"] ?? "off").trim().toLowerCase();
  const hybrid = hy === "on" || hy === "light";
  const lu = String(cfg["light_url"] ?? "").toLowerCase();
  const local = lu.includes("11434") || lu.includes("ollama");
  return hybrid || !local;
}

function eligible(name: string, reason: string, mode: string): boolean {
  if (String(mode || "").trim().toLowerCase() !== "ai") return false;
  if (NEVER_TOOLS.has(name) || name.startsWith("computer_")) return false;
  return !NEVER_REASON.some((k) => reason.includes(k));
}

function workspaceHint(sandbox: string): string {
  return sandbox ? sandbox : "";
}

function parseReview(text: string): [string, string] {
  let s = String(text ?? "").trim();
  s = s.replace(/^```[a-zA-Z]*\s*|\s*```$/g, "").trim();
  const i = s.indexOf("{");
  const j = s.lastIndexOf("}");
  if (i < 0 || j <= i) return ["", ""];
  let data: unknown;
  try {
    data = JSON.parse(s.slice(i, j + 1));
  } catch {
    return ["", ""];
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return ["", ""];
  const row = data as Dict;
  const decision = String(row["decision"] ?? "").trim().toLowerCase();
  if (!["allow", "deny", "ask"].includes(decision)) return ["", ""];
  return [decision, String(row["reason"] ?? "").trim()];
}

function cacheKey(name: string, args: unknown, sandbox: string, reason: string): string {
  return createHash("sha1")
    .update(JSON.stringify([name, args, sandbox, reason]))
    .digest("hex");
}

function cacheGet(key: string): ReviewResult | null {
  const item = CACHE.get(key);
  if (!item) return null;
  if (Date.now() / 1000 - item.ts > item.ttl) {
    CACHE.delete(key);
    return null;
  }
  return { ...item.value };
}

function cachePut(key: string, value: ReviewResult, ttl: number): void {
  if (ttl <= 0) return;
  CACHE.delete(key);
  CACHE.set(key, { ts: Date.now() / 1000, ttl, value: { ...value } });
  while (CACHE.size > 256) {
    const first = CACHE.keys().next();
    if (first.done) break;
    CACHE.delete(first.value);
  }
}

export interface ReviewAskOpts {
  name: string;
  args: Dict;
  reason: string;
  sandbox: string;
  mode?: string;
  cfg?: Dict;
  interactive?: boolean;
}

export async function reviewAsk(opts: ReviewAskOpts): Promise<ReviewResult> {
  // 动态导入 config：纯规则路径不加载配置模块，避免在模块加载期冻结数据目录。
  const cfg = opts.cfg ?? (await import("../config.ts")).loadConfig();
  if (opts.interactive === false) {
    return { decision: "deny", reason: "无人值守模式下无法确认这次操作", source: "guardian_fallback" };
  }
  const who = reviewerOf(cfg);
  if (who === "always_deny") {
    return { decision: "deny", reason: "自动审批策略：一律拒绝", source: "reviewer" };
  }
  if (who === "user" || !eligible(opts.name, opts.reason, opts.mode ?? "ai")) {
    return { decision: "ask", reason: opts.reason, source: "user" };
  }
  if (!guardianAvailable(cfg)) {
    return { decision: "ask", reason: opts.reason, source: "guardian_fallback" };
  }

  const ttl = intCfg(cfg, "approval_guardian_cache_ttl", DEFAULT_CACHE_TTL);
  const key = cacheKey(opts.name, opts.args, opts.sandbox, opts.reason);
  const hit = cacheGet(key);
  if (hit) return hit;

  const maxChars = Math.max(200, intCfg(cfg, "approval_guardian_max_arg_chars", DEFAULT_MAX_ARG_CHARS));
  const timeoutSec = Math.max(2, Math.min(30, intCfg(cfg, "approval_guardian_timeout", DEFAULT_TIMEOUT)));
  const payload = JSON.stringify({
    tool: opts.name,
    args: opts.args,
    sandbox: opts.sandbox,
    local_reason: opts.reason,
    workspace: workspaceHint(opts.sandbox),
  }).slice(0, maxChars + 800);

  let decision = "";
  let why = "";
  try {
    const [{ getApiConf }, { quickChat }] = await Promise.all([
      import("../config.ts"),
      import("../llm/quick.ts"),
    ]);
    const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
    const text = await quickChat({
      apiKey, apiUrl, apiModel,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: payload },
      ],
      maxTokens: 120,
      source: "approval",
      timeoutSec,
      tries: 1,
      useCache: false,
      temperature: 0,
    });
    [decision, why] = parseReview(text);
  } catch (e) {
    console.log(`[审批] Guardian 调用失败，已回退人工确认：${(e as Error).message}`);
  }

  let out: ReviewResult;
  if (decision === "allow") {
    out = { decision: "allow", reason: why || "Guardian 判定可自动放行", source: "guardian" };
  } else if (decision === "deny") {
    // 对齐 TRAE：Guardian 拒绝不直接执行，而是回退给用户确认。
    out = { decision: "ask", reason: `Guardian 建议拒绝：${why || "风险不明确"}`, source: "guardian" };
  } else if (decision === "ask") {
    out = { decision: "ask", reason: `Guardian 要求确认：${why || "情况不确定"}`, source: "guardian" };
  } else {
    out = { decision: "ask", reason: opts.reason, source: "guardian_fallback" };
  }
  cachePut(key, out, ttl);
  console.log(`[审批] Guardian ${opts.name} → ${out.decision}（${out.reason.slice(0, 120)}）`);
  return out;
}

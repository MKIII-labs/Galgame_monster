/**
 * 生命周期钩子：对齐 app/hooks.py 的 command 型钩子。
 *
 * 事件：UserPromptSubmit / PreToolUse / PostToolUse / SessionStart / Stop / PreCompact。
 * 处理器只支持 {"type":"command", ...}；Python 函数型（type=python）无法在 Bun 进程内
 * 执行，按「钩子必须 fail-open」原则当作失败跳过（PreToolUse 且 fail_open=false 时 block）。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

export const CONFIG_TTL = 3.0;
export const DEFAULT_TIMEOUT = 10;
export const MAX_OUTPUT = 6000;

const CFG: { at: number; val: Dict } = { at: 0, val: {} };

function cfg(): Dict {
  const now = Date.now() / 1000;
  if (now - CFG.at < CONFIG_TTL) return CFG.val;
  let val: Dict = {};
  try {
    val = (loadConfig() as Dict) ?? {};
  } catch {
    val = {};
  }
  CFG.at = now;
  CFG.val = val;
  return val;
}

export function clearCache(): void {
  CFG.at = 0;
  CFG.val = {};
}

export function enabled(): boolean {
  return Boolean(cfg()["hooks_enabled"]);
}

function items(event: string): Dict[] {
  let raw = cfg()["hooks"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  let list = (raw as Dict)[event];
  if (list && typeof list === "object" && !Array.isArray(list)) list = [list];
  if (!Array.isArray(list)) return [];
  return list.filter((h): h is Dict => !!h && typeof h === "object" && !Array.isArray(h));
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 从钩子 stdout 里取 JSON 对象（容忍前面混入的提示行）。 */
export function parseOutput(text: unknown): Dict | null {
  const t = String(text ?? "").trim();
  if (!t) return null;
  try {
    const val = JSON.parse(t);
    return isDict(val) ? val : null;
  } catch {
    /* fallthrough */
  }
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (0 <= start && start < end) {
    try {
      const val = JSON.parse(t.slice(start, end + 1));
      return isDict(val) ? val : null;
    } catch {
      return null;
    }
  }
  return null;
}

export interface HookResult {
  decision: string;
  reason: string;
  contexts: string[];
}

async function runOne(h: Dict, event: string, payload: Dict, timeout: number): Promise<Dict> {
  const kind = String(h["type"] ?? "command").trim().toLowerCase();
  if (kind === "python") {
    return { error: `Bun 不支持 python 型钩子：${String(h["handler"] ?? h["name"] ?? "")}` };
  }
  const cmd = String(h["command"] ?? "").trim();
  if (!cmd) return { error: "command 钩子缺少 command" };
  const cwd = String(payload["cwd"] ?? "") || undefined;
  const env = { ...process.env, GM_HOOK_EVENT: event };
  // 异步执行：hook 最长 300s，spawnSync 会把整个事件循环（SSE / 其它会话）一起卡住。
  return await new Promise<Dict>((done) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (v: Dict): void => {
      if (settled) return;
      settled = true;
      done(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [], {
        shell: true,
        cwd: cwd && existsSync(cwd) ? resolve(cwd) : undefined,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      finish({ error: `hook 启动失败：${(e as Error).message}` });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 进程已退出 */
      }
      finish({ error: `hook 超时（${timeout}s）：${cmd}` });
    }, Math.max(1, timeout) * 1000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (e) => {
      clearTimeout(timer);
      finish({ error: `hook 启动失败：${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = stdout.trim().slice(0, MAX_OUTPUT);
      const data = parseOutput(text);
      if (data !== null) {
        finish(data);
        return;
      }
      if (code !== 0) {
        finish({ error: `hook 退出码 ${code}：${stderr.trim().slice(0, 500) || cmd}` });
        return;
      }
      finish(text ? { context: text } : { exit: 0 });
    });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      /* 管道已关闭 */
    }
  });
}

/** 按顺序执行某事件的钩子。 */
export async function run(
  event: string,
  payloadIn: Dict | null = null,
  timeout: number | null = null,
): Promise<HookResult> {
  const payload: Dict = { ...(payloadIn ?? {}) };
  if (!("event" in payload)) payload["event"] = event;
  const out: HookResult = { decision: "", reason: "", contexts: [] };
  if (!enabled()) return out;
  for (const h of items(event)) {
    let res: Dict;
    try {
      const raw = Number(h["timeout"] ?? timeout ?? DEFAULT_TIMEOUT) || DEFAULT_TIMEOUT;
      const t = Math.max(1, Math.min(300, Math.trunc(raw)));
      res = await runOne(h, event, payload, t);
    } catch (e) {
      res = { error: (e as Error).message };
    }
    if (!isDict(res)) continue;
    if (res["error"]) {
      if (h["fail_open"] === false && event === "PreToolUse") {
        return {
          decision: "block",
          reason: `hook 失败（fail-closed）：${String(res["error"])}`,
          contexts: out.contexts,
        };
      }
      continue;
    }
    if (String(res["decision"] ?? "").trim().toLowerCase() === "block") {
      out.decision = "block";
      out.reason = String(res["reason"] ?? "被 hook 阻止").trim();
      return out;
    }
    const ctx = String(res["context"] ?? "").trim();
    if (ctx) out.contexts.push(ctx.slice(0, MAX_OUTPUT));
  }
  return out;
}

export async function beforeTool(
  name: unknown,
  args: unknown,
  sandbox = "",
  sid = "",
): Promise<HookResult> {
  return await run("PreToolUse", { tool: name, args, cwd: sandbox || "", session: sid });
}

export async function afterTool(
  name: unknown,
  args: unknown,
  ok: unknown,
  result: unknown,
  sandbox = "",
  sid = "",
): Promise<HookResult> {
  return await run("PostToolUse", {
    tool: name, args, ok: Boolean(ok),
    result: String(result ?? "").slice(0, MAX_OUTPUT),
    cwd: sandbox || "", session: sid,
  });
}

/** UserPromptSubmit：返回要追加到本轮上下文里的文本（没有就空串）。 */
export async function promptContext(text: unknown, sid = ""): Promise<string> {
  const res = await run("UserPromptSubmit", {
    prompt: String(text ?? "").slice(0, MAX_OUTPUT),
    session: sid,
  });
  if (res.decision === "block") return `【hook 拒绝了本轮】${res.reason ?? ""}`;
  return res.contexts.join("\n");
}

export async function sessionStart(sid = "", cwd = ""): Promise<string> {
  const res = await run("SessionStart", { session: sid, cwd: cwd || "" });
  return res.contexts.join("\n");
}

export async function stopHook(sid = "", cwd = ""): Promise<HookResult> {
  return await run("Stop", { session: sid, cwd: cwd || "" });
}

export async function preCompact(sid = "", cwd = ""): Promise<HookResult> {
  return await run("PreCompact", { session: sid, cwd: cwd || "" });
}

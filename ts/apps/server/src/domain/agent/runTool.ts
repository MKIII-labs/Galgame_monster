/**
 * 只读工具执行入口： 对 list_dir / read_file 的分支。
 *
 * 读类工具一律允许沙箱外绝对路径（allow_outside=True）；异常转稳定错误码后回灌。
 */
import { join } from "node:path";
import { ROOT } from "@gm/shared";
import { clipText } from "../textclip.ts";
import { loadConfig } from "../config.ts";
import { TOOL_RESULT_MAX } from "./toolResults.ts";
import {
  codeContext, findSymbol, impactTool, listDir, listStepsTool, readFile, readFiles,
  readToolResultNotice, recoverFile, redoStep, repoMap, searchCode, searchFiles, undoStep,
} from "./files.ts";
import {
  tComputerAct, tComputerOpen, tComputerRead, tComputerResize, tComputerSee, tComputerShot, tComputerTabs, tComputerWindows,
} from "./toolsComputer.ts";
import type { ComputerDeps } from "./toolsComputer.ts";
import { withBrowser } from "../computer/session.ts";
import * as mcp from "../mcp.ts";
import { isError, toolError, wrapToolResult, SANDBOX_DENIED, NOT_FOUND, TOOL_ERROR } from "./protocol.ts";
import { SandboxError } from "./sandbox.ts";
import { runScript, runWorkflowScript } from "./exec.ts";
import type {
  RunScriptOptions, RunWorkflowScriptOptions, ScriptStats, WorkflowScriptStats,
} from "./exec.ts";
type Dict = Record<string, unknown>;
/** 单条工具结果的内联上限：跟配置 tool_result_max 走（0 = 不截断），默认 30000。 */
function resultLimit(): number {
  try {
    const raw = loadConfig()["tool_result_max"];
    if (raw === undefined || raw === null) return TOOL_RESULT_MAX;
    return Math.max(0, Math.trunc(Number(raw)) || 0);
  } catch {
    return TOOL_RESULT_MAX;
  }
}
function clipResult(text: string): string {
  const max = resultLimit();
  return max > 0 ? clipText(text, max, "\n…（结果过长已截断）") : text;
}
/** MCP 元工具（不依赖沙箱，与具体 server 无关）。 */
const MCP_META_TOOLS = new Set(["mcp_list_servers", "mcp_list_tools", "mcp_list_resources", "mcp_read_resource", ]);
/** 是不是 MCP 工具：元工具，或 `mcp__<server>__<tool>` 暴露名。 */
export function isMcpTool(name: unknown): boolean {
  const n = String(name ?? "").trim().toLowerCase();
  return n.startsWith("mcp__") || MCP_META_TOOLS.has(n);
}
/**
 * 执行 MCP 工具：元工具走本地实现，具体工具转发给 server。
 * 失败一律转成可读文本（❌ 开头并经协议包装），不向调用方抛异常。
 */
export async function runMcpTool(name: string, args: unknown, opts: { raw?: boolean } = {}): Promise<string> {
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Dict) : {};
  const low = String(name ?? "").trim().toLowerCase();
  let text: string;
  try {
    if (low === "mcp_list_servers") text = mcp.listServersText();
    else if (low === "mcp_list_tools") text = await mcp.listToolsText(a["server"]);
    else if (low === "mcp_list_resources") text = await mcp.listResourcesText(a["server"]);
    else if (low === "mcp_read_resource") text = await mcp.readResourceText(a["server"], a["uri"]);
    else text = await mcp.call(name, a);
  } catch (e) {
    text = `❌ MCP 调用失败：${(e as Error)?.message || String(e)}`;
  }
  const wrapped = wrapToolResult(text, name, a);
  return opts.raw ? wrapped : clipResult(wrapped);
}
/** 可能触发模型正则回溯 / 超大扫描的只读工具：在子进程里执行，带硬超时与 kill。 */
const ISOLATED_READ_TOOLS = new Set([
  "search_files", "search_code", "repo_map", "find_symbol", "code_context", "impact",
]);
const READ_TOOL_TIMEOUT_DEFAULT_MS = 20_000;
const READ_TOOL_TIMEOUT_MAX_MS = 120_000;
/** 隔离执行超时上限（毫秒）；GM_READ_TOOL_TIMEOUT_MS 可调（用于测试/运维）。 */
export function readToolTimeoutMs(): number {
  const raw = Number(process.env["GM_READ_TOOL_TIMEOUT_MS"] ?? "");
  const n = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : READ_TOOL_TIMEOUT_DEFAULT_MS;
  return Math.max(50, Math.min(READ_TOOL_TIMEOUT_MAX_MS, n));
}
/**
 * 异步版只读工具入口：检索/代码索引类工具放到独立 Bun 子进程执行并设硬超时，
 * 超时直接 kill，主事件循环只 await（对齐 Claude Code 用 ripgrep 子进程 / Worker 隔离的思路）。
 */
export async function runReadToolAsync(
  sandbox: unknown, name: string, args: unknown, caps: unknown = {}, opts: { raw?: boolean } = {},
): Promise<string> {
  if (!ISOLATED_READ_TOOLS.has(name)) return runReadTool(sandbox, name, args, caps, opts);
  const timeout = readToolTimeoutMs();
  const worker = join(import.meta.dir, "../../../../../tools/read_tool_worker.ts");
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  try {
    proc = Bun.spawn({
      cmd: [process.execPath, worker],
      stdin: "pipe", stdout: "pipe", stderr: "pipe", env: process.env, cwd: ROOT,
    });
    try {
      const sink = proc.stdin;
      if (sink && typeof sink === "object") {
        sink.write(JSON.stringify({ sandbox, name, args, caps, opts }));
        await sink.end();
      }
    } catch { /* 子进程提前退出由下面统一报错 */ }
  } catch (e) {
    return `❌ 【工具错误】SPAWN_FAILED\n原因：无法启动只读工具隔离进程：${(e as Error).message ?? String(e)}`;
  }
  const outP = new Response(proc.stdout as ReadableStream<Uint8Array>).text().catch(() => "");
  const errP = new Response(proc.stderr as ReadableStream<Uint8Array>).text().catch(() => "");
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc?.kill(); } catch { /* 已退出 */ }
  }, timeout);
  let code = 0;
  try {
    code = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  const out = await outP;
  const err = await errP;
  if (timedOut) {
    return `❌ 【工具错误】TIMEOUT\n原因：只读工具 ${name} 执行超过 ${Math.round(timeout / 1000)}s，已终止子进程。`
      + "\n恢复：缩小搜索范围 / 简化正则后重试（主服务未阻塞）。";
  }
  try {
    const parsed = JSON.parse(out) as { ok?: boolean; text?: string; error?: string };
    if (parsed && parsed.ok && typeof parsed.text === "string") return parsed.text;
    if (parsed && parsed.ok === false) {
      return `❌ 【工具错误】TOOL_ERROR\n原因：${parsed.error || "只读工具执行失败"}`;
    }
  } catch { /* 非 JSON 输出按子进程异常处理 */ }
  const tail = String(err ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  return `❌ 【工具错误】TOOL_ERROR\n原因：只读工具隔离进程异常退出（code=${code}）${tail ? "：" + tail : ""}`;
}

export function runReadTool(sandbox: unknown, name: string, args: unknown, caps: unknown = {}, opts: { raw?: boolean } = {},
): string {
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Dict) : {};
  let text: string;
  try {
    if (name === "list_dir") text = listDir(sandbox, a, true).text;
    else if (name === "read_file") text = readFile(sandbox, a, true).text;
    else if (name === "read_files") text = readFiles(sandbox, a, true).text;
    else if (name === "search_files") text = searchFiles(sandbox, a).text;
    else if (name === "search_code") text = searchCode(sandbox, a).text;
    else if (name === "repo_map") text = repoMap(sandbox, a).text;
    else if (name === "find_symbol") text = findSymbol(sandbox, a).text;
    else if (name === "code_context") text = codeContext(sandbox, a).text;
    else if (name === "impact") text = impactTool(sandbox, a).text;
    else if (name === "list_steps") text = listStepsTool(sandbox, a, caps).text;
    else if (name === "undo_step") text = undoStep(sandbox, a, caps).text;
    else if (name === "redo_step") text = redoStep(sandbox, a, caps).text;
    else if (name === "recover_file") text = recoverFile(sandbox, a, caps).text;
    else if (name === "read_tool_result") text = readToolResultNotice().text;
    else {
      return toolError(NOT_FOUND,
        `未知工具：${name}（可用：list_dir、read_file、read_files、search_files、search_code、`
          + "repo_map、find_symbol、code_context、impact、list_steps、undo_step、redo_step、recover_file）", name, a,);
    }
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (e instanceof SandboxError) return toolError(SANDBOX_DENIED, msg, name, a);
    return toolError(TOOL_ERROR, "工具执行出错：" + msg, name, a);
  }
  const wrapped = wrapToolResult(text, name, a);
  return opts.raw ? wrapped : clipResult(wrapped);
}
/**
 * Computer Use 工具执行入口：桌面操作走异步后端，浏览器路径走外部命令桥。
 * 统一返回文本，异常转成可读错误（不向调用方抛）。
 */
export async function runComputerTool(sandbox: unknown, name: string, args: unknown, deps: ComputerDeps = {}, sid = "",
): Promise<string> {
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Dict) : {};
  const exec = async (): Promise<string> => {
    try {
      let text: string | Promise<string>;
      if (name === "computer_open") text = tComputerOpen(sandbox, a, true, deps);
      else if (name === "computer_see") text = tComputerSee(sandbox, a, true, deps);
      else if (name === "computer_act") text = tComputerAct(sandbox, a, true, deps);
      else if (name === "computer_read") text = tComputerRead(sandbox, a, true, deps);
      else if (name === "computer_shot") text = tComputerShot(sandbox, a, true, deps);
      else if (name === "computer_windows") text = tComputerWindows(sandbox, a, true, deps);
      else if (name === "computer_resize") text = tComputerResize(sandbox, a, true, deps);
      else if (name === "computer_tabs") text = tComputerTabs(sandbox, a, true, deps);
      else return toolError(NOT_FOUND, `未知的 Computer 工具：${name}`, name, a);
      return String(await text);
    } catch (e) {
      return "❌ Computer Use 出错：" + ((e as Error)?.message ?? String(e));
    }
  };
  // 桌面窗口有自己的后端，不经过浏览器会话锁
  const target = String(a["target"] ?? "").trim();
  if (name === "computer_windows" || target.startsWith("w")) return exec();
  try {
    return await withBrowser(sid, exec);
  } catch (e) {
    return "❌ Computer Use 出错：" + ((e as Error)?.message ?? String(e));
  }
}
/**
 * run_script：脚本化批量编排（Code Mode）。实际执行走 Python 子进程，
 * 这里只做参数收敛与结果收尾，失败一律转成可读文本。
 */
export async function runScriptTool(sandbox: unknown, args: unknown, opts: RunScriptOptions = {},
): Promise<[string, ScriptStats]> {
  try {
    const [text, stat] = await runScript(sandbox, args, opts);
    return [finalizeToolText(text, "run_script", args), stat];
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    return [
      `❌ run_script 执行失败：${msg}`,
      { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false }, ];
  }
}
/**
 * run_workflow_script：脚本里编排工具调用 / DAG 工作流 / 子代理（对齐 Python）。
 * 与实际执行相关的细节留在 exec.runWorkflowScript，这里只做结果收尾。
 */
export async function runWorkflowScriptTool(sandbox: unknown, args: unknown, opts: RunWorkflowScriptOptions = {},
): Promise<[string, WorkflowScriptStats]> {
  try {
    const [text, stat] = await runWorkflowScript(sandbox, args, opts);
    return [finalizeToolText(text, "run_workflow_script", args), stat];
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    return [
      `❌ run_workflow_script 执行失败：${msg}`,
      {
        calls: 0, workflows: 0, agents: 0, seconds: 0, aborted: false, exit_code: 0, ok: false,
      }, ];
  }
}
export function toolResultOk(text: unknown, name = ""): boolean {
  const t = String(text ?? "").replace(/^\s+/, "");
  if (t.startsWith("❌")) return false;
  // run_command 还要看真实退出码（退出码 1 的步骤不能显示成成功）
  if (name === "run_command") {
    const m = /退出码：(-?\d+)/.exec(t);
    if (m) {
      const n = Number(m[1]);
      return Number.isFinite(n) ? n === 0 : true;
    }
  }
  return !isError(text);
}
/** 写类工具的统一收尾：失败补协议、超长按配置截断（与 runReadTool 一致）。 */
export function finalizeToolText(text: unknown, name: string, args: unknown, opts: { raw?: boolean } = {},): string {
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Dict) : {};
  const wrapped = wrapToolResult(text, name, a);
  // raw：主循环要先按原文落盘再截断（spill 不能吃二手内容），其它调用方按 tool_result_max 截断
  return opts.raw ? wrapped : clipResult(wrapped);
}

/**
 * 只读工具执行入口：对齐 app/agent/dispatch.py 的 run_tool 对 list_dir / read_file 的分支。
 *
 * 读类工具一律允许沙箱外绝对路径（allow_outside=True）；异常转稳定错误码后回灌。
 */
import { clipText } from "../textclip.ts";
import {
  codeContext, findSymbol, impactTool, listDir, listStepsTool, readFile, readFiles,
  readToolResultNotice, recoverFile, redoStep, repoMap, searchCode, searchFiles, undoStep,
} from "./files.ts";
import {
  tComputerAct, tComputerOpen, tComputerRead, tComputerResize, tComputerSee, tComputerShot,
  tComputerTabs, tComputerWindows,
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

const MAX_RESULT_CHARS = 20000;

/** MCP 元工具（不依赖沙箱，与具体 server 无关）。 */
const MCP_META_TOOLS = new Set([
  "mcp_list_servers", "mcp_list_tools", "mcp_list_resources", "mcp_read_resource",
]);

/** 是不是 MCP 工具：元工具，或 `mcp__<server>__<tool>` 暴露名。 */
export function isMcpTool(name: unknown): boolean {
  const n = String(name ?? "").trim().toLowerCase();
  return n.startsWith("mcp__") || MCP_META_TOOLS.has(n);
}

/**
 * 执行 MCP 工具：元工具走本地实现，具体工具转发给 server。
 * 失败一律转成可读文本（❌ 开头并经协议包装），不向调用方抛异常。
 */
export async function runMcpTool(name: string, args: unknown): Promise<string> {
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
  text = clipText(wrapToolResult(text, name, a), MAX_RESULT_CHARS, "\n…（结果过长已截断）");
  return text;
}

export function runReadTool(
  sandbox: unknown,
  name: string,
  args: unknown,
  caps: unknown = {},
  opts: { raw?: boolean } = {},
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
      return toolError(
        NOT_FOUND,
        `未知工具：${name}（可用：list_dir、read_file、read_files、search_files、search_code、`
          + "repo_map、find_symbol、code_context、impact、list_steps、undo_step、redo_step、recover_file）",
        name,
        a,
      );
    }
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (e instanceof SandboxError) return toolError(SANDBOX_DENIED, msg, name, a);
    return toolError(TOOL_ERROR, "工具执行出错：" + msg, name, a);
  }
  const wrapped = wrapToolResult(text, name, a);
  return opts.raw
    ? wrapped
    : clipText(wrapped, MAX_RESULT_CHARS, "\n…（结果过长已截断）");
}

/**
 * Computer Use 工具执行入口：桌面操作走异步后端，浏览器路径走外部命令桥。
 * 统一返回文本，异常转成可读错误（不向调用方抛）。
 */
export async function runComputerTool(
  sandbox: unknown,
  name: string,
  args: unknown,
  deps: ComputerDeps = {},
  sid = "",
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
export async function runScriptTool(
  sandbox: unknown,
  args: unknown,
  opts: RunScriptOptions = {},
): Promise<[string, ScriptStats]> {
  try {
    const [text, stat] = await runScript(sandbox, args, opts);
    return [finalizeToolText(text, "run_script", args), stat];
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    return [
      `❌ run_script 执行失败：${msg}`,
      { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false },
    ];
  }
}

/**
 * run_workflow_script：脚本里编排工具调用 / DAG 工作流 / 子代理（对齐 Python）。
 * 与实际执行相关的细节留在 exec.runWorkflowScript，这里只做结果收尾。
 */
export async function runWorkflowScriptTool(
  sandbox: unknown,
  args: unknown,
  opts: RunWorkflowScriptOptions = {},
): Promise<[string, WorkflowScriptStats]> {
  try {
    const [text, stat] = await runWorkflowScript(sandbox, args, opts);
    return [finalizeToolText(text, "run_workflow_script", args), stat];
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    return [
      `❌ run_workflow_script 执行失败：${msg}`,
      {
        calls: 0, workflows: 0, agents: 0, seconds: 0,
        aborted: false, exit_code: 0, ok: false,
      },
    ];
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

/** 写类工具的统一收尾：失败补协议、超长截断（与 runReadTool 一致）。 */
export function finalizeToolText(
  text: unknown, name: string, args: unknown, opts: { raw?: boolean } = {},
): string {
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Dict) : {};
  const wrapped = wrapToolResult(text, name, a);
  // raw：主循环要先按原文落盘再截断（spill 不能吃二手内容），其它调用方仍按 20k 截断
  return opts.raw
    ? wrapped
    : clipText(wrapped, MAX_RESULT_CHARS, "\n…（结果过长已截断）");
}

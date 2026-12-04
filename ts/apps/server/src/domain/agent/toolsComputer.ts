/**
 * Computer Use 工具（对齐 app/agent/tools_computer.py 与 app/computer/__init__.py 的 dispatch）。
 *
 * 路由规则与 Python 一致：
 * - computer_windows 或 target 以 w 开头（w1 / w2 …）→ 走已迁移的桌面后端
 *   `domain/computer/desktop.ts`（UIA 快照 / 动作 / 读取 / 截图）；
 * - 其余（浏览器页面）→ 走 `domain/computer/index.ts` 的 TS 实现；
 *   配置了 GM_COMPUTER_CMD 时仍优先用外部命令桥（保留旧兜底）。
 *
 * 返回类型是 `string | Promise<string>`：桌面路径本来就是异步的；外部命令桥沿用
 * spawnSync（测试也按同步断言）。调用方统一 `await` 即可，两种返回都能处理。
 *
 * 外部命令协议（仅浏览器兜底）：
 * - 参数：工具名；judge 预判用 ["judge"]；
 * - stdin：一行 JSON 负载；
 * - stdout：一行 JSON（工具 -> {text}；judge -> {decision, reason, host}）。
 */
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as desktop from "../computer/desktop.ts";
import * as computer from "../computer/index.ts";
import * as trace from "../computer/trace.ts";
import { cleanSandbox } from "../agent.ts";

type Dict = Record<string, unknown>;

/** 工具结果：桌面路径返回 Promise，外部命令桥同步返回。 */
export type ComputerText = string | Promise<string>;

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (cmd: string, args: string[], input: string) => CommandResult;

/** 异步命令执行器：审批预判用，不阻塞事件循环。 */
export type AsyncCommandRunner = (
  cmd: string, args: string[], input: string,
) => Promise<CommandResult>;

export interface ComputerDeps {
  /** 外部控制命令；缺省读环境变量 GM_COMPUTER_CMD。 */
  command?: string;
  /** 可替换的命令执行器（测试注入）。 */
  runner?: CommandRunner;
}

export interface AsyncComputerDeps extends ComputerDeps {
  /** 可替换的异步命令执行器（测试注入）。 */
  asyncRunner?: AsyncCommandRunner;
}

export const COMPUTER_CMD_ENV = "GM_COMPUTER_CMD";

export const spawnCommandRunner: CommandRunner = (cmd, args, input) => {
  const res = spawnSync(cmd, args, {
    input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
    error: res.error as Error | undefined,
  };
};

/** 异步执行器：stdin 写一行 JSON，采集一行 JSON；超时按失败处理。 */
export const spawnCommandRunnerAsync: AsyncCommandRunner = (cmd, args, input) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      finish({ status: null, stdout: "", stderr: "", error: e as Error });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 进程已退出 */
      }
      finish({
        status: -1, stdout, stderr,
        error: new Error("judge 命令超时"),
      });
    }, 60000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (e) => {
      clearTimeout(timer);
      finish({ status: null, stdout, stderr, error: e });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ status: code, stdout, stderr });
    });
    try {
      child.stdin?.end(input);
    } catch {
      /* 管道已关闭 */
    }
  });

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function intOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 外部控制命令的参数（工具名；负载走 stdin）。 */
export function computerArgs(name: string): string[] {
  return [name];
}

function invokeComputer(
  name: string, payload: Dict, deps: ComputerDeps,
): Dict {
  const cmd = String(deps.command || process.env[COMPUTER_CMD_ENV] || "").trim();
  if (!cmd) {
    throw new Error(`TS 版浏览器 Computer Use 尚未迁移；请设置 ${COMPUTER_CMD_ENV}`);
  }
  const runner = deps.runner ?? spawnCommandRunner;
  const res = runner(cmd, computerArgs(name), JSON.stringify(payload));
  if (res.error) throw new Error(res.error.message);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || `命令退出码 ${res.status ?? -1}`).trim();
    throw new Error(detail.slice(0, 300));
  }
  const text = (res.stdout || "").trim();
  if (!text) return {};
  try {
    const data: unknown = JSON.parse(text);
    return isDict(data) ? data : {};
  } catch {
    throw new Error("控制命令没有返回合法 JSON");
  }
}

function failText(e: unknown): string {
  return "❌ Computer Use 出错：" + ((e as Error)?.message ?? String(e));
}

/** 桌面后端返回 Promise；异常统一转成可读文本，不向上抛。 */
function guardText(p: Promise<string>): Promise<string> {
  return p.catch(failText);
}

/** 桌面窗口编号：只有 w1 / w2 … 这种 target 才走桌面后端。 */
function isDesktopTarget(name: string, args: Dict): boolean {
  if (name === "computer_windows") return true;
  return String(args["target"] ?? "").trim().startsWith("w");
}

/** 桌面后端分发（UIA）：listWindows / snapshot / act / readWindow / readValue / shot。 */
function dispatchDesktop(name: string, root: unknown, a: Dict): ComputerText {
  const target = String(a["target"] ?? "").trim();
  switch (name) {
    case "computer_windows":
      return guardText(desktop.listWindows());
    case "computer_see": {
      const start = a["start"] === undefined || a["start"] === null ? 0 : intOr(a["start"], 0);
      const limit = a["limit"] === undefined || a["limit"] === null ? 30 : intOr(a["limit"], 30);
      return guardText(desktop.snapshot(target, start, limit));
    }
    case "computer_act":
      return guardText(desktop.act(
        target,
        a["action"],
        a["ref"] ?? null,
        String(a["value"] ?? ""),
        Boolean(a["clear"]),
        a["x"] ?? null,
        a["y"] ?? null,
      ));
    case "computer_read": {
      const kind = String(a["kind"] ?? "console").trim().toLowerCase();
      if (kind === "window") return guardText(desktop.readWindow(target));
      if (kind === "value") return guardText(desktop.readValue(target, a["ref"]));
      if (kind === "trace") return trace.recent(12);
      return `❌ 桌面窗口只支持 kind=window / value / trace（当前：${kind}）`;
    }
    case "computer_shot":
      return guardText(desktop.shot(target, String(root ?? "")));
    default:
      return `❌ 桌面窗口不支持这个工具：${name}`;
  }
}

/** 外部控制命令是否配置（配置后优先走旧桥，保持兼容）。 */
function externalCommand(deps: ComputerDeps): string {
  return String(deps.command || process.env[COMPUTER_CMD_ENV] || "").trim();
}

/**
 * 浏览器路径：默认走 TS 模块 `domain/computer`；
 * 配置了 GM_COMPUTER_CMD 时仍用外部命令桥（同步，保留旧兜底）。
 */
function dispatchBridge(name: string, root: unknown, a: Dict, deps: ComputerDeps): ComputerText {
  const sandbox = cleanSandbox(root);
  if (!externalCommand(deps)) return computer.dispatch(name, a, sandbox);
  try {
    const data = invokeComputer(name, { args: a, sandbox }, deps);
    return String(data["text"] ?? "");
  } catch (e) {
    return failText(e);
  }
}

function dispatchComputer(
  name: string, root: unknown, args: unknown, deps: ComputerDeps,
): ComputerText {
  const a = isDict(args) ? args : {};
  if (isDesktopTarget(name, a)) return dispatchDesktop(name, root, a);
  return dispatchBridge(name, root, a, deps);
}

// ---------------------------------------------------------------- 六个工具

export function tComputerOpen(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_open", root, args, deps);
}

export function tComputerSee(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_see", root, args, deps);
}

export function tComputerAct(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_act", root, args, deps);
}

export function tComputerRead(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_read", root, args, deps);
}

export function tComputerShot(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_shot", root, args, deps);
}

export function tComputerWindows(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_windows", root, args, deps);
}

export function tComputerResize(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_resize", root, args, deps);
}

export function tComputerTabs(
  root: unknown, args: unknown, _allowOutside = false, deps: ComputerDeps = {},
): ComputerText {
  return dispatchComputer("computer_tabs", root, args, deps);
}

/** Computer Use 的动作摘要（审批卡与工具卡共用）。 */
export function computerToolText(name: string, args: unknown): string {
  const a = isDict(args) ? args : {};
  if (name === "computer_open") return "打开网页：" + (a["url"] || "（未指定）");
  if (name === "computer_see") return "查看页面元素";
  if (name === "computer_act") {
    const act = a["action"] || "?";
    const ref = a["ref"];
    const val = a["value"];
    let pos = "";
    if (a["x"] !== null && a["x"] !== undefined
      && a["y"] !== null && a["y"] !== undefined) {
      pos = ` (${a["x"]},${a["y"]})`;
    }
    let tail = "";
    if (act === "type") tail = ` 输入 ${String(val ?? "").length} 字`;
    else if (act === "press") tail = " 按键 " + (val || "Enter");
    else if (act === "scroll") tail = " " + (val || 600) + " 像素";
    return `操作页面：${act}${ref ? ` [${ref}]` : ""}${pos}${tail}`;
  }
  if (name === "computer_read") return "读取页面：" + (a["kind"] || "console");
  if (name === "computer_shot") return "截图并让视觉模型描述当前页面";
  if (name === "computer_windows") return "列出可操作的桌面窗口";
  if (name === "computer_resize") {
    if (a["reset"]) return "恢复浏览器视口";
    return `设置浏览器视口：${a["width"] ?? "?"}×${a["height"] ?? "?"}`;
  }
  if (name === "computer_tabs") return "浏览器标签页：" + (a["action"] || "list");
  return name;
}

/**
 * Computer Use 的审批预判：站点授权 / 危险动作。
 *
 * 返回 [decision, reason, host]。拿不准时按「问一下」处理，不放行。
 * 桌面窗口（computer_windows / target=w*）直接复用 desktop.judge；
 * 浏览器路径仍走外部命令桥；没有配置桥时按「问一下」处理。
 */
export function judgeComputer(
  name: string,
  args: unknown,
  sandbox: unknown = "",
  unrestricted = false,
  deps: ComputerDeps = {},
): [string, string, string] {
  const a = isDict(args) ? args : {};
  if (isDesktopTarget(name, a)) {
    const [decision, why] = desktop.judge(name, a, unrestricted);
    return [decision, why, ""];
  }
  // 没有外部控制命令时，浏览器审批仍按「无法判定 → 问一下」处理：
  // api/chat.ts 的调用点要求同步返回，这里不引入异步快照查询。
  if (!externalCommand(deps)) {
    try {
      const [decision, why, host] = computer.judge(
        name, a, cleanSandbox(sandbox), Boolean(unrestricted),
      );
      // 硬拒绝（内置禁区 / 本项目界面 / 禁止站点）直接拦下，其余按「问一下」。
      if (decision === "deny" && why !== "Computer Use 未开启") {
        return ["deny", why, host];
      }
      return ["ask", `无法判定这次页面操作的风险：${why || "请先确认站点授权"}`, host];
    } catch (e) {
      return ["ask", `无法判定这次页面操作的风险：${(e as Error).message ?? e}`, ""];
    }
  }
  try {
    const data = invokeComputer("judge", {
      name,
      args: a,
      sandbox: cleanSandbox(sandbox),
      unrestricted: Boolean(unrestricted),
    }, deps);
    return [
      String(data["decision"] ?? "ask"),
      String(data["reason"] ?? ""),
      String(data["host"] ?? ""),
    ];
  } catch (e) {
    return ["ask", `无法判定这次页面操作的风险：${(e as Error).message ?? e}`, ""];
  }
}

/**
 * 可 await 的 Computer Use 审批预判（与 `judgeComputer` 同口径）。
 *
 * 与同步版的关键差异：
 * - 浏览器路径没有外部命令时，直接用进程内 policy 判定（白名单站点 / 内置禁区
 *   能给出 allow / deny），不再一律回退「问一下」；
 * - 配置了外部命令时用异步 spawn 调 `<cmd> judge`，不阻塞事件循环；
 * - 任何异常 / 超时 / 输出不合规都保持「问一下」，不放行。
 */
export async function judgeComputerAsync(
  name: string,
  args: unknown,
  sandbox: unknown = "",
  unrestricted = false,
  deps: AsyncComputerDeps = {},
): Promise<[string, string, string]> {
  const a = isDict(args) ? args : {};
  if (isDesktopTarget(name, a)) {
    const [decision, why] = desktop.judge(name, a, unrestricted);
    return [decision, why, ""];
  }
  if (!externalCommand(deps)) {
    try {
      return computer.judge(name, a, cleanSandbox(sandbox), Boolean(unrestricted));
    } catch (e) {
      return ["ask", `无法判定这次页面操作的风险：${(e as Error).message ?? e}`, ""];
    }
  }
  try {
    const runner = deps.asyncRunner ?? spawnCommandRunnerAsync;
    const res = await runner(externalCommand(deps), computerArgs("judge"), JSON.stringify({
      name,
      args: a,
      sandbox: cleanSandbox(sandbox),
      unrestricted: Boolean(unrestricted),
    }));
    if (res.error) throw res.error;
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || `命令退出码 ${res.status ?? -1}`).trim();
      throw new Error(detail.slice(0, 300));
    }
    const text = (res.stdout || "").trim();
    if (!text) return ["ask", "无法判定这次页面操作的风险：judge 没有返回内容", ""];
    const data: unknown = JSON.parse(text);
    if (!isDict(data)) {
      return ["ask", "无法判定这次页面操作的风险：judge 返回的不是对象", ""];
    }
    const decision = String(data["decision"] ?? "ask");
    if (decision !== "allow" && decision !== "deny" && decision !== "ask") {
      return ["ask", "无法判定这次页面操作的风险：judge 返回了未知决策", ""];
    }
    return [decision, String(data["reason"] ?? ""), String(data["host"] ?? "")];
  } catch (e) {
    return ["ask", `无法判定这次页面操作的风险：${(e as Error).message ?? e}`, ""];
  }
}

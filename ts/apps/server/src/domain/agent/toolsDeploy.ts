/**
 * deploy_site：把沙箱里的静态网页发布到内置静态服务器（本机 + 局域网），
 * 对齐 app/agent/tools_deploy.py 的参数、文案与审批语义。
 *
 * 默认走内置服务（domain/deploy.ts）；配置了 GM_DEPLOY_CMD 时改走外部命令桥：
 * - 参数：动作名（list / stop / publish）；
 * - stdin：一行 JSON 负载；
 * - stdout：一行 JSON 结果（list -> {sites: [...]}；stop -> {ok,id,error}；
 *   publish -> {site: {...}}）。
 * runner 可注入，测试只检查命令拼装，不会真的发布。
 */
import { statSync } from "node:fs";
import { listSites, publishSite, stopSite } from "../deploy.ts";
import { runProcess } from "../processRunner.ts";
import { relPath, resolvePath, SandboxError } from "./sandbox.ts";

type Dict = Record<string, unknown>;

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (
  cmd: string, args: string[], input: string,
) => CommandResult | Promise<CommandResult>;

export interface DeployDeps {
  /** 外部发布命令；缺省读环境变量 GM_DEPLOY_CMD。 */
  command?: string;
  /** 可替换的命令执行器（测试注入）。 */
  runner?: CommandRunner;
}

export const DEPLOY_CMD_ENV = "GM_DEPLOY_CMD";

export const spawnCommandRunnerAsync: CommandRunner = async (cmd, args, input) => {
  const res = await runProcess(cmd, args, {
    input, timeoutMs: 120_000, maxBytes: 16 * 1024 * 1024,
  });
  return {
    status: res.code,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
    error: res.error
      ? new Error(res.timedOut ? `发布命令超时（120s）` : res.error)
      : undefined,
  };
};

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function intOr(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 外部发布命令的参数（动作名；负载走 stdin）。 */
export function deployArgs(action: string): string[] {
  return [action];
}

async function invokeDeploy(action: string, payload: Dict, deps: DeployDeps): Promise<Dict> {
  const cmd = String(deps.command || process.env[DEPLOY_CMD_ENV] || "").trim();
  if (!cmd) {
    // 没配外部命令：用内置静态发布服务（与 Python 3.5.2 行为一致）。
    if (action === "list") return { sites: listSites() };
    if (action === "stop") return stopSite(payload["site_id"]);
    return {
      site: publishSite(
        String(payload["path"] ?? ""), String(payload["name"] ?? ""),
        Number(payload["port"] ?? 0) || 0, String(payload["source_label"] ?? ""),
      ),
    };
  }
  const runner = deps.runner ?? spawnCommandRunnerAsync;
  const res = await runner(cmd, deployArgs(action), JSON.stringify(payload));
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
    throw new Error("发布命令没有返回合法 JSON");
  }
}

/** deploy_site 实现。返回给模型的文本（错误以 ❌ 开头）。 */
export async function tDeploySite(
  root: unknown, args: unknown, deps: DeployDeps = {},
): Promise<string> {
  const a = isDict(args) ? args : {};
  const action = String(a["action"] ?? "publish").trim().toLowerCase();

  if (action === "list" || action === "ls" || action === "status") {
    let data: Dict;
    try {
      data = await invokeDeploy("list", {}, deps);
    } catch (e) {
      return "❌ " + ((e as Error).message ?? e);
    }
    const rows = Array.isArray(data["sites"]) ? (data["sites"] as Dict[]) : [];
    if (!rows.length) {
      return "还没有发布过站点。用 deploy_site(path=...) 发布一个静态目录。";
    }
    const lines = ["已发布站点："];
    for (const s of rows) {
      const name = s["name"] || s["id"];
      lines.push(`- ${name}（id=${s["id"]}）${s["running"] ? "运行中 " : "已停止 "}`
        + `${s["url"] || ""}`
        + (s["lan_url"] ? `  局域网：${s["lan_url"]}` : ""));
    }
    return lines.join("\n");
  }

  if (action === "stop" || action === "close" || action === "cancel") {
    const sid = String(a["site_id"] ?? a["name"] ?? "").trim();
    if (!sid) return "❌ stop 需要 site_id（可先用 action=list 查看）。";
    let r: Dict;
    try {
      r = await invokeDeploy("stop", { site_id: sid }, deps);
    } catch (e) {
      return "❌ " + ((e as Error).message ?? e);
    }
    return r["ok"] ? `已停止站点：${r["id"]}` : "❌ " + String(r["error"] || "停止失败");
  }

  const path = String(a["path"] ?? ".").trim() || ".";
  let src: string;
  try {
    src = resolvePath(root, path, false, true);
  } catch (e) {
    if (e instanceof SandboxError) return "❌ " + e.message;
    return "❌ " + ((e as Error).message ?? e);
  }
  let isDir = false;
  try {
    isDir = statSync(src).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return "❌ path 必须是目录（静态站点的根，里面要有 index.html）：" + path;
  }

  let site: Dict;
  try {
    const rel = root ? (relPath(root, src) || ".") : src;
    const data = await invokeDeploy("publish", {
      path: src,
      name: String(a["name"] ?? ""),
      port: intOr(a["port"], 0),
      source_label: rel,
    }, deps);
    site = isDict(data["site"]) ? data["site"] : {};
  } catch (e) {
    return "❌ 发布失败：" + ((e as Error).message ?? e);
  }

  const lines = [
    `已发布「${site["name"] || site["id"]}」到本机静态服务器`
      + "（只含发布文件，隐藏文件 / .git / node_modules 已跳过）：",
    `- 本机：${site["url"]}`,
  ];
  if (site["lan_url"]) {
    lines.push(`- 局域网（手机连同一个 Wi-Fi 可访问）：${site["lan_url"]}`);
  }
  if (!site["has_index"]) {
    lines.push("提示：目录里没有 index.html，根路径会 404，需要直接访问具体文件名。");
  }
  lines.push(`站点 id：${site["id"]}；文件 ${intOr(site["files"], 0)} 个 / `
    + `${(intOr(site["bytes"], 0) / 1024).toFixed(1)} KB；重新发布会原地更新这个站点。`);
  lines.push("仅本机与局域网可见，没有上传到任何外部平台。");
  // 前端识别这个标记后自动打开预览面板（与 open_preview 同一机制）
  lines.push("GM_PREVIEW_URL:" + site["url"]);
  return lines.join("\n");
}

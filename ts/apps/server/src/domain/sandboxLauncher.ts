/**
 * AppContainer 启动器（对齐 app/sandbox_launcher.py）。
 *
 * 由主进程用「最小环境」启动，本进程再把命令放进受控容器执行：环境继承自本进程
 * （已被主进程清理），因此 API key 不会进入沙箱子进程；输出直接写 stdout。
 *
 * TS 侧没有 Windows AppContainer 的创建逻辑（容器由外部启动方准备），这里只负责
 * 解码载荷并按最小环境执行命令；runDirect 可注入，测试不会真的起子进程。
 */
import { spawn } from "node:child_process";

type Dict = Record<string, unknown>;

export interface LauncherPayload {
  argv: string[];
  shell_cmd: string;
  cwd: string;
  network: boolean;
}

export type RunDirect = (payload: LauncherPayload) => number | Promise<number>;

export interface LauncherDeps {
  runDirect?: RunDirect;
  /** 启动失败时的错误输出（默认 process.stderr.write）。 */
  stderr?: (text: string) => void;
}

/** 解码 base64(JSON) 载荷；非法载荷返回 null。 */
export function decodePayload(raw: string | undefined): LauncherPayload | null {
  if (!raw) return null;
  let data: Dict;
  try {
    data = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Dict;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const argv = Array.isArray(data["argv"]) ? data["argv"].map((x) => String(x)) : [];
  return {
    argv,
    shell_cmd: String(data["shell_cmd"] ?? ""),
    cwd: String(data["cwd"] ?? ""),
    // Python: bool(payload.get("network", True))——缺省为 true
    network: data["network"] === undefined ? true : Boolean(data["network"]),
  };
}

/** 默认执行器：用 spawn 直接跑命令，stdout/stderr 继承父进程。 */
export const defaultRunDirect: RunDirect = (payload) => new Promise<number>((resolve) => {
  const shellCmd = payload.shell_cmd;
  const argv = payload.argv;
  const cmd = shellCmd || argv[0] || "";
  if (!cmd) {
    resolve(1);
    return;
  }
  const args = shellCmd ? [] : argv.slice(1);
  const child = spawn(cmd, args, {
    cwd: payload.cwd || undefined,
    shell: Boolean(shellCmd),
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", () => resolve(1));
  child.on("close", (code) => resolve(code ?? 1));
});

/** 进程入口：没有参数返回 2；载荷非法 / 启动失败返回 3。 */
export async function main(argv: string[], deps: LauncherDeps = {}): Promise<number> {
  if (argv.length < 2) return 2;
  const writeErr = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  try {
    const payload = decodePayload(argv[1]);
    if (!payload) throw new Error("载荷不是合法的 base64(JSON)");
    const run = deps.runDirect ?? defaultRunDirect;
    return await run(payload);
  } catch (e) {
    // 启动失败也要让主进程看到原因
    writeErr(`[sandbox-launcher] ${(e as Error).message ?? e}\n`);
    return 3;
  }
}

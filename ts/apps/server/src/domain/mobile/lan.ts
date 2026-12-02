/**
 * 局域网地址探测与 Windows 防火墙入站规则（对齐 app/mobile/lan.py）。
 */
import { networkInterfaces } from "node:os";
import type { Dict } from "./types.ts";

export const RULE_NAME = "Galgame Monster Mobile";
const IS_WIN = process.platform === "win32";

function usable(ip: string): boolean {
  const parts = String(ip ?? "").split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if ([0, 127].includes(a) || a >= 224) return false;
  if (a === 169 && b === 254) return false; // 链路本地（没拿到 DHCP）
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT / Tailscale
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function rank(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  return 2;
}

/** 按可用性排序的局域网地址列表（首选在前）。 */
export function candidateIps(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rows of Object.values(networkInterfaces())) {
    for (const info of rows ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      const ip = String(info.address ?? "").trim();
      if (!ip || seen.has(ip) || !usable(ip)) continue;
      seen.add(ip);
      out.push(ip);
    }
  }
  return out.sort((a, b) => rank(a) - rank(b));
}

export function lanIp(): string {
  return candidateIps()[0] ?? "";
}

let adminCache: boolean | null = null;

export function isAdmin(): boolean {
  if (!IS_WIN) return false;
  if (adminCache !== null) return adminCache;
  try {
    const proc = Bun.spawnSync([
      "powershell", "-NoProfile", "-NonInteractive", "-Command",
      "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent())"
      + ".IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    ], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    adminCache = new TextDecoder().decode(proc.stdout).trim().toLowerCase() === "true";
  } catch {
    adminCache = false;
  }
  return adminCache;
}

function netsh(args: string[], timeout = 20): [number, string] {
  try {
    const proc = Bun.spawnSync(["netsh", ...args], {
      stdout: "pipe", stderr: "pipe", timeout: timeout * 1000,
    });
    const out = new TextDecoder().decode(proc.stdout)
      + new TextDecoder().decode(proc.stderr);
    return [proc.exitCode ?? 1, out];
  } catch (e) {
    return [1, (e as Error).message];
  }
}

export function firewallStatus(): Dict {
  if (!IS_WIN) return { supported: false, present: false };
  const [code] = netsh(["advfirewall", "firewall", "show", "rule", "name=" + RULE_NAME]);
  return { supported: true, present: code === 0 };
}

/** 入站规则命令：只放行本子网（localsubnet），专用/公用网络都生效。 */
export function ruleCommand(port: number): string {
  return 'netsh advfirewall firewall add rule name="' + RULE_NAME + '" dir=in action=allow '
    + `protocol=TCP localport=${Math.trunc(port)} profile=private,public remoteip=localsubnet`;
}

/** 用户主动点按钮时，用一次 UAC 提权执行命令（拒绝/失败返回 False）。 */
function elevated(cmd: string, timeout = 180): boolean {
  const args = cmd.toLowerCase().startsWith("netsh ") ? cmd.slice(6) : cmd;
  const ps = "Start-Process -FilePath 'netsh' -Verb RunAs -WindowStyle Hidden "
    + `-ArgumentList '${args.replace(/'/g, "''")}' -Wait`;
  try {
    const proc = Bun.spawnSync(["powershell", "-NoProfile", "-Command", ps], {
      stdout: "pipe", stderr: "pipe", timeout: timeout * 1000,
    });
    return (proc.exitCode ?? 1) === 0;
  } catch {
    return false;
  }
}

/** 添加（或更新）TCP 入站规则：只允许同一子网访问该端口。 */
export function ensureFirewall(port: number): Dict {
  if (!IS_WIN) {
    return { ok: true, supported: false, message: "非 Windows，无需防火墙规则" };
  }
  const cmd = ruleCommand(port);
  if (!isAdmin()) {
    // 自动化 / 无交互环境：不弹 UAC，也不空等轮询（测试用）
    if (process.env.GM_MOBILE_NO_ELEVATE === "1") {
      return {
        ok: false, supported: true, admin: false, command: cmd,
        message: "自动化环境已跳过防火墙提权",
      };
    }
    elevated(cmd);
    for (let i = 0; i < 20; i += 1) {
      if (firewallStatus()["present"]) break;
      Bun.sleepSync(250);
    }
    const ok = Boolean(firewallStatus()["present"]);
    return {
      ok, supported: true, admin: false, command: cmd,
      message: ok ? "" : "没有添加上规则（UAC 被取消或失败）。可手动以管理员身份运行：\n" + cmd,
    };
  }
  netsh(["advfirewall", "firewall", "delete", "rule", "name=" + RULE_NAME]);
  const [code, out] = netsh([
    "advfirewall", "firewall", "add", "rule", "name=" + RULE_NAME,
    "dir=in", "action=allow", "protocol=TCP",
    `localport=${Math.trunc(port)}`, "profile=private,public",
    "remoteip=localsubnet",
  ]);
  return {
    ok: code === 0, supported: true, admin: true,
    message: code === 0 ? "" : out.trim().slice(0, 300),
  };
}

export function removeFirewall(): boolean {
  if (!IS_WIN || !isAdmin()) return false;
  const [code] = netsh(["advfirewall", "firewall", "delete", "rule", "name=" + RULE_NAME]);
  return code === 0;
}

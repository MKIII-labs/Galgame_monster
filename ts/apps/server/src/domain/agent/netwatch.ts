/**
 * 命令外联审计（对齐 app/netwatch.py）：
 * 记录一条命令（含子进程）访问了哪些**非回环**的 TCP 远端地址。
 *
 * 定位是观察，不是拦截：不改变命令怎么跑、不需要管理员权限；
 * 采集失败一律静默返回空，不能因为审计把命令本身搞挂。
 * 只有 Windows 有采集实现（PowerShell 轮询进程树 + Get-NetTCPConnection）。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export interface Conn {
  exe: string;
  ip: string;
  port: number;
}

const POLL_MS = 700;
const LIMIT = 6;

const PS_SCRIPT = (rootPid: number): string => [
  `$root = [int]${rootPid}`,
  "$seen = @{}",
  "while ($true) {",
  "  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId,Name",
  "  $ids = New-Object 'System.Collections.Generic.HashSet[int]'",
  "  [void]$ids.Add($root)",
  "  $changed = $true",
  "  while ($changed) {",
  "    $changed = $false",
  "    foreach ($p in $procs) {",
  "      if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {",
  "        [void]$ids.Add([int]$p.ProcessId)",
  "        $changed = $true",
  "      }",
  "    }",
  "  }",
  "  foreach ($c in (Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue)) {",
  "    if (-not $ids.Contains([int]$c.OwningProcess)) { continue }",
  "    $ip = [string]$c.RemoteAddress",
  "    if ($ip.StartsWith('127.') -or $ip -eq '::1' -or $ip -eq '0.0.0.0' -or $ip -eq '::' -or $ip.StartsWith('fe80:') -or $ip.StartsWith('169.254.')) { continue }",
  "    $name = ''",
  "    foreach ($p in $procs) { if ($p.ProcessId -eq $c.OwningProcess) { $name = [string]$p.Name; break } }",
  "    [Console]::Out.WriteLine($name + [char]9 + $ip + [char]9 + $c.RemotePort)",
  "    [Console]::Out.Flush()",
  "  }",
  `  Start-Sleep -Milliseconds ${POLL_MS}`,
  "}",
].join("\n");

/** 一条命令的外联观察器；start 后异步采样，stop 返回去重后的连接列表。 */
export class NetWatcher {
  private child: ChildProcess | null = null;
  private readonly seen = new Map<string, Conn>();
  private buf = "";

  constructor(private readonly rootPid: number) {}

  start(): this {
    if (process.platform !== "win32" || !this.rootPid) return this;
    try {
      this.child = spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-Command", PS_SCRIPT(this.rootPid),
      ], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      this.child = null;
      return this;
    }
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("error", () => {
      this.child = null;
    });
    return this;
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop() ?? "";
    for (const line of lines) {
      const parts = line.trim().split("\t");
      if (parts.length < 3) continue;
      const exe = parts[0];
      const ip = parts[1];
      const port = Number.parseInt(parts[2], 10);
      if (!ip || !Number.isFinite(port) || port <= 0) continue;
      this.seen.set(`${ip}:${port}`, { exe, ip, port });
    }
  }

  /** 停止采样并返回去重结果（失败返回空数组）。 */
  stop(): Conn[] {
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
    }
    return [...this.seen.values()].sort((a, b) => `${a.ip}:${a.port}`.localeCompare(`${b.ip}:${b.port}`));
  }
}

/** 把连接列表压成一行；没有发现时返回空串（不打扰正常命令）。 */
export function summary(items: Conn[], limit = LIMIT): string {
  const rows = Array.isArray(items) ? items : [];
  if (!rows.length) return "";
  const parts = rows.slice(0, limit).map((it) => {
    const who = it.exe ? `（${it.exe}）` : "";
    return `${it.ip}:${it.port}${who}`;
  });
  const tail = rows.length <= limit ? "" : ` 等 ${rows.length} 个`;
  return `外部连接 ${rows.length} 个：${parts.join("、")}${tail}`;
}

/**
 * 系统文件夹选择框（对齐 app/agent/plan.py 的 pick_directory）。
 *
 * 同一时刻只允许一个窗口：前端有「手动点 📁」与「开启 Agent 自动弹窗」两条路径，
 * 叠加会叠出多个文件夹窗口；这里非阻塞互斥，第二个请求直接返回 busy=true。
 * Python 用 tkinter 子进程，TS 用 PowerShell 的 FolderBrowserDialog（-STA）。
 */
import { homedir } from "node:os";
import { isDirectory } from "./agent/sandbox.ts";

const PICK_MARK = "__GM_PICK__";
let picking = false;

/** 只认带 __GM_PICK__ 标记的最后一行，避免其它软件往 stdout 打日志。 */
export function parsePickOutput(stdout: string): string {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith(PICK_MARK)) continue;
    const path = line.slice(PICK_MARK.length).trim().replace(/^["']+|["']+$/g, "");
    return path && isDirectory(path) ? path : "";
  }
  return "";
}

const PS = "$ErrorActionPreference='Stop';"
  + "Add-Type -AssemblyName System.Windows.Forms;"
  + "$dlg=New-Object System.Windows.Forms.FolderBrowserDialog;"
  + "$dlg.Description='选择 Agent 沙箱目录';"
  + "$init=$env:GM_PICK_INITIAL;"
  + "if ($init -and (Test-Path -LiteralPath $init)) { $dlg.SelectedPath=$init };"
  + "$owner=New-Object System.Windows.Forms.Form;"
  + "$owner.TopMost=$true; $owner.ShowInTaskbar=$false; $owner.WindowState='Minimized';"
  + "$res=$dlg.ShowDialog($owner);"
  + `if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('${PICK_MARK}' + $dlg.SelectedPath) }`;

/**
 * 弹出文件夹选择框；返回 [path, busy]。
 * busy=true 表示已有一个窗口开着，本次不再弹第二个。
 */
export async function pickDirectory(initial = ""): Promise<[string, boolean]> {
  if (picking) return ["", true];
  picking = true;
  try {
    const fake = process.env.GM_PICK_DIR_FAKE;
    if (fake !== undefined) {
      // 测试用：不弹窗；保留一点延迟，便于验证互斥
      await new Promise((r) => setTimeout(r, 100));
      return [fake && isDirectory(fake) ? fake : "", false];
    }
    if (process.platform !== "win32") return ["", false];
    const start = initial && isDirectory(initial) ? initial : homedir();
    const proc = Bun.spawn([
      "powershell", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", PS,
    ], {
      env: { ...process.env, GM_PICK_INITIAL: start },
      stdout: "pipe",
      stderr: "pipe",
    });
    const outPromise = new Response(proc.stdout).text();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 600_000);
    });
    const done = await Promise.race([proc.exited, timeout]);
    const out = await outPromise;
    if (timer) clearTimeout(timer);
    if (done === "timeout") {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      return ["", false];
    }
    return [parsePickOutput(out), false];
  } catch (e) {
    console.log(`[Agent] 目录选择框打开失败：${(e as Error).message}`);
    return ["", false];
  } finally {
    picking = false;
  }
}

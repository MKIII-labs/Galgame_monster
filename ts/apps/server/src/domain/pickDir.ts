/**
 * 系统文件夹选择框（对齐 app/agent/plan.py 的 pick_directory）。
 *
 * 同一时刻只允许一个窗口：前端有「手动点 📁」与「开启 Agent 自动弹窗」两条路径，
 * 叠加会叠出多个文件夹窗口；这里非阻塞互斥，第二个请求直接返回 busy=true。
 *
 * Windows 上使用 IFileOpenDialog + FOS_PICKFOLDERS（资源管理器同款现代对话框），
 * 并声明 Per-Monitor V2 DPI 感知，避免高分屏被位图拉伸；不再用老式
 * FolderBrowserDialog 的树形窗口。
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

const CS = String.raw`
using System;
using System.Runtime.InteropServices;

public static class GmFolderPicker {
  private const uint FOS_PICKFOLDERS = 0x20;
  private const uint FOS_FORCEFILESYSTEM = 0x40;
  private const uint FOS_PATHMUSTEXIST = 0x800;
  private const uint SIGDN_FILESYSPATH = 0x80058000;

  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  private static extern void SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid,
    [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int fdap);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close([MarshalAs(UnmanagedType.Error)] int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  public static string Pick(string title, string initial) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
    object obj = null;
    try {
      var clsid = new Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7");
      obj = Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
      var dlg = (IFileDialog)obj;
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
      if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
      dlg.SetOkButtonLabel("选择此文件夹");
      if (!string.IsNullOrEmpty(initial)) {
        try {
          IShellItem folder;
          var iid = typeof(IShellItem).GUID;
          SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out folder);
          if (folder != null) {
            dlg.SetFolder(folder);
            dlg.SetDefaultFolder(folder);
          }
        } catch { }
      }
      int hr = dlg.Show(GetForegroundWindow());
      if (hr != 0) return null;
      IShellItem result;
      dlg.GetResult(out result);
      if (result == null) return null;
      string path;
      result.GetDisplayName(SIGDN_FILESYSPATH, out path);
      return path;
    } catch {
      return null;
    } finally {
      if (obj != null) { try { Marshal.ReleaseComObject(obj); } catch { } }
    }
  }
}
`;

/** PowerShell 脚本（导出给编译自检用）。 */
export function pickerScript(): string {
  return [
    "$ErrorActionPreference='Stop';",
    "Add-Type -TypeDefinition @'\n", CS, "\n'@;",
    "if ($env:GM_PICK_SELFTEST -eq '1') { Write-Output '__GM_PICK_COMPILE_OK__'; exit 0 };",
    "$p=[GmFolderPicker]::Pick('选择 Agent 沙箱目录', $env:GM_PICK_INITIAL);",
    `if ($p) { Write-Output ('${PICK_MARK}' + $p) }`,
  ].join("");
}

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
      "powershell", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", pickerScript(),
    ], {
      env: { ...process.env, GM_PICK_INITIAL: start },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const outPromise = new Response(proc.stdout).text();
    const errPromise = new Response(proc.stderr).text();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 600_000);
    });
    const done = await Promise.race([proc.exited, timeout]);
    const out = await outPromise;
    const err = await errPromise;
    if (timer) clearTimeout(timer);
    if (done === "timeout") {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      return ["", false];
    }
    if (!parsePickOutput(out) && err.trim()) {
      console.log(`[Agent] 目录选择框失败：${err.trim().slice(0, 300)}`);
    }
    return [parsePickOutput(out), false];
  } catch (e) {
    console.log(`[Agent] 目录选择框打开失败：${(e as Error).message}`);
    return ["", false];
  } finally {
    picking = false;
  }
}

/**
 * 资源管理器右键菜单：状态查询 / 注册 / 移除。
 * 对齐 app/win_context_menu.py：只写 HKCU\Software\Classes，不需要管理员权限。
 *
 * 挂两处：Directory\shell（右键文件夹，%1）与 Directory\Background\shell（空白处，%V）。
 * 这是传统谓词，Windows 11 会折叠进「显示更多选项」。
 */
import { existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { ROOT } from "@gm/shared";

const VERB = "GalgameMonster";
const LABEL = "用 Galgame Monster 打开";
const CLASSES = "Software\\Classes";
const TARGETS: Array<[string, string]> = [
  ["Directory\\shell", "%1"],
  ["Directory\\Background\\shell", "%V"],
];
const CACHE_MS = 30_000;

export interface ContextMenuStatus {
  installed: boolean;
  command: string;
  supported: boolean;
}

let cached = new Map<string, { at: number; value: ContextMenuStatus }>();

function keys(root: string = CLASSES): Array<[string, string]> {
  return TARGETS.map(([sub, arg]) => [`HKCU\\${root}\\${sub}\\${VERB}`, arg]);
}

function queryDefault(key: string): string {
  const res = spawnSync("reg", ["query", key, "/ve"], { encoding: "utf8" });
  if (res.status !== 0 || !res.stdout) return "";
  // 输出形如：    (默认)    REG_SZ    "C:\...\pythonw.exe" "...\main.py" --open "%1"
  const m = /REG_SZ\s+(.+)\r?$/im.exec(res.stdout);
  return m ? m[1].trim() : "";
}

export function winContextMenuStatus(root: string = CLASSES): ContextMenuStatus {
  const now = Date.now();
  const hit = cached.get(root);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const out: ContextMenuStatus = { installed: false, command: "", supported: process.platform === "win32" };
  if (out.supported) {
    const commands = keys(root).map(([key]) => queryDefault(key + "\\command"));
    out.installed = commands.length > 0 && commands.every((c) => Boolean(c));
    out.command = commands[0] ?? "";
  }
  cached.set(root, { at: now, value: out });
  return out;
}

function commandFor(python: string, mainPy: string, arg: string): string {
  return `"${python}" "${mainPy}" --open "${arg}"`;
}

/** 找解释器：环境变量 → 项目 .venv → PATH（优先 pythonw，不弹黑框）。 */
function defaultPython(): string {
  const env = String(process.env.GM_PYTHON ?? "").trim();
  if (env) return env;
  for (const cand of [
    `${ROOT}\\.venv\\Scripts\\pythonw.exe`,
    `${ROOT}\\.venv\\Scripts\\python.exe`,
  ]) {
    if (existsSync(cand)) return cand;
  }
  for (const name of ["pythonw.exe", "python.exe", "pythonw", "python"]) {
    const found = Bun.which(name);
    if (found) return found;
  }
  return "";
}

function regAdd(key: string, valueName: string, value: string): boolean {
  const args = ["add", key];
  if (valueName) args.push("/v", valueName);
  else args.push("/ve");
  args.push("/t", "REG_SZ", "/d", value, "/f");
  const res = spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
  return res.status === 0;
}

/** 写入（或覆盖）右键菜单；返回 [ok, 说明]。 */
export function installContextMenu(icon = "", root: string = CLASSES): [boolean, string] {
  if (process.platform !== "win32") return [false, "仅支持 Windows"];
  const python = defaultPython();
  if (!python) return [false, "找不到 Python 解释器"];
  const mainPy = `${ROOT}\\main.py`;
  if (!existsSync(mainPy) || !statSync(mainPy).isFile()) {
    return [false, `找不到 main.py：${mainPy}`];
  }
  try {
    for (const [key, arg] of keys(root)) {
      if (!regAdd(key, "MUIVerb", LABEL)) return [false, "写入注册表失败"];
      if (icon && !regAdd(key, "Icon", icon)) return [false, "写入注册表失败"];
      if (!regAdd(key + "\\command", "", commandFor(python, mainPy, arg))) {
        return [false, "写入注册表失败"];
      }
    }
    cached.delete(root);
    return [true, "已注册"];
  } catch (e) {
    return [false, `写入注册表失败：${(e as Error).message}`];
  }
}

/** 删掉两个挂载点的子键；返回 [ok, 说明]。 */
export function uninstallContextMenu(root: string = CLASSES): [boolean, string] {
  if (process.platform !== "win32") return [false, "仅支持 Windows"];
  let removed = 0;
  for (const [key] of keys(root)) {
    for (const path of [key + "\\command", key]) {
      const res = spawnSync("reg", ["delete", path, "/f"], {
        encoding: "utf8", windowsHide: true,
      });
      if (res.status === 0) removed += 1;
    }
  }
  cached.delete(root);
  return [true, removed ? "已移除" : "本来就没注册"];
}

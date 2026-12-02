/**
 * VS Code 联动：对齐 app/vscode.py 的 vscode_import_payload。
 *
 * 只读读取本机 VS Code 的设置 / 快捷键路径 / 扩展清单，不修改任何文件。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** VS Code 用户配置目录候选（含 Insiders）。 */
function userDirs(): string[] {
  const ap = process.env.APPDATA ?? "";
  return ["Code", "Code - Insiders"].map((n) => join(ap, n, "User"));
}

/** 去掉 JSONC 的 // 与块注释和尾逗号，好让 JSON.parse 能吃。 */
function stripJsonc(text: string): string {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  let inStr = false;
  while (i < n) {
    const ch = text[i];
    if (inStr) {
      out.push(ch);
      if (ch === "\\" && i + 1 < n) {
        out.push(text[i + 1]);
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "/" && i + 1 < n && text[i + 1] === "/") {
      while (i < n && text[i] !== "\r" && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && i + 1 < n && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("").replace(/,(\s*[}\]])/g, "$1");
}

/** 只读读取本机 VS Code 的设置 / 快捷键路径 / 扩展清单（不修改任何文件）。 */
export function vscodeImportPayload(): Dict {
  let settingsPath = "";
  let userDir = "";
  for (const d of userDirs()) {
    const sp = join(d, "settings.json");
    if (isFile(sp)) {
      settingsPath = sp;
      userDir = d;
      break;
    }
  }
  if (!userDir) {
    for (const d of userDirs()) {
      if (isDir(d)) {
        userDir = d;
        settingsPath = join(d, "settings.json");
        break;
      }
    }
  }
  let keybindingsPath = "";
  if (userDir) {
    const kb = join(userDir, "keybindings.json");
    if (isFile(kb)) keybindingsPath = kb;
  }

  let raw: unknown = {};
  if (settingsPath && isFile(settingsPath)) {
    try {
      raw = JSON.parse(stripJsonc(readFileSync(settingsPath, "utf8"))) || {};
    } catch {
      raw = {};
    }
  }

  // VS Code 的 settings.json 用「扁平点号键」；优先按字面键取，再按嵌套对象兜底
  const pick = (dotted: string): unknown => {
    if (raw && typeof raw === "object" && !Array.isArray(raw)
      && dotted in (raw as Dict)) {
      return (raw as Dict)[dotted];
    }
    let cur: unknown = raw;
    for (const part of dotted.split(".")) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
      if (!(part in (cur as Dict))) return null;
      cur = (cur as Dict)[part];
    }
    return cur;
  };

  const settings: Dict = {};
  const fsVal = pick("editor.fontSize");
  const tsVal = pick("editor.tabSize");
  if (typeof fsVal === "number" && Number.isFinite(fsVal)) settings["fontSize"] = Math.trunc(fsVal);
  if (typeof tsVal === "number" && Number.isFinite(tsVal)) settings["tabSize"] = Math.trunc(tsVal);
  const ff = pick("editor.fontFamily");
  if (typeof ff === "string" && ff.trim()) settings["fontFamily"] = ff.trim();
  const ww = pick("editor.wordWrap");
  if (typeof ww === "string" && ww.trim()) settings["wordWrap"] = ww.trim();
  const rw = pick("editor.renderWhitespace");
  if (typeof rw === "string" && rw.trim()) settings["renderWhitespace"] = rw.trim();
  const mz = pick("editor.mouseWheelZoom");
  if (typeof mz === "boolean") settings["mouseWheelZoom"] = mz;
  const count = Array.isArray(raw)
    ? raw.length
    : raw && typeof raw === "object"
      ? Object.keys(raw as Dict).length
      : 0;
  settings["_count"] = count;

  const extDir = join(homedir(), ".vscode", "extensions");
  const exts: string[] = [];
  if (isDir(extDir)) {
    try {
      for (const name of readdirSync(extDir).sort()) {
        if (name.startsWith(".") || name === "extensions.json") continue;
        if (!isDir(join(extDir, name))) continue;
        const at = name.lastIndexOf("-");
        exts.push(at >= 0 ? name.slice(0, at) : name);
      }
    } catch {
      exts.length = 0;
    }
  }

  return {
    ok: true,
    settings,
    extensions: exts,
    paths: {
      settings: settingsPath || "",
      keybindings: keybindingsPath || "",
      extensions: isDir(extDir) ? extDir : "",
    },
  };
}

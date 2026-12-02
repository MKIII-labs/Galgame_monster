/** 沙箱路径清洗：对齐 app/agent/sandbox.py 的 clean_sandbox（只取会话新建需要的部分）。 */
import { existsSync, realpathSync, statSync } from "node:fs";

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function stripQuotes(s: string): string {
  return s.replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");
}

/** 把沙箱字符串收敛成一个真实存在的目录路径（历史值可能是「路径 + 日志」多行文本）。 */
export function cleanSandbox(raw: unknown): string {
  const s = stripQuotes(String(raw ?? "").trim());
  if (!s) return "";
  const lines = s.split(/\r?\n/).map((ln) => stripQuotes(ln.trim()));
  for (const ln of lines) {
    if (ln && existsSync(real(ln)) && isDir(real(ln))) return ln;
  }
  return lines.find((ln) => ln) ?? s;
}

/**
 * Python 定义签名的轻量解析（codesym / repomap 共用）：
 * 从 def 行的 "(" 起收集参数文本，并规整成参数名列表。
 */
/** 从 `(` 之后收集到配对的 `)`，返回括号内文本（可跨行）。 */
export function collectParams(lines: string[], startLine: number, openOffset: number): string {
  let buf = "";
  let depth = 1;
  let lineIdx = startLine;
  let pos = openOffset;
  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    while (pos < line.length) {
      const ch = line[pos];
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
        buf += ch;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth -= 1;
        if (depth === 0) return buf;
        buf += ch;
      } else {
        buf += ch;
      }
      pos += 1;
    }
    buf += " ";
    lineIdx += 1;
    pos = 0;
  }
  return buf;
}
/** 近似 ast 的参数签名：去 self / cls、去默认值与注解，保留 * / **。 */
export function pySig(raw: string): string {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  let quote = "";
  for (const ch of raw) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  const names: string[] = [];
  for (const rawPart of parts) {
    let p = rawPart.trim();
    if (!p || p === "/") continue;
    let prefix = "";
    if (p.startsWith("**")) {
      prefix = "**";
      p = p.slice(2).trim();
    } else if (p.startsWith("*")) {
      p = p.slice(1).trim();
      if (!p) {
        names.push("*");
        continue;
      }
      prefix = "*";
    }
    const eq = p.indexOf("=");
    if (eq >= 0) p = p.slice(0, eq).trim();
    const colon = p.indexOf(":");
    if (colon >= 0) p = p.slice(0, colon).trim();
    if (!/^[A-Za-z_]\w*$/.test(p)) continue;
    if (!prefix && (p === "self" || p === "cls")) continue;
    names.push(prefix + p);
  }
  return "(" + names.join(", ") + ")";
}

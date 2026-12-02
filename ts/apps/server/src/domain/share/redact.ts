/**
 * 分享产物脱敏：只在 HTML 的**文本片段**上替换，绝不碰标签与属性。
 * 对齐 app/share/redact.py。
 */
type Dict = Record<string, unknown>;

const SECRET_RES = [
  /\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
];
const KV_RE = /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd)\s*[:=]\s*)(["']?)([^\s"'<>]{6,})\2/gi;
const WIN_USER_RE = /[A-Za-z]:\\\\?Users\\\\?[^\\\s"'<>]+/g;
const POSIX_USER_RE = /\/(?:Users|home)\/[^/\s"'<>]+/g;
const LAN_RE = /\b(?:127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::\d+)?/g;
const TAG_SPLIT = /(<[^>]*>)/;

const SAMPLE_MAX = 3;

export function newReport(): Dict {
  return { secrets: 0, kv: 0, paths: 0, lan: 0, samples: [] };
}

function note(rep: Dict, kind: string, text: unknown): void {
  const samples = rep["samples"] as Array<Dict>;
  if (samples.length < SAMPLE_MAX * 2) {
    samples.push({ kind, text: String(text ?? "").slice(0, 120) });
  }
}

/** 对一段纯文本做替换；mask=false 时只统计不替换。 */
export function redactText(textIn: unknown, rep: Dict, mask = true): string {
  let out = String(textIn ?? "");
  for (const rx of SECRET_RES) {
    out = out.replace(rx, (m) => {
      rep["secrets"] = Number(rep["secrets"]) + 1;
      note(rep, "secret", m);
      return "***";
    });
  }
  out = out.replace(KV_RE, (m, prefix: string, quote: string) => {
    rep["kv"] = Number(rep["kv"]) + 1;
    note(rep, "secret", m);
    return prefix + (quote || "") + "***" + (quote || "");
  });
  const maskPath = (m: string): string => {
    rep["paths"] = Number(rep["paths"]) + 1;
    note(rep, "path", m);
    if (/^[A-Za-z]/.test(m.slice(0, 1)) && m.slice(0, 3).includes(":")) {
      return "C:\\Users\\***";
    }
    return m.startsWith("/") ? "~/***" : m;
  };
  out = out.replace(WIN_USER_RE, maskPath);
  out = out.replace(POSIX_USER_RE, maskPath);
  out = out.replace(LAN_RE, (m) => {
    rep["lan"] = Number(rep["lan"]) + 1;
    note(rep, "lan", m);
    return m; // 内网地址默认保留，只在报告里提示
  });
  return mask ? out : String(textIn ?? "");
}

/** 返回 [处理后的 HTML, 报告]。 */
export function redactHtml(htmlIn: unknown, mask = true): [string, Dict] {
  const rep = newReport();
  const parts = String(htmlIn ?? "").split(TAG_SPLIT);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (!seg || seg.startsWith("<")) continue;
    parts[i] = redactText(seg, rep, mask);
  }
  return [parts.join(""), rep];
}

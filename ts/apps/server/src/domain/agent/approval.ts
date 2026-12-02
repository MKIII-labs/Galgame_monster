/**
 * 密钥 / 凭据文件护栏：对齐 app/agent/approval.py 的 is_secret_path /
 * _secret_allowed / _secret_deny_text（只读工具用）。
 */
import { loadEffectiveRules, matchRules } from "./rules.ts";
import type { RuleSet } from "./rules.ts";

const SECRET_NAMES = new Set([
  ".env", ".netrc", ".npmrc", ".pypirc", ".git-credentials",
  "credentials", "credentials.json", "secrets.json", "secrets.yaml",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  "service-account.json",
]);
const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".ppk"];
const SECRET_SEGMENTS = [".ssh", ".aws", ".gnupg", ".kube", ".docker"];

/** 命中密钥规则时返回规则文本（空串 = 不是秘密文件）。 */
export function isSecretPath(relOrAbs: unknown): string {
  const s = String(relOrAbs ?? "").replace(/\\/g, "/").trim().toLowerCase();
  if (!s) return "";
  const parts = s.split("/").filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) return "";
  for (const seg of parts.slice(0, -1)) {
    if (SECRET_SEGMENTS.includes(seg)) return seg + "/";
  }
  const name = parts[parts.length - 1];
  if (name.endsWith(".pub")) return "";
  if (SECRET_NAMES.has(name)) return name;
  if (name === ".env" || name.startsWith(".env.")) return ".env";
  for (const suf of SECRET_SUFFIXES) {
    if (name.endsWith(suf)) return "*" + suf;
  }
  return "";
}

/** 规则文件里显式 allow 过的秘密文件才放行（deny / ask 都不算）。 */
export function secretAllowed(sandbox: unknown, rels: string[]): boolean {
  let rules: RuleSet;
  let err: string;
  try {
    [rules, err] = loadEffectiveRules(sandbox);
  } catch {
    return false;
  }
  if (err) return false;
  const [hit] = matchRules(rules, rels);
  return hit === "allow";
}

export function secretDenyText(pattern: string): string {
  return "❌ 这是密钥 / 凭据类文件（命中 " + pattern + "），默认拒绝读取。"
    + "需要时请让用户在 .gm/agent-rules.json 的 allow 里显式放行，"
    + "或由用户手动把内容贴给你。";
}

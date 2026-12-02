/**
 * Windows DPAPI：用当前用户凭据加密落盘（对齐 app/mobile/dpapi.py）。
 *
 * Node/Bun 没有 DPAPI 绑定，这里调用 PowerShell 的 ProtectedData（同一套
 * CryptProtectData），因此也能解开 Python 版写下的身份文件。非 Windows /
 * 调用失败时退回明文（与 Python 的 fallback 行为一致），调用方自行提示。
 */
import { Buffer } from "node:buffer";
import type { Dict } from "./types.ts";

let usable: boolean | null = process.platform === "win32" ? null : false;

function runPs(script: string): Buffer | null {
  try {
    const proc = Bun.spawnSync(
      ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
      { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    if (proc.exitCode !== 0) return null;
    const out = new TextDecoder().decode(proc.stdout).trim();
    if (!out) return null;
    return Buffer.from(out, "base64");
  } catch {
    return null;
  }
}

function protect(data: Uint8Array): Buffer | null {
  if (usable === false) return null;
  const b64 = Buffer.from(data).toString("base64");
  const out = runPs(
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "
    + `$b=[Convert]::FromBase64String('${b64}'); `
    + "$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'); "
    + "[Convert]::ToBase64String($p)",
  );
  usable = out !== null;
  return out;
}

function unprotect(data: Uint8Array): Buffer | null {
  if (usable === false) return null;
  const b64 = Buffer.from(data).toString("base64");
  const out = runPs(
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "
    + `$b=[Convert]::FromBase64String('${b64}'); `
    + "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'); "
    + "[Convert]::ToBase64String($p)",
  );
  usable = out !== null;
  return out;
}

export function available(): boolean {
  return usable === true;
}

/** 字符串 → dict（可直接塞进 JSON）。 */
export function sealText(text: string): Dict {
  const raw = Buffer.from(String(text), "utf8");
  const enc = protect(raw);
  if (enc === null) return { dpapi: false, data: raw.toString("base64") };
  return { dpapi: true, data: enc.toString("base64") };
}

/** dict → 字符串；失败返回空串。 */
export function openText(obj: unknown): string {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
  const row = obj as Dict;
  let raw: Buffer;
  try {
    raw = Buffer.from(String(row["data"] ?? ""), "base64");
  } catch {
    return "";
  }
  if (row["dpapi"]) {
    const dec = unprotect(raw);
    if (dec === null) return "";
    raw = dec;
  }
  try {
    return raw.toString("utf8");
  } catch {
    return "";
  }
}

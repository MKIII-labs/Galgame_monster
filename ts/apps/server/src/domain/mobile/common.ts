/**
 * 手机远控公共常量：对齐 app/mobile/__init__.py。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";

export const MOBILE_DIR = join(DATA_DIR, "mobile");
export const IDENTITY_FILE = join(MOBILE_DIR, "identity.json");
export const DEVICES_FILE = join(MOBILE_DIR, "devices.json");
export const AUDIT_FILE = join(MOBILE_DIR, "audit.jsonl");
export const TLS_DIR = join(MOBILE_DIR, "tls");

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 57890;
/** 手机端只能访问这些能力（其余路径网关直接拒绝） */
export const DEFAULT_SCOPES = ["chat", "approve", "shot", "voice"];

export function ensureDir(): string {
  mkdirSync(MOBILE_DIR, { recursive: true });
  return MOBILE_DIR;
}

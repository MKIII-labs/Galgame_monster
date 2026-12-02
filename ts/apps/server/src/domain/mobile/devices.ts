/**
 * 手机设备表（对齐 app/mobile/devices.py）：登记公钥 / 权限、最后在线、吊销与过期。
 */
import { Buffer } from "node:buffer";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { randomBytes } from "node:crypto";
import { readJson, writeJson } from "@gm/shared";
import type { Dict } from "./types.ts";
import { DEFAULT_SCOPES, DEVICES_FILE, ensureDir } from "./common.ts";

const CACHE: { devices: Record<string, Dict>; loaded: boolean } = { devices: {}, loaded: false };

function load(): Record<string, Dict> {
  if (CACHE.loaded) return CACHE.devices;
  const data = readJson<unknown>(DEVICES_FILE, null);
  const devices = data && typeof data === "object" && !Array.isArray(data)
    ? (data as Dict)["devices"] : null;
  CACHE.devices = devices && typeof devices === "object" && !Array.isArray(devices)
    ? devices as Record<string, Dict> : {};
  CACHE.loaded = true;
  return CACHE.devices;
}

function save(): void {
  ensureDir();
  writeJson(DEVICES_FILE, { v: 1, devices: CACHE.devices });
}

export function addDevice(
  name: unknown, signPub: unknown, platform = "", days = 180, scopes?: unknown,
): Dict {
  const pub = String(signPub ?? "").trim();
  if (!pub) throw new Error("设备公钥为空");
  const now = Date.now() / 1000;
  const device: Dict = {
    id: "d_" + randomBytes(8).toString("hex"),
    name: String(name || "手机").slice(0, 64),
    platform: String(platform || "").slice(0, 32),
    sign_pub: pub,
    created: now,
    last_seen: now,
    expires: now + Math.max(1, Math.trunc(Number(days) || 180)) * 86400,
    scopes: Array.isArray(scopes) && scopes.length ? scopes : [...DEFAULT_SCOPES],
    revoked: false,
  };
  load()[String(device["id"])] = device;
  save();
  return { ...device };
}

export function get(deviceId: unknown): Dict | null {
  const item = load()[String(deviceId ?? "")];
  return item ? { ...item } : null;
}

export function listAll(): Dict[] {
  return Object.values(load())
    .map((v) => ({ ...v }))
    .sort((a, b) => Number(b["created"] ?? 0) - Number(a["created"] ?? 0));
}

export function touch(deviceId: unknown): boolean {
  const item = load()[String(deviceId ?? "")];
  if (!item) return false;
  item["last_seen"] = Date.now() / 1000;
  save();
  return true;
}

export function revoke(deviceId: unknown): boolean {
  const item = load()[String(deviceId ?? "")];
  if (!item) return false;
  item["revoked"] = true;
  save();
  return true;
}

export function revokeAll(): void {
  for (const item of Object.values(load())) item["revoked"] = true;
  save();
}

export function isActive(device: Dict | null | undefined): boolean {
  if (!device || device["revoked"]) return false;
  return Number(device["expires"] ?? 0) > Date.now() / 1000;
}

/** 用设备公钥验证 ECDSA(SHA-256) 签名。 */
export function verifySignature(
  device: Dict | null | undefined, data: Uint8Array | string, signature: Uint8Array,
): boolean {
  try {
    const der = Buffer.from(String(device?.["sign_pub"] ?? ""), "base64");
    const pub = createPublicKey({ key: der, format: "der", type: "spki" });
    return cryptoVerify("sha256", Buffer.from(data), pub, Buffer.from(signature));
  } catch {
    return false;
  }
}

export function reset(): void {
  CACHE.devices = {};
  CACHE.loaded = true;
  save();
}

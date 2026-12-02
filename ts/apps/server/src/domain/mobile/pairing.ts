/**
 * 配对票据 / 桌面确认 / 二维码载荷（对齐 app/mobile/pairing.py）。
 * 票据 5 分钟有效、单次使用；连续失败触发全局冷却（防在线暴力猜票据）。
 * 二维码只含公钥指纹与一次性票据，不含任何长期秘密。
 */
import { Buffer } from "node:buffer";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import type { Dict } from "./types.ts";
import { verifyPairProof } from "./crypto.ts";

export const PAIR_TTL = 300;
export const MAX_ATTEMPTS = 5;
export const FAIL_WINDOW = 600;
export const FAIL_LIMIT = 10;

export class PairingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingError";
  }
}

const TICKETS = new Map<string, Dict>();
const PENDING = new Map<string, Pending>();
const FAILS: number[] = [];

interface Pending {
  pair_id: string;
  name: string;
  sas: string;
  created: number;
  sign_pub?: string;
  platform?: string;
  resolved?: boolean;
  ok?: boolean;
  promise: Promise<boolean | null>;
  settle: (v: boolean | null) => void;
}

function now(): number {
  return Date.now() / 1000;
}

function tokenUrlSafe(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

function pruneFails(t: number): void {
  while (FAILS.length && t - FAILS[0] > FAIL_WINDOW) FAILS.shift();
}

export function cooldownLeft(): number {
  const t = now();
  pruneFails(t);
  if (FAILS.length < FAIL_LIMIT) return 0;
  return Math.max(0, FAIL_WINDOW - (t - FAILS[0]));
}

export function createTicket(ttl = PAIR_TTL): Dict {
  const left = cooldownLeft();
  if (left > 0) throw new PairingError(`配对失败次数过多，请 ${Math.round(left)} 秒后再试`);
  const t = now();
  const ticket: Dict = {
    pair_id: tokenUrlSafe(12),
    secret: tokenUrlSafe(32),
    created: t,
    expires: t + Number(ttl),
    attempts: 0,
  };
  for (const [pid, item] of TICKETS) {
    if (Number(item["expires"] ?? 0) < t) TICKETS.delete(pid);
  }
  TICKETS.set(String(ticket["pair_id"]), ticket);
  return ticket;
}

export function getTicket(pairId: unknown): Dict | undefined {
  return TICKETS.get(String(pairId ?? ""));
}

export function ticketSecret(pairId: unknown): string {
  return String(getTicket(pairId)?.["secret"] ?? "");
}

/** 校验 HMAC 配对证明；成功即消费票据（单次使用）。 */
export function verifyProof(
  pairId: unknown, transcript: Uint8Array, proof: Uint8Array,
): [boolean, string] {
  const id = String(pairId ?? "");
  const ticket = TICKETS.get(id);
  if (!ticket) return [false, "票据不存在或已使用"];
  if (Number(ticket["expires"]) < now()) {
    TICKETS.delete(id);
    return [false, "票据已过期"];
  }
  if (Number(ticket["attempts"]) >= MAX_ATTEMPTS) {
    TICKETS.delete(id);
    return [false, "尝试次数过多"];
  }
  if (!verifyPairProof(String(ticket["secret"]), transcript, proof)) {
    ticket["attempts"] = Number(ticket["attempts"]) + 1;
    FAILS.push(now());
    return [false, "配对证明不正确"];
  }
  TICKETS.delete(id);
  return [true, ""];
}

// ---------- 桌面确认（配对最后一步由 PC 用户点「允许」） ----------

export function addPending(info: Dict): Pending {
  let settle: (v: boolean | null) => void = () => {};
  const promise = new Promise<boolean | null>((resolve) => {
    settle = resolve;
  });
  const obj: Pending = {
    pair_id: String(info["pair_id"] ?? ""),
    name: String(info["name"] ?? ""),
    sas: String(info["sas"] ?? ""),
    created: Number(info["created"] ?? now()),
    sign_pub: String(info["sign_pub"] ?? ""),
    platform: String(info["platform"] ?? ""),
    promise,
    settle,
  };
  PENDING.set(obj.pair_id, obj);
  return obj;
}

export function listPending(): Dict[] {
  const t = now();
  const out: Dict[] = [];
  for (const [pid, item] of PENDING) {
    if (t - Number(item.created || 0) > 120) {
      PENDING.delete(pid);
      item.settle(null);
      continue;
    }
    if (item.resolved) continue;
    out.push({ pair_id: pid, name: item.name, sas: item.sas, created: item.created });
  }
  return out;
}

export function resolve(pairId: unknown, ok: boolean): boolean {
  const item = PENDING.get(String(pairId ?? ""));
  if (!item) return false;
  item.ok = Boolean(ok);
  item.resolved = true;
  item.settle(item.ok);
  return true;
}

const TIMEOUT = Symbol("timeout");

/** 等待桌面确认；返回 true / false / null（超时或请求不存在）。 */
export async function waitDecision(pairId: unknown, timeout = 120): Promise<boolean | null> {
  const id = String(pairId ?? "");
  const item = PENDING.get(id);
  if (!item) return null;
  const out = await Promise.race([
    item.promise,
    new Promise<typeof TIMEOUT>((r) => setTimeout(() => r(TIMEOUT), Math.max(0, timeout) * 1000)),
  ]);
  if (out === TIMEOUT) return null;
  PENDING.delete(id);
  return Boolean(out);
}

export function clearPending(): void {
  const items = [...PENDING.values()];
  PENDING.clear();
  for (const item of items) item.settle(null);
}

// ---------- 二维码 ----------

export function pairUrl(baseUrl: unknown, fingerprint: unknown, ticket: Dict, name = ""): string {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  const frag = `v=1&fp=${encodeURIComponent(String(fingerprint ?? ""))}`
    + `&t=${encodeURIComponent(String(ticket["pair_id"] ?? ""))}`
    + `.${encodeURIComponent(String(ticket["secret"] ?? ""))}`
    + `&n=${encodeURIComponent(String(name || hostname()))}`;
  return `${base}/#${frag}`;
}

/** 生成 SVG 二维码（返回字符串）。 */
export async function qrSvg(text: string): Promise<string> {
  try {
    let svg = await QRCode.toString(text, {
      type: "svg", margin: 2, errorCorrectionLevel: "M",
    });
    // 去掉 XML 声明：这段 SVG 直接塞进设置页的 innerHTML
    if (svg.trimStart().startsWith("<?xml")) svg = svg.split("?>").slice(1).join("?>");
    return svg.trim();
  } catch (e) {
    throw new PairingError(`二维码生成失败：${(e as Error).message}`);
  }
}

export function b64(raw: Uint8Array): string {
  return Buffer.from(raw).toString("base64");
}

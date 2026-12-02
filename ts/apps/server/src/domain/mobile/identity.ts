/**
 * 桌面身份密钥（对齐 app/mobile/identity.py）：
 * ECDSA P-256（签名）+ ECDH P-256（协商），落盘时用 DPAPI 加密。
 */
import { Buffer } from "node:buffer";
import { rmSync } from "node:fs";
import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { readJson, writeJson } from "@gm/shared";
import type { Dict } from "./types.ts";
import { IDENTITY_FILE, ensureDir } from "./common.ts";
import { openText, sealText } from "./dpapi.ts";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function spkiB64(key: KeyObject): string {
  return Buffer.from(key.export({ type: "spki", format: "der" })).toString("base64");
}

/** 公钥指纹：SHA-256(SPKI DER) 的 Base32 前 20 字符，4 字符一组。 */
export function fingerprintOf(pubB64: unknown): string {
  const text = String(pubB64 ?? "");
  if (!/^[A-Za-z0-9+/=]+$/.test(text)) return "";
  let der: Buffer;
  try {
    der = Buffer.from(text, "base64");
  } catch {
    return "";
  }
  const body = base32(createHash("sha256").update(der).digest()).slice(0, 20);
  return body.match(/.{1,4}/g)?.join("-") ?? "";
}

export class Identity {
  signKey: KeyObject;
  dhKey: KeyObject;
  created: number;

  constructor(signKey: KeyObject, dhKey: KeyObject, created = 0) {
    this.signKey = signKey;
    this.dhKey = dhKey;
    this.created = Number(created) || Date.now() / 1000;
  }

  get signPub(): string {
    return spkiB64(createPublicKey(this.signKey));
  }

  get dhPub(): string {
    return spkiB64(createPublicKey(this.dhKey));
  }

  get fingerprint(): string {
    return fingerprintOf(this.signPub);
  }

  sign(data: Uint8Array | string): Buffer {
    return cryptoSign("sha256", Buffer.from(data), this.signKey);
  }

  publicInfo(): Dict {
    return {
      v: 1,
      fingerprint: this.fingerprint,
      sign_pub: this.signPub,
      dh_pub: this.dhPub,
      created: this.created,
    };
  }
}

function loadKey(sealed: unknown): KeyObject | null {
  const pem = openText(sealed);
  if (!pem) return null;
  try {
    return createPrivateKey(pem);
  } catch {
    return null;
  }
}

function readFile(): Identity | null {
  const data = readJson<unknown>(IDENTITY_FILE, null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const row = data as Dict;
  const signKey = loadKey(row["sign_key"]);
  const dhKey = loadKey(row["dh_key"]);
  if (!signKey || !dhKey) return null;
  return new Identity(signKey, dhKey, Number(row["created"] ?? 0));
}

function pemOf(key: KeyObject): string {
  return String(key.export({ type: "pkcs8", format: "pem" }));
}

function writeFile(ident: Identity): void {
  ensureDir();
  writeJson(IDENTITY_FILE, {
    v: 1,
    created: ident.created,
    sign_key: sealText(pemOf(ident.signKey)),
    dh_key: sealText(pemOf(ident.dhKey)),
  });
}

let cache: Identity | null = null;

/** 读取（或首次生成）桌面身份；进程内缓存。 */
export function getIdentity(refresh = false): Identity {
  if (cache && !refresh) return cache;
  let ident = refresh ? null : readFile();
  if (!ident) {
    const signPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const dhPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    ident = new Identity(signPair.privateKey, dhPair.privateKey, Date.now() / 1000);
    writeFile(ident);
  }
  cache = ident;
  return ident;
}

/** 重置身份：调用方必须同时吊销全部设备（旧设备将无法再连接）。 */
export function resetIdentity(): Identity {
  try {
    rmSync(IDENTITY_FILE, { force: true });
  } catch {
    /* ignore */
  }
  cache = null;
  return getIdentity();
}

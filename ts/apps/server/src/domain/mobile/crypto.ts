/**
 * 握手与帧加解密（对齐 app/mobile/crypto.py）：
 * HKDF-SHA256 派生 + AES-256-GCM，带严格单调计数与 64 位重放滑窗。
 *
 * 帧格式（与 web/m/app.js 的 JS 实现必须保持一致）：
 *   magic(2)="GM" | version(1) | type(1) | flags(1) | prefix(4) | counter(8) | ciphertext | tag(16)
 * AAD 就是前面这 17 字节的头部。
 */
import { Buffer } from "node:buffer";
import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Dict } from "./types.ts";

export const MAGIC = Buffer.from("GM", "ascii");
export const VERSION = 1;
export const HEADER_LEN = 17;

export const T_REQ = 1;
export const T_RES_HEAD = 2;
export const T_RES_CHUNK = 3;
export const T_RES_END = 4;
export const T_CANCEL = 5;
export const T_PING = 6;
export const T_PONG = 7;
export const T_ERROR = 8;

const HKDF_INFO = Buffer.from("gm-mobile-v1", "utf8");

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoError";
  }
}

/** 键排序的紧凑 JSON（transcript 两侧字节一致）。 */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (v && typeof v === "object") {
    const obj = v as Dict;
    return "{" + Object.keys(obj).sort()
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
  }
  return JSON.stringify(v) ?? "null";
}

export function transcriptBytes(fields: Dict): Buffer {
  return Buffer.from(canonicalJson(fields), "utf8");
}

/** 返回 [c2sKey, s2cKey, c2sPrefix, s2cPrefix]。 */
export function deriveSessionKeys(
  shared: Uint8Array, transcript: Uint8Array,
): [Buffer, Buffer, Buffer, Buffer] {
  const salt = createHash("sha256").update(transcript).digest();
  const raw = Buffer.from(hkdfSync("sha256", shared, salt, HKDF_INFO, 72));
  return [raw.subarray(0, 32), raw.subarray(32, 64), raw.subarray(64, 68), raw.subarray(68, 72)];
}

/** 6 位短码：由 transcript 派生，两侧必须一致。 */
export function sasCode(transcript: Uint8Array): string {
  const digest = createHash("sha256")
    .update(Buffer.concat([Buffer.from(transcript), Buffer.from("|sas", "utf8")]))
    .digest();
  const n = digest.readUInt32BE(0) % 1_000_000;
  return String(n).padStart(6, "0");
}

/** 配对证明：HMAC-SHA256(ticket_secret, transcript)。 */
export function pairProof(ticketSecret: string, transcript: Uint8Array): Buffer {
  return createHmac("sha256", String(ticketSecret)).update(transcript).digest();
}

export function verifyPairProof(
  ticketSecret: string, transcript: Uint8Array, proof: Uint8Array,
): boolean {
  try {
    const want = pairProof(ticketSecret, transcript);
    const got = Buffer.from(proof);
    return got.length === want.length && timingSafeEqual(want, got);
  } catch {
    return false;
  }
}

/** 64 位滑窗：只接受没见过的更大计数（乱序容忍 64 帧）。 */
export class ReplayWindow {
  size: number;
  highest = -1;
  private bits = 0n;

  constructor(size = 64) {
    this.size = Math.trunc(size);
  }

  accept(counter: number): boolean {
    if (!Number.isFinite(counter) || counter < 0) return false;
    if (counter > this.highest) {
      const shift = this.highest >= 0 ? counter - this.highest : this.size;
      if (this.highest < 0 || shift >= this.size) this.bits = 1n;
      else {
        this.bits = ((this.bits << BigInt(shift)) | 1n)
          & ((1n << BigInt(this.size)) - 1n);
      }
      this.highest = counter;
      return true;
    }
    const delta = this.highest - counter;
    if (delta >= this.size) return false;
    const bit = 1n << BigInt(delta);
    if ((this.bits & bit) !== 0n) return false;
    this.bits |= bit;
    return true;
  }
}

/** 一个连接上的双向帧加解密器。 */
export class FrameCipher {
  private sendKey: Buffer;
  private recvKey: Buffer;
  private sendPrefix: Buffer;
  private recvPrefix: Buffer;
  private counter = 0;
  private window = new ReplayWindow(64);
  static MAX_COUNTER = Number.MAX_SAFE_INTEGER;

  constructor(sendKey: Uint8Array, recvKey: Uint8Array, sendPrefix: Uint8Array, recvPrefix: Uint8Array) {
    this.sendKey = Buffer.from(sendKey);
    this.recvKey = Buffer.from(recvKey);
    this.sendPrefix = Buffer.from(sendPrefix);
    this.recvPrefix = Buffer.from(recvPrefix);
  }

  seal(kind: number, payload: Uint8Array = new Uint8Array()): Buffer {
    if (this.counter > FrameCipher.MAX_COUNTER) throw new CryptoError("counter exhausted");
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64BE(BigInt(this.counter));
    const header = Buffer.concat([
      MAGIC,
      Buffer.from([VERSION, kind & 0xff, 0]),
      this.sendPrefix,
      counterBuf,
    ]);
    const nonce = Buffer.concat([header.subarray(5, 9), header.subarray(9, 17)]);
    const cipher = createCipheriv("aes-256-gcm", this.sendKey, nonce);
    cipher.setAAD(header);
    const body = Buffer.concat([cipher.update(Buffer.from(payload)), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.counter += 1;
    return Buffer.concat([header, body, tag]);
  }

  open(frame: Uint8Array): [number, Buffer] {
    const data = Buffer.from(frame ?? new Uint8Array());
    if (data.length < HEADER_LEN + 16) throw new CryptoError("frame too short");
    if (!data.subarray(0, 2).equals(MAGIC) || data[2] !== VERSION) {
      throw new CryptoError("bad magic/version");
    }
    const kind = data[3];
    const prefix = data.subarray(5, 9);
    const counter = Number(data.readBigUInt64BE(9));
    if (!prefix.equals(this.recvPrefix)) throw new CryptoError("bad nonce prefix");
    if (!this.window.accept(counter)) throw new CryptoError("replay or out of window");
    const nonce = Buffer.concat([prefix, data.subarray(9, 17)]);
    const header = data.subarray(0, HEADER_LEN);
    const tag = data.subarray(data.length - 16);
    const body = data.subarray(HEADER_LEN, data.length - 16);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.recvKey, nonce);
      decipher.setAAD(header);
      decipher.setAuthTag(tag);
      return [kind, Buffer.concat([decipher.update(body), decipher.final()])];
    } catch (e) {
      throw new CryptoError(`decrypt failed: ${(e as Error).message}`);
    }
  }
}

export function newNonce(size = 32): Buffer {
  return randomBytes(size);
}

export function jpack(obj: unknown): Buffer {
  return Buffer.from(JSON.stringify(obj), "utf8");
}

export function junpack(raw: Uint8Array): Dict {
  try {
    const obj = JSON.parse(Buffer.from(raw).toString("utf8")) as unknown;
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj as Dict : {};
  } catch {
    return {};
  }
}

/**
 * 局域网移动网关（对齐 app/mobile/gateway.py）：
 * HTTPS（本地 CA）+ WebSocket + 应用层 E2E + 白名单转发。
 *
 * 主服务继续只监听 127.0.0.1；网关只暴露一个端口，且只服务 web/m 的静态壳
 * 与移动白名单 API。
 */
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createHash, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes,
  type KeyObject,
} from "node:crypto";
import { connect } from "node:net";
import type { ServerWebSocket } from "bun";
import { WEB_DIR } from "@gm/shared";
import { loadConfig } from "../config.ts";
import { publish } from "../eventsBus.ts";
import type { Dict } from "./types.ts";
import { PROTOCOL_VERSION } from "./common.ts";
import * as audit from "./audit.ts";
import * as ca from "./ca.ts";
import * as crypto from "./crypto.ts";
import * as devices from "./devices.ts";
import * as identity from "./identity.ts";
import * as lan from "./lan.ts";
import * as pairing from "./pairing.ts";
import * as policy from "./policy.ts";
import { isDict } from "@gm/shared/util";

const M_DIR = join(WEB_DIR, "m");

/** 只允许这些文件经网关返回（避免把任意路径暴露给局域网） */
const STATIC_FILES = new Set([
  "", "index.html", "common.js", "markdown.js", "app.js", "style.css",
  "manifest.webmanifest", "sw.js", "vendor/dompurify/purify.min.js",
  "icons/icon-192.png", "icons/icon-512.png",
]);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
};

interface Conn {
  state: "hello" | "challenge" | "ready";
  mainPort: number;
  token: string;
  peer: string;
  ident: identity.Identity;
  snonce: Buffer;
  mode?: string;
  deviceId?: string;
  ticketId?: string;
  e1?: string;
  cnonce?: string;
  transcript?: Buffer;
  e2Private?: KeyObject;
  device?: Dict | null;
  cipher?: crypto.FrameCipher;
  tasks: Map<string, AbortController>;
  closed: boolean;
}

interface State {
  server: ReturnType<typeof Bun.serve> | null;
  port: number;
  mainPort: number;
  token: string;
  error: string;
  started: number;
  conns: number;
}

const STATE: State = {
  server: null, port: 0, mainPort: 0, token: "", error: "", started: 0, conns: 0,
};

function safe<T>(fn: () => T, def: T): T {
  try {
    return fn();
  } catch {
    return def;
  }
}

function deviceDays(): number {
  try {
    const raw = loadConfig()["mobile_device_days"];
    const n = Number(raw ?? 180);
    return Number.isFinite(n) && n ? Math.trunc(n) : 180;
  } catch {
    return 180;
  }
}

export function status(): Dict {
  const running = Boolean(STATE.server);
  const port = running ? STATE.port : 0;
  return {
    running,
    port,
    main_port: STATE.mainPort,
    url: running ? `https://${lan.lanIp() || "127.0.0.1"}:${port}` : "",
    lan_ip: lan.lanIp(),
    error: STATE.error,
    connections: STATE.conns,
    started: STATE.started,
  };
}

// ---------------- 静态壳 ----------------

function securityHeaders(headers: Headers): void {
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("X-Frame-Options")) headers.set("X-Frame-Options", "DENY");
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer");
  if (!headers.has("Content-Security-Policy")) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
      + "img-src 'self' data: blob:; connect-src 'self'; media-src 'self' blob:; "
      + "font-src 'self'; base-uri 'none'; form-action 'none'",
    );
  }
  headers.set("Cache-Control", "no-store");
}

function file(name: string, cache = "no-store"): Response {
  const shared = name === "common.js" || name === "markdown.js"
    || name === "vendor/dompurify/purify.min.js";
  const full = shared ? join(WEB_DIR, name) : join(M_DIR, name);
  let body: Uint8Array;
  try {
    body = readFileSync(full);
  } catch {
    return new Response("not found", { status: 404 });
  }
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
  const headers = new Headers();
  if (MIME[ext]) headers.set("Content-Type", MIME[ext]);
  headers.set("Cache-Control", cache);
  securityHeaders(headers);
  return new Response(body, { headers });
}

function json(obj: unknown, code = 200): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  securityHeaders(headers);
  return new Response(JSON.stringify(obj), { status: code, headers });
}

function handleHttp(req: Request): Response {
  const url = new URL(req.url);
  const path = url.pathname;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("not found", { status: 404 });
  }
  if (path === "/" || path === "/index.html") return file("index.html");
  if (path === "/ca.crt") {
    const headers = new Headers({
      "Content-Type": "application/x-x509-ca-cert",
      "Content-Disposition": 'attachment; filename="gm-mobile-ca.crt"',
    });
    securityHeaders(headers);
    return new Response(ca.caPem(), { headers });
  }
  if (path === "/handshake.json") {
    const ident = identity.getIdentity();
    return json({
      v: PROTOCOL_VERSION,
      ...ident.publicInfo(),
      ca_fingerprint: safe(() => ca.caFingerprint(), ""),
      lan_ip: lan.lanIp(),
    });
  }
  const name = path.replace(/^\/+/, "");
  if (!STATIC_FILES.has(name)) return new Response("not found", { status: 404 });
  const cache = name === "sw.js" || name === "manifest.webmanifest" ? "no-cache" : "no-store";
  return file(name, cache);
}

// ---------------- WebSocket 会话 ----------------

function sendJson(ws: ServerWebSocket<Conn>, obj: unknown): void {
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    /* 连接已断 */
  }
}

function sendFrame(ws: ServerWebSocket<Conn>, kind: number, obj: unknown): void {
  const cipher = ws.data.cipher;
  if (!cipher || ws.data.closed) return;
  try {
    ws.send(cipher.seal(kind, crypto.jpack(obj)));
  } catch {
    /* 连接已断 */
  }
}

function reject(ws: ServerWebSocket<Conn>, message: string): void {
  sendJson(ws, { t: "error", error: message });
  try {
    ws.close();
  } catch {
    /* ignore */
  }
}

function b64(raw: Uint8Array): string {
  return Buffer.from(raw).toString("base64");
}

function parseJson(raw: string): Dict {
  try {
    const obj = JSON.parse(raw) as unknown;
    return isDict(obj) ? obj : {};
  } catch {
    return {};
  }
}

function loadPub(text: string): KeyObject | null {
  try {
    const der = Buffer.from(String(text ?? ""), "base64");
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    return null;
  }
}

function startFrames(ws: ServerWebSocket<Conn>, shared: Uint8Array): void {
  const conn = ws.data;
  if (!conn.transcript || !conn.e2Private) return;
  const e1 = conn.e1 ?? "";
  const e1Pub = loadPub(e1);
  if (!e1Pub) return;
  const [c2s, s2c, c2sPrefix, s2cPrefix] = crypto.deriveSessionKeys(shared, conn.transcript);
  conn.cipher = new crypto.FrameCipher(s2c, c2s, s2cPrefix, c2sPrefix);
  conn.state = "ready";
}

function reqSignatureOk(device: Dict | null | undefined, req: Dict, body: Buffer): boolean {
  if (!device) return false;
  try {
    const ts = Number(req["ts"] ?? 0);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 120) return false;
    const sig = Buffer.from(String(req["sig"] ?? ""), "base64");
    const digest = createHash("sha256").update(body).digest("hex");
    const msg = `${device["id"]}\n${String(req["method"] ?? "").toUpperCase()}`
      + `\n${String(req["path"] ?? "")}\n${Math.trunc(ts)}\n${digest}`;
    return devices.verifySignature(device, Buffer.from(msg, "utf8"), sig);
  } catch {
    return false;
  }
}

async function proxy(
  ws: ServerWebSocket<Conn>, req: Dict, controller: AbortController,
): Promise<void> {
  const conn = ws.data;
  const rid = String(req["id"] ?? "");
  const method = String(req["method"] ?? "POST").toUpperCase();
  const path = String(req["path"] ?? "");
  if (!policy.allowed(method, path)) {
    audit.record("api_denied", { ip: conn.peer, device: conn.device?.["id"], path });
    sendFrame(ws, crypto.T_ERROR, { id: rid, error: "该接口不在移动端白名单内" });
    return;
  }
  let body: Buffer;
  try {
    body = Buffer.from(String(req["body"] ?? ""), "base64");
  } catch {
    sendFrame(ws, crypto.T_ERROR, { id: rid, error: "请求体编码错误" });
    return;
  }
  if (body.length > policy.MAX_BODY) {
    sendFrame(ws, crypto.T_ERROR, { id: rid, error: "请求体过大" });
    return;
  }
  if (policy.isSensitive(path) && !reqSignatureOk(conn.device, req, body)) {
    audit.record("api_denied", {
      ip: conn.peer, device: conn.device?.["id"], path, reason: "unsigned",
    });
    sendFrame(ws, crypto.T_ERROR, { id: rid, error: "敏感操作需要设备签名" });
    return;
  }

  const url = `http://127.0.0.1:${conn.mainPort}${path}`;
  const headers: Record<string, string> = { "X-Auth-Token": conn.token };
  // 只放行一个自定义头：语音识别需要采样率（其余头一律忽略）
  const extra = isDict(req["headers"]) ? req["headers"] : {};
  const sampleRate = String(extra["X-Sample-Rate"] ?? "").trim();
  if (/^\d+$/.test(sampleRate)) headers["X-Sample-Rate"] = sampleRate;
  if (body.length) {
    headers["Content-Type"] = path === "/api/stt" ? "application/octet-stream" : "application/json";
  }
  try {
    const resp = await fetch(url, {
      method,
      headers,
      body: body.length ? body : undefined,
      signal: controller.signal,
    });
    sendFrame(ws, crypto.T_RES_HEAD, {
      id: rid, status: resp.status, ctype: resp.headers.get("Content-Type") ?? "",
    });
    if (resp.body) {
      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          sendFrame(ws, crypto.T_RES_CHUNK, { id: rid, data: b64(value) });
        }
      }
    }
    sendFrame(ws, crypto.T_RES_END, { id: rid });
  } catch (e) {
    if (controller.signal.aborted) {
      sendFrame(ws, crypto.T_ERROR, { id: rid, error: "已取消" });
      return;
    }
    sendFrame(ws, crypto.T_ERROR, { id: rid, error: `转发失败：${(e as Error).message}` });
  }
}

function handleBinary(ws: ServerWebSocket<Conn>, msg: Uint8Array): void {
  const conn = ws.data;
  if (!conn.cipher) return;
  let kind: number;
  let payload: Buffer;
  try {
    [kind, payload] = conn.cipher.open(msg);
  } catch (e) {
    audit.record("frame_rejected", { ip: conn.peer, reason: (e as Error).message });
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    return;
  }
  if (kind === crypto.T_PING) {
    sendFrame(ws, crypto.T_PONG, {});
    return;
  }
  if (kind === crypto.T_CANCEL) {
    const req = crypto.junpack(payload);
    const ctrl = conn.tasks.get(String(req["id"] ?? ""));
    if (ctrl) ctrl.abort();
    return;
  }
  if (kind !== crypto.T_REQ) return;
  const req = crypto.junpack(payload);
  const rid = String(req["id"] ?? "");
  if (!rid || conn.tasks.has(rid)) return;
  if (conn.tasks.size >= 4) {
    sendFrame(ws, crypto.T_ERROR, { id: rid, error: "并发请求过多" });
    return;
  }
  const ctrl = new AbortController();
  conn.tasks.set(rid, ctrl);
  void proxy(ws, req, ctrl).finally(() => conn.tasks.delete(rid));
}

async function handleAuth(ws: ServerWebSocket<Conn>, raw: string): Promise<void> {
  const conn = ws.data;
  const auth = parseJson(raw);
  if (String(auth["t"] ?? "") !== "auth" || !conn.transcript || !conn.e2Private) {
    reject(ws, "握手未完成");
    return;
  }
  const e1 = conn.e1 ?? "";
  const e1Pub = loadPub(e1);
  if (!e1Pub) {
    reject(ws, "公钥参数不正确");
    return;
  }
  if (conn.mode === "pair") {
    let proof = Buffer.alloc(0);
    try {
      proof = Buffer.from(String(auth["proof"] ?? ""), "base64");
    } catch {
      /* 空证明 */
    }
    const [ok, why] = pairing.verifyProof(conn.ticketId ?? "", conn.transcript, proof);
    if (!ok) {
      audit.record("pair_failed", { ip: conn.peer, reason: why });
      reject(ws, "配对校验失败：" + why);
      return;
    }
    const name = String(auth["name"] ?? "手机").slice(0, 64);
    const platform = String(auth["platform"] ?? "").slice(0, 32);
    const signPub = String(auth["sign_pub"] ?? "");
    if (!signPub) {
      reject(ws, "缺少设备公钥");
      return;
    }
    const sas = crypto.sasCode(conn.transcript);
    const ticketId = conn.ticketId ?? "";
    pairing.addPending({
      pair_id: ticketId, name, sas, created: Date.now() / 1000,
      sign_pub: signPub, platform,
    });
    audit.record("pair_request", { ip: conn.peer, name, sas });
    try {
      publish({ type: "mobile_pair", pair_id: ticketId, name, sas });
    } catch {
      /* 事件总线不可用不影响配对 */
    }
    sendJson(ws, { t: "waiting", sas });
    const decision = await pairing.waitDecision(ticketId, 120);
    if (!decision) {
      audit.record("pair_denied", { ip: conn.peer, name });
      sendJson(ws, { t: "denied", error: "桌面未确认配对" });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return;
    }
    const device = devices.addDevice(name, signPub, platform, deviceDays());
    audit.record("pair_ok", { ip: conn.peer, name, device: device["id"] });
    sendJson(ws, { t: "paired", device_id: device["id"], name: device["name"] });
    conn.device = device;
  } else {
    const device = devices.get(conn.deviceId ?? "");
    if (!devices.isActive(device)) {
      audit.record("connect_rejected", {
        ip: conn.peer, device: conn.deviceId, reason: "not active",
      });
      reject(ws, "设备未授权或已过期");
      return;
    }
    let sig = Buffer.alloc(0);
    try {
      sig = Buffer.from(String(auth["sig"] ?? ""), "base64");
    } catch {
      /* 空签名 */
    }
    if (!devices.verifySignature(device, conn.transcript, sig)) {
      audit.record("connect_rejected", {
        ip: conn.peer, device: conn.deviceId, reason: "bad signature",
      });
      reject(ws, "设备签名校验失败");
      return;
    }
    devices.touch(conn.deviceId ?? "");
    audit.record("connect", { ip: conn.peer, device: conn.deviceId });
    sendJson(ws, { t: "ready", device_id: conn.deviceId });
    conn.device = device;
  }
  const shared = diffieHellman({
    privateKey: conn.e2Private,
    publicKey: e1Pub,
  });
  startFrames(ws, shared);
}

function handleHello(ws: ServerWebSocket<Conn>, raw: string): void {
  const conn = ws.data;
  const hello = parseJson(raw);
  if (String(hello["t"] ?? "") !== "hello" || Number(hello["v"] ?? 0) !== PROTOCOL_VERSION) {
    reject(ws, "协议版本不匹配");
    return;
  }
  const mode = String(hello["mode"] ?? "");
  if (mode !== "pair" && mode !== "connect") {
    reject(ws, "未知的握手模式");
    return;
  }
  const e1 = String(hello["e1"] ?? "");
  const cnonce = String(hello["cnonce"] ?? "");
  try {
    if (!loadPub(e1)) throw new Error("pub");
    if (Buffer.from(cnonce, "base64").length < 16) throw new Error("nonce");
  } catch {
    reject(ws, "公钥参数不正确");
    return;
  }
  const pair = dlKeyPair();
  const e2Pub = identity.spkiB64(pair.publicKey);
  const sid = b64(randomBytes(12));
  conn.mode = mode;
  conn.deviceId = String(hello["device_id"] ?? "");
  conn.ticketId = String(hello["ticket_id"] ?? "");
  conn.e1 = e1;
  conn.cnonce = cnonce;
  conn.e2Private = pair.privateKey;
  const fields: Dict = {
    v: PROTOCOL_VERSION, mode, sid, device_id: conn.deviceId,
    e1, e2: e2Pub, cnonce, snonce: b64(conn.snonce), fp: conn.ident.fingerprint,
  };
  conn.transcript = crypto.transcriptBytes(fields);
  conn.state = "challenge";
  sendJson(ws, {
    t: "challenge", sid, e2: e2Pub,
    sig: b64(conn.ident.sign(conn.transcript)),
    fp: conn.ident.fingerprint,
  });
}

/** 生成 ECDH P-256 临时密钥对。 */
function dlKeyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

// ---------------- 启停 ----------------

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (v: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(300);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

/** 启动网关；返回 status()。已在运行则直接返回。 */
export async function start(port: number, mainPort: number, token: string): Promise<Dict> {
  if (STATE.server) return status();
  if (port && await portInUse(port)) {
    STATE.error = `端口 ${Math.trunc(port)} 已被占用，请在设置里换一个端口`;
    return status();
  }
  let tls: { cert: string; key: string };
  try {
    tls = ca.tlsOptions(lan.candidateIps());
  } catch (e) {
    STATE.error = `网关启动失败：${(e as Error).message}`;
    return status();
  }
  try {
    const server = Bun.serve<Conn>({
      // 绑局域网网卡 IP（docs/MOBILE_REMOTE_DESIGN.md：不是 0.0.0.0）；无局域网地址时回环兜底
      hostname: lan.lanIp() || "127.0.0.1",
      port,
      tls,
      idleTimeout: 120,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/ws") {
          const conn: Conn = {
            state: "hello",
            mainPort: Math.trunc(mainPort),
            token: String(token),
            peer: req.headers.get("x-forwarded-for") ?? "local",
            ident: identity.getIdentity(),
            snonce: randomBytes(32),
            tasks: new Map(),
            closed: false,
          };
          if (srv.upgrade(req, { data: conn })) return undefined;
          return new Response("upgrade failed", { status: 500 });
        }
        return handleHttp(req);
      },
      websocket: {
        open(ws: ServerWebSocket<Conn>) {
          STATE.conns += 1;
          const conn = ws.data;
          sendJson(ws, {
            t: "hello", v: PROTOCOL_VERSION, fp: conn.ident.fingerprint,
            sign_pub: conn.ident.signPub, dh_pub: conn.ident.dhPub,
            snonce: b64(conn.snonce),
          });
        },
        message(ws: ServerWebSocket<Conn>, msg) {
          const conn = ws.data;
          if (typeof msg === "string") {
            if (conn.state === "hello") handleHello(ws, msg);
            else if (conn.state === "challenge") {
              handleAuth(ws, msg).catch((e) => reject(ws, (e as Error).message));
            }
          } else {
            handleBinary(ws, msg);
          }
        },
        close(ws: ServerWebSocket<Conn>) {
          const conn = ws.data;
          conn.closed = true;
          for (const ctrl of conn.tasks.values()) ctrl.abort();
          conn.tasks.clear();
          STATE.conns = Math.max(0, STATE.conns - 1);
        },
      },
    });
    STATE.server = server;
    STATE.port = server.port ?? 0;
    STATE.mainPort = Math.trunc(mainPort);
    STATE.token = String(token);
    STATE.error = "";
    STATE.started = Date.now() / 1000;
  } catch (e) {
    STATE.error = `网关启动失败：${(e as Error).message}`;
    STATE.server = null;
    STATE.port = 0;
  }
  await sleep(0);
  return status();
}

export async function stop(): Promise<Dict> {
  const server = STATE.server;
  STATE.server = null;
  if (server) {
    try {
      await server.stop(true);
    } catch {
      /* ignore */
    }
  }
  STATE.port = 0;
  STATE.conns = 0;
  return status();
}

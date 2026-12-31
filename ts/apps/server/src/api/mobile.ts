/**
 * 手机访问管理接口。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { loadConfig, saveConfig } from "../domain/config.ts";
import { currentContext } from "../domain/context.ts";
import { loadSessions, slimSessions } from "../domain/sessions.ts";
import { snapshot as sessionSnapshot } from "../domain/sessionStatus.ts";
import { mainPort, serverToken } from "../domain/runtime.ts";
import type { Dict } from "../domain/mobile/types.ts";
import { DEFAULT_PORT, ensureDir } from "../domain/mobile/common.ts";
import * as audit from "../domain/mobile/audit.ts";
import * as ca from "../domain/mobile/ca.ts";
import * as devices from "../domain/mobile/devices.ts";
import * as gateway from "../domain/mobile/gateway.ts";
import * as identity from "../domain/mobile/identity.ts";
import * as lan from "../domain/mobile/lan.ts";
import * as pairing from "../domain/mobile/pairing.ts";
function cfg(): Dict {
  return loadConfig();
}
function savePatch(patch: Dict): void {
  const next = loadConfig();
  Object.assign(next, patch);
  saveConfig(next);
}
function portCfg(): number {
  const raw = cfg()["mobile_port"];
  if (raw === null || raw === undefined) return DEFAULT_PORT;
  const port = Math.trunc(Number(raw));
  if (!Number.isFinite(port) || port < 0 || port > 65535) return DEFAULT_PORT;
  return port;
}
function statusPayload(): Dict {
  const st = gateway.status();
  const fw = lan.firewallStatus();
  return {
    ok: true, enabled: Boolean(cfg()["mobile_enabled"]), port: portCfg(), gateway: st, lan_ip: lan.lanIp(),
    candidates: lan.candidateIps(), firewall: fw, admin: lan.isAdmin(), fingerprint: identity.getIdentity().fingerprint,
    ca_fingerprint: ca.existingFingerprint(), devices: devices.listAll(), pending: pairing.listPending(),
    accepts_https: Boolean(st["running"]),
  };
}
route("/api/mobile/status", ["GET", "POST"])(async (h) => {
  return jsonResponse(statusPayload(), 200, h.req);
});
route("/api/mobile/enable")(async (h) => {
  const port = portCfg();
  const st = await gateway.start(port, mainPort(), serverToken());
  if (!st["running"]) {
    return jsonResponse({
      ok: false, error: st["error"] || "网关启动失败", gateway: st, firewall: {},
    }, 500, h.req);
  }
  savePatch({ mobile_enabled: true });
  const fw = lan.ensureFirewall(Number(st["port"]) || port);
  audit.record("gateway_start", { port: st["port"], lan_ip: lan.lanIp() });
  return jsonResponse({...statusPayload(),
    firewall: { ...lan.firewallStatus(), message: fw["message"] ?? "" },
  }, 200, h.req);
});
route("/api/mobile/disable")(async (h) => {
  const st = await gateway.stop();
  pairing.clearPending();
  savePatch({ mobile_enabled: false });
  audit.record("gateway_stop");
  return jsonResponse({ ...statusPayload(), gateway: st }, 200, h.req);
});
route("/api/mobile/firewall")(async (h) => {
  const st = gateway.status();
  if (!st["running"]) {
    return jsonResponse({ ok: false, error: "网关未启动" }, 409, h.req);
  }
  const res = lan.ensureFirewall(Number(st["port"]) || portCfg());
  return jsonResponse({
    ok: Boolean(res["ok"]), result: res, firewall: lan.firewallStatus(),
  }, 200, h.req);
});
route("/api/mobile/pair/start")(async (h) => {
  const st = gateway.status();
  if (!st["running"]) {
    return jsonResponse({ ok: false, error: "请先开启手机访问" }, 409, h.req);
  }
  let ticket: Dict;
  try {
    ticket = pairing.createTicket();
  } catch (e) {
    if (e instanceof pairing.PairingError) {
      return jsonResponse({ ok: false, error: e.message }, 429, h.req);
    }
    throw e;
  }
  const ident = identity.getIdentity();
  const base = String(st["url"] || `https://${lan.lanIp()}:${Number(st["port"]) || portCfg()}`);
  const body = await h.body();
  const name = String(body["name"] ?? "").trim();
  const payload = pairing.pairUrl(base, ident.fingerprint, ticket, name);
  let svg: string;
  try {
    svg = await pairing.qrSvg(payload);
  } catch (e) {
    return jsonResponse({ ok: false, error: (e as Error).message }, 500, h.req);
  }
  audit.record("pair_ticket", { pair_id: ticket["pair_id"] });
  return jsonResponse({
    ok: true, payload, qr_svg: svg, expires: ticket["expires"],
    ttl: Math.trunc(Number(ticket["expires"]) - Date.now() / 1000), fingerprint: ident.fingerprint, url: base,
    ca_fingerprint: ca.caFingerprint(),
  }, 200, h.req);
});
route("/api/mobile/pair/pending")(async (h) => {
  return jsonResponse({ ok: true, pending: pairing.listPending() }, 200, h.req);
});
route("/api/mobile/pair/confirm")(async (h) => {
  const body = await h.body();
  const pairId = String(body["pair_id"] ?? "");
  const ok = pairing.resolve(pairId, Boolean(body["ok"]));
  audit.record("pair_confirm", { pair_id: pairId, allow: Boolean(body["ok"]) });
  return jsonResponse({ ok }, 200, h.req);
});
route("/api/mobile/devices")(async (h) => {
  return jsonResponse({ ok: true, devices: devices.listAll() }, 200, h.req);
});
route("/api/mobile/revoke")(async (h) => {
  const body = await h.body();
  const did = String(body["device_id"] ?? "");
  const ok = devices.revoke(did);
  if (ok) audit.record("device_revoked", { device: did });
  return jsonResponse({ ok, devices: devices.listAll() }, 200, h.req);
});
route("/api/mobile/revoke-all")(async (h) => {
  devices.revokeAll();
  audit.record("device_revoked_all");
  return jsonResponse({ ok: true, devices: devices.listAll() }, 200, h.req);
});
route("/api/mobile/audit")(async (h) => {
  const body = await h.body();
  const raw = body["limit"];
  let limit = 200;
  if (raw !== null && raw !== undefined && raw !== "") {
    const n = Math.trunc(Number(raw));
    if (Number.isFinite(n)) limit = n;
  }
  return jsonResponse({
    ok: true, items: audit.tail(Math.max(1, Math.min(1000, limit))),
  }, 200, h.req);
});
route("/api/mobile/reset")(async (h) => {
  // 重置桌面身份并吊销全部设备（所有手机都要重新配对）
  await gateway.stop();
  pairing.clearPending();
  devices.reset();
  identity.resetIdentity();
  savePatch({ mobile_enabled: false });
  audit.record("identity_reset");
  return jsonResponse(statusPayload(), 200, h.req);
});
route("/api/mobile/state")(async (h) => {
  // 给网关用的脱敏状态：不含 config / API Key / 用户画像
  const data = loadSessions();
  return jsonResponse({
    ok: true, sessions: slimSessions(data), context: currentContext(data), streaming: [], pending: sessionSnapshot(),
    mobile: {
      fingerprint: identity.getIdentity().fingerprint, lan_ip: lan.lanIp(),
    },
  }, 200, h.req);
});
/* UX-21 跨端交接：手机端把「最近查看的会话 + 未发送草稿 + 待处理」同步到本机，
   桌面端读同一份状态显示「在桌面继续」。只存交接所需的最小字段，7 天过期。 */
const HANDOFF_FILE = join(DATA_DIR, "mobile", "handoff.json");
const HANDOFF_TTL = 7 * 86400;
function readHandoff(): Dict | null {
  try {
    if (!existsSync(HANDOFF_FILE)) return null;
    const raw = JSON.parse(readFileSync(HANDOFF_FILE, "utf8")) as Dict;
    if (!raw || typeof raw !== "object") return null;
    const ts = Number(raw["updated_at"] ?? 0);
    if (!Number.isFinite(ts) || !ts) return null;
    if (Date.now() / 1000 - ts > HANDOFF_TTL) return null;
    return raw;
  } catch {
    return null;
  }
}
function writeHandoff(next: Dict | null): void {
  try {
    ensureDir();
    writeFileSync(HANDOFF_FILE, JSON.stringify(next ?? {}), "utf8");
  } catch { /* 交接写入失败不影响聊天 / 审批主流程 */ }
}
route("/api/mobile/handoff", ["GET", "POST"])(async (h) => {
  let body: Dict = {};
  try {
    const parsed = await h.body();
    if (parsed && typeof parsed === "object") body = parsed as Dict;
  } catch {
    body = {};
  }
  const op = String(body["op"] ?? (h.req.method === "GET" ? "get" : "set"));
  if (op === "get") return jsonResponse({ ok: true, handoff: readHandoff() }, 200, h.req);
  if (op === "clear") {
    writeHandoff(null);
    return jsonResponse({ ok: true, handoff: null }, 200, h.req);
  }
  const strOf = (v: unknown, max: number): string => String(v ?? "").slice(0, max);
  const next: Dict = {
    session_id: strOf(body["session_id"], 128).trim(),
    session_title: strOf(body["session_title"], 200).trim() || "会话",
    draft: strOf(body["draft"], 20000),
    from: strOf(body["from"], 16) || "mobile",
    pending_count: Math.max(0, Math.min(99, Math.trunc(Number(body["pending_count"] ?? 0)) || 0)),
    pending_kind: strOf(body["pending_kind"], 32),
    updated_at: Math.floor(Date.now() / 1000),
  };
  if (!next["session_id"] && !next["draft"]) {
    const prev = readHandoff();
    if (prev) return jsonResponse({ ok: true, handoff: prev }, 200, h.req);
  }
  writeHandoff(next);
  return jsonResponse({ ok: true, handoff: next }, 200, h.req);
});

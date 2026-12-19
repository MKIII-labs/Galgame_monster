/**
 * 手机远控管理接口验证（TS 单侧）：状态 / 启停 / 配对票据 / 设备 / 审计 / 脱敏状态。
 * 网关会真实生成 TLS 证书并监听 0.0.0.0；用 127.0.0.1 自签访问验证 HTTPS 壳。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/mobile-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "mobile-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-mobile-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ mobile_port: 0 }, null, 2), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env,
    GM_PORT: "0",
    GM_TOKEN: TOKEN,
    GM_DATA_DIR: dataDir,
    // 测试环境不弹 UAC
    GM_MOBILE_NO_ELEVATE: "1",
  },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function get(base: string, path: string): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function tlsGet(url: string, timeout = 120_000): Promise<Response> {
  return fetch(url, {
    tls: { rejectUnauthorized: false },
    signal: AbortSignal.timeout(timeout),
  } as unknown as RequestInit);
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---------------------------------------------------------------- 未开启
  const st0 = await get(base, "/api/mobile/status");
  const gw0 = (st0["gateway"] as Dict) ?? {};
  check("初始状态", st0["ok"] === true && st0["enabled"] === false
    && gw0["running"] === false && st0["accepts_https"] === false
    && st0["port"] === 0 && Array.isArray(st0["candidates"])
    && st0["devices"] instanceof Array && st0["pending"] instanceof Array,
  JSON.stringify(st0).slice(0, 300));
  check("身份指纹格式", /^[A-Z2-7]{4}(-[A-Z2-7]{4}){4}$/.test(String(st0["fingerprint"])),
    String(st0["fingerprint"]));
  check("未生成根证书", st0["ca_fingerprint"] === "", String(st0["ca_fingerprint"]));

  const fw409 = await post(base, "/api/mobile/firewall");
  check("网关未启动时防火墙 409", fw409["__status"] === 409
    && fw409["error"] === "网关未启动", JSON.stringify(fw409));

  const pair409 = await post(base, "/api/mobile/pair/start", { name: "Pixel" });
  check("未开启时配对 409", pair409["__status"] === 409
    && pair409["error"] === "请先开启手机访问", JSON.stringify(pair409));

  const devices0 = await post(base, "/api/mobile/devices");
  check("设备表为空", devices0["ok"] === true && (devices0["devices"] as Dict[]).length === 0,
    JSON.stringify(devices0));

  const revokeMissing = await post(base, "/api/mobile/revoke", { device_id: "d_nope" });
  check("撤销不存在的设备", revokeMissing["ok"] === false, JSON.stringify(revokeMissing));

  const revokeAll0 = await post(base, "/api/mobile/revoke-all");
  check("全部撤销", revokeAll0["ok"] === true, JSON.stringify(revokeAll0));

  const state0 = await post(base, "/api/mobile/state");
  const mobile0 = (state0["mobile"] as Dict) ?? {};
  check("脱敏状态", state0["ok"] === true && Array.isArray(state0["streaming"])
    && Boolean(state0["pending"]) && Boolean(state0["sessions"])
    && mobile0["fingerprint"] === st0["fingerprint"]
    && !("config" in state0) && !("profile" in state0),
  JSON.stringify(state0).slice(0, 300));

  // ---------------------------------------------------------------- 开启
  const enabled = await post(base, "/api/mobile/enable");
  const gw1 = (enabled["gateway"] as Dict) ?? {};
  const fw1 = (enabled["firewall"] as Dict) ?? {};
  check("开启手机访问", enabled["__status"] === 200 && enabled["enabled"] === true
    && gw1["running"] === true && Number(gw1["port"]) > 0 && enabled["accepts_https"] === true,
  JSON.stringify(enabled).slice(0, 300));
  check("根证书已生成", String(enabled["ca_fingerprint"]).split(":").length === 32,
    String(enabled["ca_fingerprint"]).slice(0, 40));
  check("防火墙结果带命令", fw1["supported"] === true && typeof fw1["message"] === "string",
    JSON.stringify(fw1));

  const gwPort = Number(gw1["port"]);
  // 网关按设计只绑当前 Wi-Fi 网卡的局域网 IP；无局域网地址时回环兜底
  const gwHost = String(gw1["lan_ip"] || "127.0.0.1");
  let hsResp: Response | null = null;
  for (let i = 0; i < 50; i += 1) {
    try {
      hsResp = await tlsGet(`https://${gwHost}:${gwPort}/handshake.json`);
      break;
    } catch {
      await Bun.sleep(100);
    }
  }
  if (!hsResp) throw new Error(`手机网关未在 5 秒内开始监听：${gwHost}:${gwPort}`);
  const hs = await hsResp.json() as Dict;
  check("网关握手", hsResp.status === 200 && hs["v"] === 1
    && hs["fingerprint"] === st0["fingerprint"]
    && typeof hs["sign_pub"] === "string" && typeof hs["dh_pub"] === "string"
    && String(hs["ca_fingerprint"]).split(":").length === 32, JSON.stringify(hs).slice(0, 300));

  const caResp = await tlsGet(`https://${gwHost}:${gwPort}/ca.crt`);
  check("下载根证书", caResp.status === 200
    && String(caResp.headers.get("content-type")).includes("x-x509-ca-cert")
    && (await caResp.text()).includes("BEGIN CERTIFICATE"));

  const shellResp = await tlsGet(`https://${gwHost}:${gwPort}/`);
  check("移动端静态壳", shellResp.status === 200
    && (await shellResp.text()).includes("<html"), String(shellResp.status));
  const mdResp = await tlsGet(`https://${gwHost}:${gwPort}/markdown.js`);
  check("移动端共享 markdown", mdResp.status === 200
    && (await mdResp.text()).includes("safeRenderMarkdown"), String(mdResp.status));
  const purifyResp = await tlsGet(`https://${gwHost}:${gwPort}/vendor/dompurify/purify.min.js`);
  check("移动端共享 DOMPurify", purifyResp.status === 200, String(purifyResp.status));

  const missingResp = await tlsGet(`https://${gwHost}:${gwPort}/secret.txt`);
  check("网关只服务白名单静态文件", missingResp.status === 404, String(missingResp.status));

  const statusOn = await post(base, "/api/mobile/status");
  check("开启后状态", statusOn["enabled"] === true
    && (statusOn["gateway"] as Dict)?.["running"] === true
    && statusOn["firewall"] !== undefined, JSON.stringify(statusOn).slice(0, 300));

  // ---------------------------------------------------------------- 配对 / 防火墙
  const ticket = await post(base, "/api/mobile/pair/start", { name: "Pixel 8" });
  check("生成配对二维码", ticket["ok"] === true
    && String(ticket["payload"]).startsWith("https://")
    && String(ticket["payload"]).includes("#v=1&fp=")
    && String(ticket["payload"]).includes("&n=Pixel%208")
    && String(ticket["qr_svg"]).startsWith("<svg")
    && Number(ticket["ttl"]) > 0 && Number(ticket["ttl"]) <= 300
    && String(ticket["ca_fingerprint"]).split(":").length === 32,
  JSON.stringify(ticket).slice(0, 300));

  const pending = await post(base, "/api/mobile/pair/pending");
  check("待确认列表为空", pending["ok"] === true
    && (pending["pending"] as Dict[]).length === 0, JSON.stringify(pending));

  const confirmBad = await post(base, "/api/mobile/pair/confirm", { pair_id: "nope", ok: true });
  check("确认不存在的配对", confirmBad["ok"] === false, JSON.stringify(confirmBad));

  const fw = await post(base, "/api/mobile/firewall");
  const result = (fw["result"] as Dict) ?? {};
  check("防火墙命令限定子网", fw["ok"] === false
    && String(result["command"]).includes("localsubnet")
    && String(result["command"]).includes("private,public")
    && String(result["command"]).includes(String(gwPort))
    && (fw["firewall"] as Dict)?.["supported"] === true, JSON.stringify(fw).slice(0, 300));

  // ---------------------------------------------------------------- 关闭 / 审计 / 重置
  const disabled = await post(base, "/api/mobile/disable");
  check("关闭手机访问", disabled["enabled"] === false
    && (disabled["gateway"] as Dict)?.["running"] === false, JSON.stringify(disabled).slice(0, 300));

  const closedResp = await tlsGet(`https://${gwHost}:${gwPort}/handshake.json`, 3000)
    .then(() => "open")
    .catch(() => "closed");
  check("关闭后端口不再响应", closedResp === "closed", closedResp);

  const reset = await post(base, "/api/mobile/reset");
  check("重置身份", reset["enabled"] === false
    && String(reset["fingerprint"]) !== String(st0["fingerprint"])
    && (reset["devices"] as Dict[]).length === 0, JSON.stringify(reset).slice(0, 300));

  const auditOut = await post(base, "/api/mobile/audit", { limit: 50 });
  const actions = ((auditOut["items"] as Dict[]) ?? []).map((x) => String(x["action"]));
  check("审计动作齐全", ["identity_reset", "gateway_stop", "pair_ticket", "gateway_start"]
    .every((a) => actions.includes(a)), JSON.stringify(actions));

  const auditClamp = await post(base, "/api/mobile/audit", { limit: "bad" });
  check("审计 limit 非法时回落 200", auditClamp["ok"] === true
    && Array.isArray(auditClamp["items"]), JSON.stringify(auditClamp).slice(0, 200));

  if (failures.length) {
    console.log("FAIL mobile-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   mobile-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});

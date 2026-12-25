/**
 * Host 校验回归：首屏 / 静态资源 / API 都必须拒绝非本机 Host。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/host-guard.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "host-guard-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-host-guard-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  ui_mode: "solo",
  chat_api_key: "sk-secret-chat",
  search_api_key: "sk-secret-search",
  chat_presets: { test: { url: "https://example.com", model: "m", api_key: "sk-secret-preset" } },
}), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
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

/** 用原始 HTTP 请求，确保 Host 头不被 fetch 客户端改写。 */
function rawGet(port: number, path: string, host: string, token = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => {
      const auth = token ? `X-Auth-Token: ${token}\r\n` : "";
      sock.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${auth}`
        + "Connection: close\r\n\r\n",
      );
    });
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("timeout")); }, 15_000);
    sock.on("data", (d) => { buf += d.toString("utf8"); });
    sock.on("end", () => { clearTimeout(timer); resolve(buf); });
    sock.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function statusOf(raw: string): number {
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(raw);
  return m ? Number(m[1]) : 0;
}

async function main(): Promise<void> {
  const port = await waitPort();

  const evilHome = await rawGet(port, "/", "evil.example");
  check("Host=evil 首页 403", statusOf(evilHome) === 403, String(statusOf(evilHome)));

  const evilStatic = await rawGet(port, "/static/css/base.css", "evil.example");
  check("Host=evil 静态 403", statusOf(evilStatic) === 403, String(statusOf(evilStatic)));

  const okHome = await rawGet(port, "/", "127.0.0.1");
  check("Host=127 首页 200", statusOf(okHome) === 200, String(statusOf(okHome)));
  check("首页已注入 token", !okHome.includes("%%TOKEN%%") && okHome.includes("TOKEN__"));

  const okStatic = await rawGet(port, "/static/css/base.css", "localhost");
  check("Host=localhost 静态 200", statusOf(okStatic) === 200, String(statusOf(okStatic)));
  check("首页静态资源带版本参数", okHome.includes("/static/css/base.css?v="));
  check("首页注入按需资源版本表", okHome.includes("__GM_ASSET_V=") && okHome.includes("__gmAssetUrl"));
  check("版本表含动态资源（PDF.js / KaTeX / Monaco loader）",
    okHome.includes("/static/vendor/pdfjs/pdf.min.mjs")
    && okHome.includes("/static/vendor/katex/katex.min.css")
    && okHome.includes("/static/vendor/monaco/vs/loader.js"));
  const baseVer = /\/static\/css\/base\.css\?v=([^"']+)/.exec(okHome)?.[1] || "";
  const verStatic = await rawGet(port, `/static/css/base.css?v=${baseVer}`, "localhost");
  check("版本匹配静态资源 immutable 长缓存",
    statusOf(verStatic) === 200 && /cache-control:\s*public,\s*max-age=31536000,\s*immutable/i.test(verStatic));
  check("无版本静态资源仍 no-cache", /cache-control:\s*no-cache/i.test(okStatic));
  const fontPath = /url\((['"]?)(\/static\/vendor\/seti\/seti\.woff\?v=[^'")]+)\1\)/.exec(verStatic)?.[2] || "";
  const fontRes = fontPath ? await rawGet(port, fontPath, "localhost") : "";
  check("CSS 内字体 URL 版本化且命中 immutable",
    !!fontPath && statusOf(fontRes) === 200 && /cache-control:\s*public,\s*max-age=31536000,\s*immutable/i.test(fontRes));

  const evilApi = await rawGet(port, "/api/state", "evil.example", TOKEN);
  check("Host=evil API 403", statusOf(evilApi) === 403, String(statusOf(evilApi)));

  const okApi = await rawGet(port, "/api/state", "127.0.0.1", TOKEN);
  check("Host=127 API 200", statusOf(okApi) === 200, String(statusOf(okApi)));
  check("state 不含真实 key", !okApi.includes("sk-secret-chat")
    && !okApi.includes("sk-secret-search") && !okApi.includes("sk-secret-preset"));
  check("state 密钥已脱敏", (okApi.match(/"\*\*\*"/g) || []).length >= 3);

  if (failures.length) {
    console.log(`FAIL host-guard\n  - ${failures.join("\n  - ")}`);
    proc.kill();
    process.exit(1);
  }
  console.log("ok   host-guard");
  proc.kill();
  await Bun.sleep(400);
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 子进程还在退出，交给系统清理 */ }
}

await main();

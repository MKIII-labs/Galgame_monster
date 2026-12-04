/**
 * 诊断包接口：/api/diagnostics/export 生成 zip，含版本/环境/计数与脱敏日志。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/diagnostics-api.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { unzipSync } from "fflate";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "diagnostics-api-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-diagnostics-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "logs"), { recursive: true });

function write(rel: string, text: string): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, "utf8");
}

write("config.json", JSON.stringify({
  chat_kind: "openai",
  chat_model: "test-model",
  chat_api_key: "sk-should-not-leak-123456",
  search_api_key: "search-secret",
}));
write("app.log", "[启动] key=sk-should-not-leak-123456\npath=C:\\Users\\alice\\project\n");
write("logs/app.log", "Authorization: Bearer abcdefghijk\n正常日志\n");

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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/diagnostics/export`, {
    method: "POST",
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(30_000),
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  const cd = res.headers.get("Content-Disposition") || "";
  check("返回 zip", res.status === 200 && cd.includes(".zip")
    && (res.headers.get("Content-Type") || "").includes("zip"), `${res.status} ${cd}`);

  let files: Record<string, Uint8Array> = {};
  try {
    files = unzipSync(buf) as Record<string, Uint8Array>;
  } catch (e) {
    check("zip 可解压", false, (e as Error).message);
  }
  const text = (name: string): string =>
    files[name] ? new TextDecoder().decode(files[name]) : "";
  const manifest = JSON.parse(text("manifest.json") || "{}") as Dict;
  const rootVersion = JSON.parse(
    readFileSync(resolve(ROOT, "version.json"), "utf8"),
  ) as Dict;

  check("manifest 版本", manifest["app_version"] === rootVersion["version"],
    JSON.stringify(manifest));
  check("manifest 环境", Boolean(manifest["platform"]) && Boolean(manifest["bun"])
    && Boolean(manifest["counts"]), JSON.stringify(manifest));
  check("manifest 配置只留布尔", (manifest["config"] as Dict)?.["has_chat_key"] === true
    && !JSON.stringify(manifest).includes("sk-should-not-leak"), JSON.stringify(manifest));

  const appLog = text("logs/app.log");
  const serverLog = text("logs/server.log");
  check("应用日志已脱敏", appLog.includes("C:\\Users\\***")
    && !appLog.includes("sk-should-not-leak") && !appLog.includes("alice"), appLog);
  check("服务日志已脱敏", !serverLog.includes("abcdefghijk") && serverLog.includes("***"),
    serverLog);

  if (failures.length) {
    console.log("FAIL diagnostics-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   diagnostics-api");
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

void main();

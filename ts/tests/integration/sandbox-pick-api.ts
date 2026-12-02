/**
 * 目录选择框接口验证（TS 单侧）：用 GM_PICK_DIR_FAKE 避免真的弹窗。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/sandbox-pick-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "pick-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-pick-"));
const dataDir = resolve(tmpRoot, "data");
const pickDir = resolve(tmpRoot, "sandbox");
mkdirSync(dataDir, { recursive: true });
mkdirSync(pickDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({}), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env,
    GM_PORT: "0",
    GM_TOKEN: TOKEN,
    GM_DATA_DIR: dataDir,
    GM_PICK_DIR_FAKE: pickDir,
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
  return await res.json() as Dict;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const [a, b] = await Promise.all([
    post(base, "/api/sandbox/pick", { initial: "" }),
    post(base, "/api/sandbox/pick", { initial: "" }),
  ]);
  const rows = [a, b];
  const busy = rows.filter((r) => r["busy"] === true && r["path"] === "");
  const ok = rows.filter((r) => r["ok"] === true && r["path"] === pickDir);
  check("并发只开一个窗口", busy.length === 1 && ok.length === 1,
    JSON.stringify(rows));

  const again = await post(base, "/api/sandbox/pick", { initial: pickDir });
  check("再次选择", again["ok"] === true && again["path"] === pickDir
    && again["busy"] === false, JSON.stringify(again));

  if (failures.length) {
    console.log("FAIL sandbox-pick-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   sandbox-pick-api");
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

/**
 * 本地备份验证（TS 单侧）：
 * /api/backup/local/info、/api/backup/local（一键写入 data/backups）以及原导出接口回归。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/backup-local.ts
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "backup-local-token";
const SID = "s_local_backup";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-backup-local-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "notes"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", { theme: "light", chat_context_limit: 128000 });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "本地备份测试", updated_at: 1,
    messages: [{ role: "user", content: "hi" }],
    memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});
writeFileSync(resolve(dataDir, "notes", "本地备份笔记.md"), "本地内容", "utf8");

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

async function post(base: string, path: string, body: unknown): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 目录信息：默认 data/backups，并自动创建
  const info = await post(base, "/api/backup/local/info", {});
  const dir = String(info["dir"] ?? "");
  check("本地备份目录信息", info["ok"] === true && dir === resolve(dataDir, "backups")
    && existsSync(dir), JSON.stringify(info));

  // 一键备份：直接写入本地目录，不弹任何保存框
  const first = await post(base, "/api/backup/local", {});
  const name1 = String(first["name"] ?? "");
  const path1 = String(first["path"] ?? "");
  check("一键备份成功", first["ok"] === true
    && /^galgame-backup-\d{8}-\d{6}(-\d+)?\.zip$/.test(name1)
    && path1 === resolve(dir, name1) && existsSync(path1)
    && Number(first["bytes"] ?? 0) === statSync(path1).size
    && Number(first["files"] ?? 0) > 0,
  JSON.stringify({ status: first["__status"], name1, path1, bytes: first["bytes"] }));

  // ZIP 有效且内容包含会话 / 笔记
  const bytes = new Uint8Array(readFileSync(path1));
  check("备份是有效 ZIP", bytes.length > 100 && bytes[0] === 0x50 && bytes[1] === 0x4b,
    String(bytes.length));
  const pf = await fetch(`${base}/api/backup/preflight`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Auth-Token": TOKEN },
    body: bytes,
    signal: AbortSignal.timeout(60_000),
  }).then((r) => r.json() as Promise<Dict>);
  const summary = (pf["summary"] as Dict) ?? {};
  check("本地备份可预检", pf["ok"] === true && summary["sessions"] === 1
    && summary["notes"] === 1, JSON.stringify(pf));

  // 同一秒内再次备份不能覆盖上一份
  const second = await post(base, "/api/backup/local", {});
  const name2 = String(second["name"] ?? "");
  check("连续备份不互相覆盖", second["ok"] === true && name2 !== name1
    && existsSync(String(second["path"] ?? "")) && existsSync(path1),
  JSON.stringify({ name1, name2 }));

  // 原导出接口保持可用（不弹窗逻辑在 Electron 侧，这里验证接口仍返回 ZIP）
  const exp = await fetch(`${base}/api/backup/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: "{}",
    signal: AbortSignal.timeout(60_000),
  });
  const expZip = new Uint8Array(await exp.arrayBuffer());
  check("原导出接口仍正常", exp.status === 200
    && exp.headers.get("content-type") === "application/zip"
    && expZip.length > 100 && expZip[0] === 0x50 && expZip[1] === 0x4b,
  String(exp.status));

  if (failures.length) {
    console.log("FAIL backup-local");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   backup-local");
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

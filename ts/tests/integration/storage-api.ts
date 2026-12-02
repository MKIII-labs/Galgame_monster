/**
 * 存储维护接口验证（TS 单侧）：/api/storage/{compact,usage}。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/storage-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "storage-api-token";
const SID = "s_storage";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-storage-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID,
    title: "存储测试",
    updated_at: 1,
    messages: [{
      role: "user",
      content: "看附件",
      docs: [{ name: "a.txt", file: "a.txt", text: "abc" }],
      doc: { name: "a.txt", file: "a.txt", text: "abc" },
      doc_text: "abc",
    }],
    memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});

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

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const storeFile = resolve(dataDir, "session_store", SID + ".json");

  // ---- usage ----
  const usage = await post(base, "/api/storage/usage");
  const dirs = (usage["dirs"] as Dict[]) ?? [];
  const names = dirs.map((d) => String(d["name"]));
  const sess = (usage["sessions"] as Dict) ?? {};
  check("占用统计", usage["ok"] === true && usage["partial"] === false
    && Number(usage["total"] ?? 0) > 0
    && names.includes("session_store") && names.includes("sessions")
    && dirs.every((d) => Number(d["bytes"] ?? -1) >= 0), JSON.stringify(usage));
  check("会话存储指标", sess["sessions"] === 1 && sess["current"] === SID
    && sess["event_bytes"] === 0 && sess["orphan_dirs"] === 0
    && sess["event_warn"] === false, JSON.stringify(sess));

  // ---- compact（dry-run）----
  const dry = await post(base, "/api/storage/compact", { apply: false });
  const st = (dry["stats"] as Dict) ?? {};
  check("压缩预演", dry["ok"] === true && dry["apply"] === false
    && Number(dry["before"] ?? 0) > 0 && Number(dry["after"] ?? 0) > 0
    && dry["backup"] === "" && st["sessions"] === 1 && st["messages"] === 1
    && st["freed_chars"] === 6
    && JSON.stringify(st["notes"]) === JSON.stringify(["移除 doc 重复正文", "移除 doc_text 重复正文"]),
    JSON.stringify(dry));
  const beforeFile = JSON.parse(readFileSync(storeFile, "utf8")) as Dict;
  const beforeMsg = (((beforeFile["session"] as Dict)?.["messages"] as Dict[]) ?? [])[0] ?? {};
  check("预演不落盘", beforeMsg["doc_text"] === "abc", JSON.stringify(beforeMsg));

  // ---- compact（apply）----
  const applied = await post(base, "/api/storage/compact", { apply: true });
  const backup = String(applied["backup"] ?? "");
  check("压缩落盘", applied["ok"] === true && applied["apply"] === true
    && backup.includes("session_store.bak-") && existsSync(backup),
    JSON.stringify(applied));
  const afterFile = JSON.parse(readFileSync(storeFile, "utf8")) as Dict;
  const afterMsg = (((afterFile["session"] as Dict)?.["messages"] as Dict[]) ?? [])[0] ?? {};
  const afterDocs = (afterMsg["docs"] as Dict[]) ?? [];
  check("正文已去重", !("doc_text" in afterMsg) && !("text" in (afterMsg["doc"] as Dict))
    && (afterDocs[0] ?? {})["text"] === "abc" && afterMsg["content"] === "看附件",
    JSON.stringify(afterMsg));

  const again = await post(base, "/api/storage/compact", { apply: true });
  check("重复压缩为空", (((again["stats"] as Dict)?.["messages"]) === 0)
    && again["backup"] === "", JSON.stringify(again));

  if (failures.length) {
    console.log("FAIL storage-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   storage-api");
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

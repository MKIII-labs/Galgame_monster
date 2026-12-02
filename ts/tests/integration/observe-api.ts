/**
 * 学习观测接口验证（TS 单侧）：GET /api/observe。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/observe-api.ts
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "observe-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-observe-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ chat_context_limit: 128000 }), "utf8");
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

async function get(base: string, query = ""): Promise<Dict> {
  const res = await fetch(`${base}/api/observe${query}`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function seedObservations(): void {
  const db = new Database(resolve(dataDir, "assistant.db"));
  try {
    const now = Date.now() / 1000;
    const rows: Array<[string, string, string, string, string, number]> = [
      ["o_1", "数学", "代数", "chat", JSON.stringify({ correct: true }), now - 200 * 86400],
      ["o_2", "数学", "代数", "chat", JSON.stringify({ correct: false }), now - 100],
      ["o_3", "数学", "代数", "math", JSON.stringify({ correct: true }), now - 90],
      ["o_4", "数学", "代数", "chat", JSON.stringify({ correct: true }), now - 60],
      ["o_5", "英语", "单词", "chat", JSON.stringify({ correct: false }), now - 70],
      ["o_6", "杂项", "", "chat", JSON.stringify({}), now - 50],
    ];
    const stmt = db.prepare(
      "INSERT INTO observations (id, session_id, source, subject, kind, topic, value, evidence, created_at)"
      + " VALUES (?, '', ?, ?, 'attempt', ?, ?, '', ?)",
    );
    for (const [id, subject, topic, source, value, at] of rows) {
      stmt.run(id, source, subject, topic, value, at);
    }
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const empty = await get(base);
  check("空观测", empty["ok"] === true && empty["count"] === 0
    && empty["subjects"] === 0 && empty["graded"] === 0
    && empty["accuracy"] === null && empty["last"] === 0
    && JSON.stringify(empty["groups"]) === "[]", JSON.stringify(empty));

  seedObservations();

  const all = await get(base);
  const groups = (all["groups"] as Dict[]) ?? [];
  const math = groups.find((g) => g["subject"] === "数学") ?? {};
  check("默认窗口", all["ok"] === true && all["days"] === 14 && all["count"] === 5
    && all["subjects"] === 3 && all["graded"] === 4 && all["correct"] === 2
    && all["accuracy"] === 50, JSON.stringify({ c: all["count"], g: all["graded"] }));
  check("按最近排序", groups[0]?.["subject"] === "杂项" && groups[1]?.["subject"] === "数学"
    && groups[2]?.["subject"] === "英语", JSON.stringify(groups.map((g) => g["subject"])));
  check("分组聚合", math["attempts"] === 3 && math["graded"] === 3
    && math["correct"] === 2 && math["accuracy"] === 67
    && JSON.stringify(math["sources"]) === JSON.stringify({ chat: 2, math: 1 }),
    JSON.stringify(math));

  const oneDay = await get(base, "?days=1");
  check("时间窗口", oneDay["count"] === 5, JSON.stringify(oneDay["count"]));

  const filtered = await get(base, "?subject=" + encodeURIComponent("数学"));
  check("按学科过滤", filtered["count"] === 3 && filtered["subjects"] === 1
    && ((filtered["groups"] as Dict[]) ?? []).length === 1, JSON.stringify(filtered["count"]));

  const topic = await get(base, "?subject=" + encodeURIComponent("英语")
    + "&topic=" + encodeURIComponent("单词"));
  check("按主题过滤", topic["count"] === 1 && topic["accuracy"] === 0, JSON.stringify(topic));

  const limited = await get(base, "?limit=2");
  check("限制条数", limited["count"] === 2, JSON.stringify(limited["count"]));

  if (failures.length) {
    console.log("FAIL observe-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   observe-api");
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

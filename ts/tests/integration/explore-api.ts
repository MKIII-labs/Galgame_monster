/**
 * 后台探索批次接口验证（只读层：读 data/subagents/<batch>.jsonl）。
 * 用法（仓库根目录）：bun run ts/tests/integration/explore-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "explore-api-token";
const BATCH = "ex_0a1b2c3d";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-explore-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "subagents"), { recursive: true });

function rec(items: Dict): string {
  return JSON.stringify({
    t: 1, goal: "研究 A", user_goal: "", parent_brief: "", session: "", items,
  });
}

// 两行快照：只认最后一行
writeFileSync(resolve(dataDir, "subagents", `${BATCH}.jsonl`), [
  rec({ s0: { role: "reader", ask: "旧", messages: [] } }),
  rec({
    s1: {
      role: "reader", ask: "看 A",
      messages: [
        { role: "user", content: "问题 A" },
        { role: "assistant", content: "结论 A" },
        { role: "assistant", content: "  " },
      ],
    },
    s2: { role: "critic", ask: "核对", messages: [{ role: "assistant", content: "冲突：无" }] },
  }),
  "",
].join("\n"), "utf8");

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: "s_x", order: ["s_x"], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);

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

async function post(base: string, path: string, body: Dict): Promise<Dict> {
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
  const base = `http://127.0.0.1:${await waitPort()}`;

  const bad = await post(base, "/api/explore/status", { batch: "xx" });
  check("批次号不合法", bad["__status"] === 400
    && String(bad["error"]).includes("批次号不合法"), JSON.stringify(bad));

  const unknown = await post(base, "/api/explore/status", { batch: "ex_ffffffff" });
  check("批次不存在", unknown["__status"] === 400
    && unknown["error"] === "找不到批次 ex_ffffffff", JSON.stringify(unknown));

  const st = await post(base, "/api/explore/status", { batch: BATCH });
  check("磁盘批次状态", st["ok"] === true && st["status"] === "done"
    && st["total"] === 2 && st["done"] === 0
    && (st["partial"] as unknown[]).length === 0, JSON.stringify(st));

  const res = await post(base, "/api/explore/result", { batch: BATCH });
  const text = String(res["text"] ?? "");
  check("磁盘批次结果", res["ok"] === true && res["status"] === "done"
    && res["tokens"] === 0 && res["ms"] === 0
    && text.includes("【探索小队】研究 A（2 个子代理")
    && text.includes("[s1/reader] 结论 A")
    && text.includes("[s2/critic] 冲突：无")
    && text.includes("本轮没有可核对的引用证据"), JSON.stringify(res));

  const noGoal = await post(base, "/api/explore/result", { batch: "ex_00000000" });
  check("结果不存在", noGoal["__status"] === 400
    && noGoal["error"] === "找不到批次 ex_00000000", JSON.stringify(noGoal));

  const cancel = await post(base, "/api/explore/cancel", { batch: BATCH });
  check("取消（无内存任务）", cancel["__status"] === 400
    && cancel["error"] === `找不到批次 ${BATCH}`, JSON.stringify(cancel));

  if (failures.length) {
    console.log("FAIL explore-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   explore-api");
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

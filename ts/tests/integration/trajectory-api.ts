/**
 * 轨迹接口验证（TS 单侧）：投影 / 轮次导航 / 搜索 / 详情 / 版本 / 导出。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/trajectory-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "trajectory-api-token";
const SID = "s_traj_it";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-trajectory-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "trajectory"), { recursive: true });
mkdirSync(resolve(dataDir, "tool_trace"), { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ chat_context_limit: 128000 }), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

// 轨迹事件里只放截断副本（"OK"），全文在 tool_trace 里（对齐 Python 的存储方式）
const FULL = "FULL-OK\n" + "x".repeat(500);
writeFileSync(
  resolve(dataDir, "tool_trace", SID + ".jsonl"),
  JSON.stringify({
    ts: 1, trace_id: "tr1", tool: "read_file", args: { path: "a.txt" },
    ok: true, ms: 10, result: FULL, result_chars: FULL.length,
  }) + "\n",
  "utf8",
);

const SYSTEM = "# 规则\n不要编造。\n## 工具\n可用 read_file。";
const HEAD = SYSTEM.indexOf("## 工具");

function ev(seq: number, type: string, data: Dict): Dict {
  return { v: 1, seq, ts: 1000 + seq / 1000, type, data };
}

const EVENTS: Dict[] = [
  ev(1000, "turn/start", { turn: 1 }),
  ev(2000, "request/header", {
    turn: 1, step: 0, reason: "initial", changedTools: false,
    parts: [
      { id: "规则", label: "规则", chars: HEAD, hash: "h1", start: 0, end: HEAD, preview: "# 规则", changed: true },
      { id: "工具", label: "工具", chars: SYSTEM.length - HEAD, hash: "h2", start: HEAD, end: SYSTEM.length, preview: "## 工具", changed: true },
    ],
    header: {
      model: "m1", provider: "p1", system: SYSTEM,
      tools: [{ type: "function", function: { name: "read_file" } }],
      systemHash: "sh", toolsHash: "th",
    },
  }),
  ev(3000, "user/message", { turn: 1, content: "你好", source: { kind: "human" } }),
  ev(4000, "step/start", { turn: 1, step: 1 }),
  ev(5000, "assistant/message", {
    turn: 1, step: 1, content: "我来读文件", reasoning: "先看 a.txt",
    usage: {
      prompt_tokens: 100, completion_tokens: 20, reasoning_tokens: 5,
      prompt_tokens_details: { cached_tokens: 40 },
    },
    timing: { start: 1000, first: 1000.5, end: 1002, first_ms: 500 },
  }),
  ev(6000, "tool/call", {
    turn: 1, step: 1, callId: "c1", name: "read_file",
    arguments: '{"path": "a.txt"}',
  }),
  ev(7000, "tool/result", {
    turn: 1, step: 1, callId: "c1", name: "read_file", ok: true,
    result: "OK", resultChars: 2, traceId: "tr1", ms: 10, write: false, error: "",
  }),
  ev(8000, "todo/write", {
    turn: 1, plan: { revision: 2, steps: [{ status: "done" }, { status: "pending" }] },
  }),
  ev(9000, "turn/end", { turn: 1, reason: "completed" }),
  ev(10000, "turn/start", { turn: 2 }),
  ev(11000, "user/message", { turn: 2, content: "第二问", source: { kind: "human" } }),
  ev(12000, "assistant/message", {
    turn: 2, step: 1, content: "答", reasoning: "", usage: {}, timing: {},
  }),
  ev(13000, "turn/end", { turn: 2, reason: "error" }),
];

writeFileSync(
  resolve(dataDir, "trajectory", SID + ".jsonl"),
  EVENTS.map((x) => JSON.stringify(x)).join("\n") + "\n",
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

function cellsOf(view: Dict): Dict[] {
  const out: Dict[] = [];
  for (const t of (view["turns"] as Dict[]) ?? []) {
    for (const g of (t["groups"] as Dict[]) ?? []) {
      for (const c of (g["cells"] as Dict[]) ?? []) out.push(c);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 投影 ----
  const res = await post(base, "/api/trajectory", { session_id: SID, limit: 8 });
  const view = (res["view"] ?? {}) as Dict;
  const cells = cellsOf(view);
  const kinds = new Set(cells.map((c) => String(c["kind"])));
  const stats = (view["stats"] ?? {}) as Dict;
  check("轨迹投影", res["ok"] === true
    && ((view["turns"] as unknown[]) ?? []).length === 2
    && stats["cells"] === cells.length && stats["turns"] === 2
    && kinds.has("system") && kinds.has("context") && kinds.has("user")
    && kinds.has("message") && kinds.has("tool") && kinds.has("reasoning")
    && Object.keys(res["rev"] as Dict).length === 2,
    JSON.stringify({ kinds: [...kinds], stats, rev: res["rev"] }));

  const limited = await post(base, "/api/trajectory", { session_id: SID, limit: 1 });
  const lv = (limited["view"] ?? {}) as Dict;
  check("限制轮次", ((lv["turns"] as unknown[]) ?? []).length === 1
    && lv["has_more"] === true && lv["total_turns"] === 2, JSON.stringify(lv));

  const focus = await post(base, "/api/trajectory", { session_id: SID, turn: 2 });
  check("聚焦轮次", (focus["view"] as Dict)?.["focus_turn"] === 2, JSON.stringify(focus));

  // ---- 轮次导航 ----
  const turns = await post(base, "/api/trajectory/turns", { session_id: SID, limit: 500 });
  const rows = (turns["turns"] as Dict[]) ?? [];
  check("轮次导航", turns["ok"] === true && turns["total"] === 2 && rows.length === 2
    && rows[0]?.["title"] === "你好" && rows[1]?.["title"] === "第二问"
    && (rows[0]?.["stats"] as Dict)?.["tools"] === 1
    && JSON.stringify((rows[0]?.["flags"] ?? {})) === JSON.stringify({
      errors: false, writes: false, subagent: false, review: false,
    }), JSON.stringify(rows));

  // ---- 搜索 ----
  const found = await post(base, "/api/trajectory/search", { session_id: SID, q: "a.txt" });
  const hits = (found["hits"] as Dict[]) ?? [];
  check("轨迹搜索", found["ok"] === true && Number(found["total"]) >= 1 && hits.length >= 1
    && hits.some((h) => h["kind"] === "tool" && h["tool"] === "read_file")
    && Array.isArray((found["rev"] as Dict)?.["cur"]),
    JSON.stringify(found).slice(0, 300));

  const noHits = await post(base, "/api/trajectory/search", { session_id: SID, q: "不存在" });
  check("搜索无结果", noHits["total"] === 0 && noHits["has_more"] === false,
    JSON.stringify(noHits));
  const errorsOnly = await post(base, "/api/trajectory/search", {
    session_id: SID, q: "OK", errors: true,
  });
  check("只搜失败（无失败）", errorsOnly["total"] === 0, JSON.stringify(errorsOnly));

  // ---- 详情 ----
  const sysCell = cells.find((c) => c["kind"] === "system") ?? {};
  const partCell = cells.find((c) => c["kind"] === "context"
    && (c["source"] as Dict)?.["label"] === "工具") ?? {};
  const toolCell = cells.find((c) => c["kind"] === "tool") ?? {};
  const sysDetail = await post(base, "/api/trajectory/cell", {
    session_id: SID, refs: sysCell["refs"], kind: "system",
  });
  const sp = (sysDetail["parts"] ?? {}) as Dict;
  check("系统提示详情", sysDetail["ok"] === true && sp["input"] === SYSTEM
    && String(sp["schema"]).includes("read_file"), JSON.stringify(sysDetail).slice(0, 300));

  const partDetail = await post(base, "/api/trajectory/cell", {
    session_id: SID, refs: partCell["refs"], kind: "context", seg: partCell["seg"],
  });
  check("系统分段详情", partDetail["ok"] === true
    && String((partDetail["parts"] as Dict)?.["input"]).startsWith("## 工具"),
    JSON.stringify(partDetail));

  const toolDetail = await post(base, "/api/trajectory/cell", {
    session_id: SID, refs: toolCell["refs"], kind: "tool",
    tool_name: toolCell["toolName"], schema_ref: toolCell["schemaRef"],
  });
  const tp = (toolDetail["parts"] ?? {}) as Dict;
  check("工具详情", toolDetail["ok"] === true && tp["input"] === '{"path": "a.txt"}'
    && tp["output"] === FULL && tp["from"] === "trace"
    && String(tp["schema"]).includes("read_file"),
    JSON.stringify({ ...toolDetail, parts: { ...tp, output: String(tp["output"]).slice(0, 40) } }));

  const fullTool = await post(base, "/api/trajectory/tool", {
    session_id: SID, call_id: "c1",
  });
  check("工具结果（事件副本）", fullTool["ok"] === true && fullTool["source"] === "event"
    && fullTool["result"] === "OK", JSON.stringify(fullTool));
  const tracedTool = await post(base, "/api/trajectory/tool", {
    session_id: SID, trace_id: "tr1",
  });
  check("工具结果（tool_trace 全文）", tracedTool["ok"] === true
    && tracedTool["source"] === "trace" && tracedTool["result"] === FULL,
    JSON.stringify({ ...tracedTool, result: String(tracedTool["result"]).slice(0, 40) }));
  const missTool = await post(base, "/api/trajectory/tool", {
    session_id: SID, call_id: "nope",
  });
  check("工具结果不存在 404", missTool["__status"] === 404 && missTool["ok"] === false,
    JSON.stringify(missTool));

  // ---- 版本 ----
  const rev = await post(base, "/api/trajectory/rev", { session_id: SID });
  const cur = ((rev["rev"] as Dict)?.["cur"] ?? []) as number[];
  check("版本号", rev["ok"] === true && cur[0] > 0 && cur[1] > 0, JSON.stringify(rev));

  // ---- 导出 ----
  const exp = await post(base, "/api/trajectory/export", { session_id: SID });
  const data = (exp["data"] ?? {}) as Dict;
  check("导出 JSON", exp["ok"] === true && data["version"] === 1
    && ((data["events"] as unknown[]) ?? []).length === EVENTS.length
    && ((data["view"] as Dict)?.["turns"] as unknown[] ?? []).length === 2,
    JSON.stringify({ v: data["version"], n: (data["events"] as unknown[])?.length }));

  const html = await post(base, "/api/trajectory/export", { session_id: SID, format: "html" });
  const text = String(html["html"] ?? "");
  check("导出 HTML", html["ok"] === true && text.startsWith("<!DOCTYPE html>")
    && text.includes("轨迹") && text.includes("你好") && text.endsWith("</html>"),
    text.slice(0, 120));

  if (failures.length) {
    console.log("FAIL trajectory-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   trajectory-api");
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

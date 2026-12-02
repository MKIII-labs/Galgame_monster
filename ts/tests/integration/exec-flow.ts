/**
 * 命令执行链路的功能验证（TS 单侧，不需要 Python）：
 * 聊天里 update_plan → run_command（成功 / 非零退出码 / 超时 / 内联拒绝 / 高危审批拒绝）→ finish。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/exec-flow.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "exec-flow-token";
const SID = "s_exec_flow";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-exec-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

const PY = existsSync(resolve(ROOT, ".venv/Scripts/python.exe"))
  ? resolve(ROOT, ".venv/Scripts/python.exe")
  : "python";
writeFileSync(resolve(box, "hello.py"), "print('hello exec')\n", "utf8");
writeFileSync(resolve(box, "fail.py"), "import sys\nprint('bad')\nsys.exit(3)\n", "utf8");
writeFileSync(resolve(box, "sleep.py"), "import time\ntime.sleep(5)\n", "utf8");

// ---------- 桩模型：plan → 5 条命令 → finish → 终答 ----------

function toolCall(name: string, args: Record<string, unknown>, content = ""): string[] {
  const out: string[] = [];
  if (content) out.push(`data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n`);
  const argsStr = JSON.stringify(JSON.stringify(args));
  out.push(`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_${name}","type":"function","function":{"name":"${name}","arguments":${argsStr}}}]}}]}\n\n`);
  out.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":4,"total_tokens":34}}\n\n');
  out.push("data: [DONE]\n\n");
  return out;
}

const FINAL = [
  'data: {"choices":[{"delta":{"content":"命令都跑完了。"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":2,"total_tokens":52}}\n\n',
  "data: [DONE]\n\n",
];

let calls = 0;
const EXPLAIN_ANSWER = "这次操作会运行一条命令，不会修改文件。";
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    // /api/agent/explain 的轻量模型调用是非流式的：回普通 completion
    if (String(req.headers.get("Content-Type") || "").includes("application/json")) {
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      if (body["stream"] === false) {
        return Response.json({
          choices: [{ message: { content: EXPLAIN_ANSWER } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }
    }
    const n = calls++;
    let writes: string[];
    if (n === 0) {
      writes = toolCall("update_plan", {
        goal: "跑命令",
        steps: [
          { id: "S1", text: "跑 hello", status: "doing", verify: "看到 hello" },
          { id: "S2", text: "跑失败与超时", status: "pending", verify: "看退出码" },
          { id: "S3", text: "验证拒绝路径", status: "pending", verify: "没有执行" },
        ],
      });
    } else if (n === 1) writes = toolCall("run_command", { argv: [PY, "hello.py"] });
    else if (n === 2) writes = toolCall("run_command", { argv: [PY, "fail.py"] });
    else if (n === 3) writes = toolCall("run_command", { argv: [PY, "sleep.py"], timeout: 1 });
    else if (n === 4) writes = toolCall("run_command", { argv: [PY, "-c", "print(1)"] });
    else if (n === 5) writes = toolCall("run_command", { argv: ["pip", "install", "leftpad"] });
    else if (n === 6) writes = toolCall("finish", { summary: "命令验证完成" }, "跑完了");
    else writes = FINAL;
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const enc = new TextEncoder();
        for (const w of writes) {
          ctl.enqueue(enc.encode(w));
          await Bun.sleep(1);
        }
        ctl.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  },
});

const config: Record<string, unknown> = {
  chat_api_key: "test-key",
  chat_url: `http://127.0.0.1:${stub.port}`,
  chat_model: "test-model",
  chat_kind: "openai",
  chat_context_limit: 128000,
  chat_reserve_output: 1024,
  chat_max_tokens: 0,
  chat_output_window_ratio: 0.25,
  chat_think_enabled: false,
  search_enabled: false,
  chat_fallback: [],
  chat_presets: {},
  usage_daily_tokens: 0,
  history_process_keep_turns: 0,
  history_process_digest: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
  agent_shell_mode: "standard",
  agent_cmd_timeout: 60,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID,
      title: "新对话",
      updated_at: 1,
      messages: [],
      use_memory: false,
      use_profile: false,
      scene: "general",
      sandbox: box,
      agent_enabled: true,
      approval_mode: "ai",
    },
  }, null, 2),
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "跑几条命令验证一下" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));

  // 边读边处理审批：高危命令一律拒绝，内联命令应被规则直接拦下
  const events: Array<Record<string, unknown>> = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let approvalSeen = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    for (;;) {
      const idx = buf.indexOf("\n\n");
      if (idx < 0) break;
      const block = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (!block.startsWith("data: ")) continue;
      const ev = JSON.parse(block.slice(6)) as Record<string, unknown>;
      events.push(ev);
      if (ev["type"] === "approval") {
        if (approvalSeen === 0) {
          const ir = await fetch(`${base}/api/interactions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
            body: JSON.stringify({ session_id: SID }),
          });
          const ij = (await ir.json()) as {
            ok?: boolean; items?: Array<Record<string, unknown>>;
          };
          const hit = (ij.items ?? []).find((x) => x["aid"] === ev["aid"]);
          check("interactions 返回待审批", ij.ok === true && Boolean(hit)
            && hit?.["kind"] === "approval" && hit?.["name"] === ev["name"],
          JSON.stringify(ij));
          const ex = await fetch(`${base}/api/agent/explain`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
            body: JSON.stringify({ aid: ev["aid"], session_id: SID, question: "会改什么？" }),
          });
          const ej = (await ex.json()) as {
            ok?: boolean; answer?: string; summary?: string; error?: string;
          };
          check("explain 返回解释", ej.ok === true && ej.answer === EXPLAIN_ANSWER
            && String(ej.summary).includes("执行"), JSON.stringify(ej));
        }
        // 解释器在沙箱外 → 越界授权：hello / fail / sleep 允许，pip install 拒绝；
        // 第一次允许带 always=true，验证「始终允许」会把窄规则写进项目规则文件
        const raw = JSON.stringify(ev["args"] ?? {});
        const allow = !raw.includes("install");
        const always = allow && approvalSeen === 0;
        approvalSeen += 1;
        const r = await fetch(`${base}/api/agent/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
          body: JSON.stringify({ aid: ev["aid"], session_id: SID, ok: allow, always }),
        });
        const j = (await r.json()) as { ok?: boolean; rule?: string };
        check("审批接口可用", j.ok === true, JSON.stringify(j));
        if (always) check("始终允许写入规则", String(j.rule || "").includes("已写入规则"),
          JSON.stringify(j));
      }
    }
  }

  const doneTools = events.filter((e) => e["type"] === "tool_done") as Array<Record<string, unknown>>;
  const runDone = doneTools.filter((t) => t["name"] === "run_command");
  check("执行的命令数量（拒绝的不算）", runDone.length === 3, String(runDone.length));
  check("hello 成功", runDone[0]?.["ok"] === true && String(runDone[0]?.["result"]).includes("退出码：0"),
    JSON.stringify(runDone[0]));
  check("fail 失败但退出码可见", runDone[1]?.["ok"] === false
    && String(runDone[1]?.["result"]).includes("退出码：3"), JSON.stringify(runDone[1]));
  check("超时被终止", runDone[2]?.["ok"] === false
    && String(runDone[2]?.["result"]).includes("命令超时"), JSON.stringify(runDone[2]));

  const outputs = events.filter((e) => e["type"] === "tool_output") as Array<Record<string, unknown>>;
  check("有命令增量输出", outputs.some((o) => String(o["text"]).includes("hello exec")),
    JSON.stringify(outputs.map((o) => o["text"])));

  const approvals = events.filter((e) => e["type"] === "approval") as Array<Record<string, unknown>>;
  check("沙箱外解释器与高危命令都触发审批", approvals.length === 4
    && approvals.some((a) => JSON.stringify(a["args"]).includes("install")), JSON.stringify(approvals));

  const rulesPath = resolve(box, ".gm", "agent-rules.json");
  check("项目规则文件已生成", existsSync(rulesPath)
    && readFileSync(rulesPath, "utf8").includes("\"commands\""), rulesPath);

  const done = events.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  check("done 工具数", Array.isArray(done?.["tools"]) && (done!["tools"] as unknown[]).length === 4,
    JSON.stringify(done?.["tools"]));

  if (failures.length) {
    console.log("FAIL exec-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   exec-flow");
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
    stub.stop(true);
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

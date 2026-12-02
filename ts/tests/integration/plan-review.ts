/**
 * 计划审批链路的功能验证（TS 单侧）：
 * update_plan → 模型停下 → 计划审批闸门 → /api/plan/review 批准 → 继续写文件 → finish。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/plan-review.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "plan-review-token";
const SID = "s_plan_review";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-plan-review-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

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
  'data: {"choices":[{"delta":{"content":"完成。"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":2,"total_tokens":52}}\n\n',
  "data: [DONE]\n\n",
];

let calls = 0;
let sawApproved = false;

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const n = calls++;
    if (n > 0) {
      try {
        const body = (await req.json()) as { messages?: Array<Record<string, unknown>> };
        const text = JSON.stringify(body.messages ?? []);
        if (text.includes("用户已批准计划")) sawApproved = true;
      } catch {
        /* ignore */
      }
    }
    let writes: string[];
    if (n === 0) {
      writes = toolCall("update_plan", {
        goal: "写文件",
        steps: [{ id: "S1", text: "写 a.txt", status: "doing", verify: "查看内容" }],
      });
    } else if (n === 1) {
      writes = [
        'data: {"choices":[{"delta":{"content":"计划已给出，请确认。"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":40,"completion_tokens":3,"total_tokens":43}}\n\n',
        "data: [DONE]\n\n",
      ];
    } else if (n === 2) writes = toolCall("write_file", { path: "a.txt", content: "a\n" });
    else if (n === 3) writes = toolCall("finish", { summary: "写好了" }, "写完了");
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
  agent_plan_review: true,
  agent_plan_review_timeout: 30,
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
      approval_mode: "full",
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
    body: JSON.stringify({ session_id: SID, content: "写个文件" }),
    signal: AbortSignal.timeout(60_000),
  });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events: Array<Record<string, unknown>> = [];
  let reviewed = false;
  let approvedOk = false;
  let interactionsHit = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (;;) {
      const idx = buf.indexOf("\n\n");
      if (idx < 0) break;
      const block = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (!block.startsWith("data: ")) continue;
      const ev = JSON.parse(block.slice(6)) as Record<string, unknown>;
      events.push(ev);
      if (ev["type"] === "plan_review" && !reviewed) {
        reviewed = true;
        const ir = await fetch(`${base}/api/interactions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
          body: JSON.stringify({ session_id: SID }),
        });
        const ij = (await ir.json()) as { items?: Array<Record<string, unknown>> };
        interactionsHit = (ij.items ?? []).some(
          (x) => x["kind"] === "plan_review" && x["rid"] === ev["rid"],
        );
        const ans = await fetch(`${base}/api/plan/review`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
          body: JSON.stringify({ rid: ev["rid"], action: "approve" }),
        });
        const aj = (await ans.json()) as { ok?: boolean };
        approvedOk = aj.ok === true;
      }
    }
  }

  const reviewEv = events.find((e) => e["type"] === "plan_review");
  const plan = (reviewEv?.["plan"] ?? {}) as Record<string, unknown>;
  check("收到 plan_review", Boolean(reviewEv) && String(reviewEv?.["rid"]).startsWith("pr_"),
    JSON.stringify(reviewEv));
  check("计划带步骤", ((plan["steps"] as unknown[]) ?? []).length === 1, JSON.stringify(plan));
  check("interactions 有计划审批", interactionsHit);
  check("批准接口成功", approvedOk);
  const doneEv = events.find((e) => e["type"] === "plan_review_done") as
    Record<string, unknown> | undefined;
  check("plan_review_done", doneEv?.["action"] === "approve", JSON.stringify(doneEv));
  check("已批准提示回灌模型", sawApproved);
  check("批准后写了文件", existsSync(resolve(box, "a.txt"))
    && readFileSync(resolve(box, "a.txt"), "utf8") === "a\n");

  // 路由错误分支
  const badAction = await fetch(`${base}/api/plan/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ rid: "pr_x", action: "nope" }),
  });
  check("非法 action 400", badAction.status === 400, String(badAction.status));
  const noRid = await fetch(`${base}/api/plan/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ action: "approve" }),
  });
  check("缺少 rid 400", noRid.status === 400, String(noRid.status));
  const again = await fetch(`${base}/api/plan/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ rid: reviewEv?.["rid"], action: "approve" }),
  });
  const againJson = (await again.json()) as Record<string, unknown>;
  check("重复审批失效", againJson["ok"] === false
    && String(againJson["error"]).includes("已失效"), JSON.stringify(againJson));

  if (failures.length) {
    console.log("FAIL plan-review");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   plan-review");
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

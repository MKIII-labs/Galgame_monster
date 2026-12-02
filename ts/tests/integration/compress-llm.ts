/**
 * 摘要生成链路的功能验证（TS 单侧，不需要 Python）：
 * apiCompress（正常 / PTL 重试 / 非超长错误 / 只有一条回放）、localCompress
 * （分块 / 合并 / 质量闸门）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/compress-llm.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-compress-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });

const { apiCompress, localCompress, extractAnchors } = await import(
  "../../apps/server/src/domain/context.ts"
);

type Dict = Record<string, unknown>;

const calls: Dict[] = [];
let ptlFirst = true;

function reply(text: string, status = 200): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  }), { status, headers: { "Content-Type": "application/json" } });
}

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json()) as Dict;
    calls.push(body);
    const msgs = Array.isArray(body["messages"]) ? (body["messages"] as Dict[]) : [];
    const system = String(msgs[0]?.["content"] ?? "");
    const last = String(msgs[msgs.length - 1]?.["content"] ?? "");
    if (last.startsWith("【分块摘要】")) return reply("MERGED-SUMMARY");
    if (last.includes("【待压缩的较早对话】")) {
      if (last.includes("GATE")) return reply("【摘要】没有任何事实");
      return reply("【摘要】\n## 主要请求与意图\n- 分块\n\n【记忆要点】\n- 记住 B");
    }
    if (system.includes("PTL")) {
      if (ptlFirst) {
        ptlFirst = false;
        return new Response(JSON.stringify({
          error: { message: "This model's maximum context length is 8192 tokens." },
        }), { status: 400 });
      }
      return reply("PTL-OK");
    }
    if (system.includes("AUTH")) return reply("invalid api key", 400);
    if (system.includes("ONE")) {
      return new Response(JSON.stringify({
        error: { message: "maximum context length is 8192 tokens" },
      }), { status: 400 });
    }
    return reply("【摘要】\n## 主要请求与意图\n- ok\n\n【记忆要点】\n- 记住 A");
  },
});

const base = `http://127.0.0.1:${stub.port}`;
const cfg = { chat_kind: "openai", hybrid_mode: "off" } as Dict;

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

function bodyAt(i: number): Dict {
  return calls[i] ?? {};
}

function messagesAt(i: number): Dict[] {
  const b = bodyAt(i);
  return Array.isArray(b["messages"]) ? (b["messages"] as Dict[]) : [];
}

async function main(): Promise<void> {
  // 1) 主模型正常摘要：请求结构 + 结果
  const replay = [
    { role: "user", content: "看一下 app/a.py" },
    { role: "assistant", content: "好的" },
  ];
  const t1 = await apiCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    systemPrompt: "SCENARIO:OK", lines: ["【已有摘要】old"], replay,
    sumTokens: 300, cfg,
  });
  check("api 摘要正文", t1.includes("【记忆要点】"), t1);
  const req = messagesAt(0);
  check("请求结构", req.length === 5
    && req[0]["role"] === "system" && String(req[0]["content"]).includes("SCENARIO:OK")
    && String(req[1]["content"]).includes("【已有摘要】old")
    && req[2]["content"] === "看一下 app/a.py"
    && String(req[4]["content"]).startsWith("请把下面这段较早的对话压缩"),
  JSON.stringify(req.map((m) => m["role"])));
  check("max_tokens", bodyAt(0)["max_tokens"] === 300, String(bodyAt(0)["max_tokens"]));

  // 2) PTL：第一次 400 超长 → 丢掉最旧 20% 再试
  const longReplay = [
    { role: "user", content: "m1" }, { role: "assistant", content: "m2" },
    { role: "user", content: "m3" }, { role: "assistant", content: "m4" },
    { role: "user", content: "m5" },
  ];
  const start = calls.length;
  const t2 = await apiCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    systemPrompt: "SCENARIO:PTL", lines: [], replay: longReplay,
    sumTokens: 300, cfg,
  });
  check("PTL 重试成功", t2 === "PTL-OK", t2);
  const req1 = messagesAt(start);
  const req2 = messagesAt(start + 1);
  check("PTL 第二次丢最旧", req1.length === 7 && req2.length === 6
    && req2[1]["content"] === "m2",
  `${req1.length}/${req2.length}`);

  // 3) 非超长 4xx：不重试，返回空串
  const authStart = calls.length;
  const t3 = await apiCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    systemPrompt: "SCENARIO:AUTH", lines: [], replay: longReplay, sumTokens: 300, cfg,
  });
  check("非超长错误直接失败", t3 === "" && calls.length === authStart + 1,
    `${t3} / ${calls.length - authStart}`);

  // 4) 只有一条回放且超长：没有可丢的，失败
  const oneStart = calls.length;
  const t4 = await apiCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    systemPrompt: "SCENARIO:ONE", lines: [], replay: [{ role: "user", content: "only" }],
    sumTokens: 300, cfg,
  });
  check("单条回放不重试", t4 === "" && calls.length === oneStart + 1,
    `${t4} / ${calls.length - oneStart}`);

  // 5) 本地分块摘要：事实补齐后返回
  const localReplay = [
    { role: "user", content: "改 app/local.py，报错 Error: local boom" },
    { role: "assistant", content: "收到" },
  ];
  const localCfg = {
    ...cfg, hybrid_light_chunk_tokens: 800, hybrid_summary_tokens: 800,
    hybrid_quality_gate: 0.55,
  } as Dict;
  const t5 = await localCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    lines: ["【已有摘要】x"], replay: localReplay, cfg: localCfg,
  });
  check("本地摘要返回", typeof t5 === "string" && t5.includes("分块"), String(t5));
  check("本地摘要补事实", Boolean(t5?.includes("## 关键文件与错误")), String(t5));

  // 6) 质量闸门：标识符锚点没保留 → 回退
  const idents = "alpha_one beta_two gamma_three delta_four epsilon_five zeta_six "
    + "eta_seven theta_eight iota_nine kappa_ten";
  check("锚点数量足够", extractAnchors(idents).length >= 8, String(extractAnchors(idents).length));
  const t6 = await localCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    lines: ["GATE"], replay: [{ role: "user", content: idents }],
    cfg: { ...localCfg, hybrid_quality_gate: 0.9 } as Dict,
  });
  check("闸门不足回退", t6 === null, String(t6));

  // 7) 两块以上 → 合并
  const big = "x".repeat(2400);
  const t7 = await localCompress({
    apiKey: "k", apiUrl: base, apiModel: "m",
    lines: [], replay: [
      { role: "user", content: big },
      { role: "assistant", content: big },
    ],
    cfg: localCfg,
  });
  check("多块合并", Boolean(t7?.startsWith("MERGED-SUMMARY")), String(t7));

  if (failures.length) {
    console.log("FAIL compress-llm");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   compress-llm");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    stub.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});

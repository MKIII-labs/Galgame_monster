/**
 * 压缩编排的功能验证（TS 单侧）：
 * compressHistory 成功 / 第二次带 pin / 会话记忆复用 / 停止 / 连续失败熔断 / 登记表。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/compress-history.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-compress-hist-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });

const {
  applySummary, beginCompress, cancelCompress, compressBusy,
  compressHistory, compressStopEvent, endCompress, rangeFingerprint, sessionMemoryReady,
} = await import("../../apps/server/src/domain/compress.ts");
const { compressBlocked } = await import("../../apps/server/src/domain/context.ts");

type Dict = Record<string, unknown>;

let hits = 0;
let lastBody: Dict = {};
let failMode = false;

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    hits += 1;
    lastBody = (await req.json()) as Dict;
    if (failMode) {
      return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 400 });
    }
    return Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: "【摘要】\n## 主要请求与意图\n- 压缩\n\n【记忆要点】\n- 记住 X\n- （无）",
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    });
  },
});

const base = `http://127.0.0.1:${stub.port}`;
const cfg: Dict = {
  chat_kind: "openai",
  chat_api_key: "k",
  chat_url: base,
  chat_model: "m",
  chat_context_limit: 128000,
  token_profile: "quality",
  compress_keep_ratio: 0.1,
  compress_summary_tokens: 512,
  hybrid_mode: "off",
  chat_think_enabled: false,
};

function makeMsgs(prefix = ""): Dict[] {
  const out: Dict[] = [];
  for (let i = 0; i < 12; i += 1) {
    out.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${prefix}${i}:` + "x".repeat(300),
    });
  }
  out.push({ role: "user", content: `${prefix}当前问题` });
  return out;
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

function requestTexts(): string[] {
  const msgs = Array.isArray(lastBody["messages"]) ? (lastBody["messages"] as Dict[]) : [];
  return msgs.map((m) => String(m["content"] ?? ""));
}

async function main(): Promise<void> {
  // 1) 首次压缩
  const s1: Dict = { id: "s_c1", messages: makeMsgs(), summary_upto: 0 };
  const ok1 = await compressHistory(s1, { cfg });
  check("首次压缩成功", ok1 === true);
  check("摘要写入", String(s1["summary"]).includes("主要请求与意图"), String(s1["summary"]));
  check("摘要不含量要点的尾巴", !String(s1["summary"]).includes("【记忆要点】"), String(s1["summary"]));
  check("记忆要点", Array.isArray(s1["summary_mem"])
    && (s1["summary_mem"] as string[])[0] === "记住 X", JSON.stringify(s1["summary_mem"]));
  const upto1 = Number(s1["summary_upto"]);
  check("压缩点前进", upto1 > 0 && upto1 <= 12, String(upto1));
  const marks = s1["compress_marks"] as Dict[];
  check("压缩标记", Array.isArray(marks) && marks.length === 1
    && Number(marks[0]["upto"]) === upto1 && Number(marks[0]["index"]) === 13,
  JSON.stringify(marks));

  // 2) 第二次：带上已有摘要 + 最初请求 pin（模拟又聊了几轮）
  for (let i = 0; i < 8; i += 1) {
    (s1["messages"] as Dict[]).push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `n${i}:` + "y".repeat(300),
    });
  }
  (s1["messages"] as Dict[]).push({ role: "user", content: "再问一句" });
  const ok2 = await compressHistory(s1, { cfg });
  check("二次压缩成功", ok2 === true, JSON.stringify({ upto: s1["summary_upto"] }));
  const texts2 = requestTexts();
  check("带已有摘要", texts2.some((t) => t.includes("【已有摘要】")), texts2[0]);
  check("带最初请求 pin", texts2.some((t) => t.includes("【用户最初请求（pin）】")),
    JSON.stringify(texts2.slice(0, 2)));

  // 3) 会话工作记忆复用（零调用）
  const msgs3 = makeMsgs();
  const memory = "会话工作记忆".repeat(40);
  const s3: Dict = {
    id: "s_c3",
    messages: msgs3,
    summary_upto: 0,
    session_memory: memory,
    session_memory_upto: 12,
    session_memory_at: Date.now() / 1000,
    session_memory_fp: rangeFingerprint(msgs3, 12),
  };
  const before = hits;
  const ok3 = await compressHistory(s3, { cfg });
  check("记忆复用成功", ok3 === true && hits === before, `${ok3} / ${hits - before}`);
  check("记忆写入摘要", s3["summary"] === memory.trim(), String(s3["summary"]).slice(0, 40));

  // 4) 停止：不发请求
  const s4: Dict = { id: "s_c4", messages: makeMsgs(), summary_upto: 0 };
  const beforeStop = hits;
  const ok4 = await compressHistory(s4, { cfg, stop: { isSet: () => true } });
  check("停止直接失败", ok4 === false && hits === beforeStop);

  // 5) 连续失败 → 熔断（用不同内容避开 quickChat 缓存）
  failMode = true;
  const s5: Dict = { id: "s_c5", messages: makeMsgs("f"), summary_upto: 0 };
  const t0 = 1000;
  await compressHistory(s5, { cfg, nowSec: t0 });
  await compressHistory(s5, { cfg, nowSec: t0 + 1 });
  await compressHistory(s5, { cfg, nowSec: t0 + 2 });
  check("熔断生效", compressBlocked("s_c5", t0 + 3) === true);
  failMode = false;

  // 6) 登记表
  check("begin 首次", beginCompress("s_reg") === true);
  check("begin 重复", beginCompress("s_reg") === false && compressBusy("s_reg") === true);
  const ev = compressStopEvent("s_reg");
  check("cancel 置位", cancelCompress("s_reg") === true && ev?.isSet() === true);
  endCompress("s_reg");
  check("end 释放", compressBusy("s_reg") === false && compressStopEvent("s_reg") === null);

  // 7) applySummary / sessionMemoryReady 直接行为
  const s7: Dict = { id: "s_c7", messages: [{ role: "user", content: "a" }] };
  applySummary(s7, "摘要", 1, [], s7["messages"] as unknown[], 0);
  check("applySummary 字段", s7["summary"] === "摘要" && s7["summary_upto"] === 1
    && s7["summary_stage"] === "auto");
  check("短记忆不复用", sessionMemoryReady({ session_memory: "短" }, 0) === "");

  if (failures.length) {
    console.log("FAIL compress-history");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   compress-history");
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

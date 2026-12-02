/**
 * 压缩落盘 / 后台预压缩 / 工作集压缩的功能验证（TS 单侧）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/compress-save.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-compress-save-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(join(dataDir, "sessions"), { recursive: true });
mkdirSync(join(dataDir, "session_store"), { recursive: true });
mkdirSync(dataDir, { recursive: true });

const { defaultConfig } = await import("../../apps/server/src/domain/config.ts");
const {
  compressHistory, maybeCompactWorkingSet, maybePrecompress, saveSummary,
} = await import("../../apps/server/src/domain/compress.ts");
const sessions = await import("../../apps/server/src/domain/sessions.ts");

type Dict = Record<string, unknown>;

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    return Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: "【摘要】\n## 主要请求与意图\n- ok\n\n【记忆要点】\n- 记住 Z",
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
    });
  },
});
const base = `http://127.0.0.1:${stub.port}`;

function cfgOf(extra: Dict): Dict {
  return {
    ...defaultConfig(),
    chat_kind: "openai",
    chat_api_key: "k",
    chat_url: base,
    chat_model: "m",
    token_profile: "quality",
    hybrid_mode: "off",
    compress_keep_ratio: 0.1,
    compress_summary_tokens: 512,
    ...extra,
  } as Dict;
}

function makeMessages(prefix: string, count = 14, size = 300): Dict[] {
  const out: Dict[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${prefix}${i}:` + "x".repeat(size),
    });
  }
  out.push({ role: "user", content: `${prefix}当前问题` });
  return out;
}

function addSession(sid: string, messages: Dict[]): Dict {
  const s = {
    id: sid, title: "t", updated_at: 1, messages,
  } as unknown as Parameters<typeof sessions.saveSession>[0];
  sessions.mutateSessions((d) => {
    d.sessions.push(s);
    return "";
  });
  sessions.saveSession(s);
  return s as unknown as Dict;
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  // 1) compressHistory + saveSummary 落盘（含标记合并）
  const cfg = cfgOf({});
  const s1 = addSession("s_save", makeMessages("a"));
  const ok1 = await compressHistory(s1, { cfg });
  check("压缩成功", ok1 === true);
  const up = Number(s1["summary_upto"]);
  // 磁盘上先塞一条不同 at 的旧标记，验证合并而不是覆盖。
  // 用快照而不是同一个对象：live 会话与 s1 是同一个引用，直接改会互相污染。
  const snapshot = JSON.parse(JSON.stringify(s1)) as Dict;
  sessions.mutateSession("s_save", (sess) => {
    (sess as unknown as Dict)["compress_marks"] = [
      { at: 111, index: 1, upto: 1, count: 1 },
    ];
    return "";
  });
  const saved = saveSummary("s_save", snapshot);
  check("落盘返回会话", Boolean(saved) && String(saved?.["summary"]).includes("主要请求与意图"),
    JSON.stringify(saved?.["summary"]));
  const disk1 = sessions.loadSession("s_save", false) as unknown as Dict;
  check("摘要已持久化", String(disk1["summary"]).includes("主要请求与意图")
    && Number(disk1["summary_upto"]) === up, JSON.stringify(disk1["summary_upto"]));
  const marks = disk1["compress_marks"] as Dict[];
  check("标记合并", Array.isArray(marks) && marks.length === 2
    && marks.some((m) => Number(m["at"]) === 111)
    && marks.some((m) => Number(m["upto"]) === up), JSON.stringify(marks));

  // 2) 区间被改动 → 丢弃本次摘要
  sessions.mutateSession("s_save", (sess) => {
    const msgs = (sess as unknown as Dict)["messages"] as Dict[];
    msgs[0]["content"] = "被人改过了";
    return "";
  });
  const s2: Dict = {
    id: "s_save",
    summary: "新摘要",
    summary_upto: up,
    messages: ((sessions.loadSession("s_save", false) as unknown as Dict)["messages"] as Dict[])
      .map((m, i) => (i === 0 ? { ...m, content: "旧内容" } : m)),
  };
  const saved2 = saveSummary("s_save", s2);
  check("区间变化丢弃", saved2 === null, JSON.stringify(saved2));
  const disk2 = sessions.loadSession("s_save", false) as unknown as Dict;
  check("旧摘要仍在", String(disk2["summary"]).includes("主要请求与意图"));

  // 3) maybePrecompress（auto：已超窗口 → 直接压）
  const cfgAuto = cfgOf({ chat_context_limit: 2000, chat_reserve_output: 100 });
  addSession("s_auto", makeMessages("b", 14, 500));
  const okAuto = await maybePrecompress("s_auto", { background: false, cfg: cfgAuto });
  const diskAuto = sessions.loadSession("s_auto", false) as unknown as Dict;
  check("auto 预压缩", okAuto === true && String(diskAuto["summary"]).includes("主要请求与意图")
    && Number(diskAuto["summary_upto"]) > 0, JSON.stringify(diskAuto["summary_upto"]));

  // 4) maybePrecompress（collapse：到 80% 预算先轻压）
  const cfgCollapse = cfgOf({
    chat_context_limit: 20000,
    chat_output_headroom: 0,
    chat_max_tokens: 0,
    history_collapse_ratio: 0.8,
    history_collapse_keep_ratio: 0.32,
  });
  const big = makeMessages("c", 40, 1200);
  addSession("s_collapse", big);
  const okCollapse = await maybePrecompress("s_collapse", { background: false, cfg: cfgCollapse });
  const diskCollapse = sessions.loadSession("s_collapse", false) as unknown as Dict;
  check("collapse 预压缩", okCollapse === true
    && diskCollapse["summary_stage"] === "collapse"
    && Number(diskCollapse["summary_upto"]) > 0, JSON.stringify({
    stage: diskCollapse["summary_stage"], upto: diskCollapse["summary_upto"],
  }));

  // 5) 工作集压缩
  const cfgWs = cfgOf({
    token_profile: "balanced",
    history_working_set_tokens: 500,
  });
  addSession("s_ws", makeMessages("d", 14, 500));
  const okWs = await maybeCompactWorkingSet("s_ws", { background: false, cfg: cfgWs });
  const diskWs = sessions.loadSession("s_ws", false) as unknown as Dict;
  check("工作集压缩", okWs === true && String(diskWs["summary"]).includes("主要请求与意图")
    && Number(diskWs["summary_upto"]) > 0, JSON.stringify(diskWs["summary_upto"]));

  if (failures.length) {
    console.log("FAIL compress-save");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   compress-save");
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

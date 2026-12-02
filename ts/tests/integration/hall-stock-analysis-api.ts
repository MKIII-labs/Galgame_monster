/**
 * 模拟股市训练 / 报告接口验证：prediction / analysis / audit / archive / risk / report / corporate。
 * SQLite 由测试预置，不联网。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/hall-stock-analysis-api.ts
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";
import { SCHEMA } from "../../apps/server/src/domain/stock/db.ts";

type Dict = Record<string, unknown>;

const TOKEN = "hall-analysis-token";
const DAYS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]
  .map((d) => `2024-01-${d}`);

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-hall-ana-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: "", order: [], deleted: [], saved_at: 1 }, null, 2), "utf8");

const db = new Database(join(dataDir, "stock.db"), { create: true });
db.exec(SCHEMA);

db.query(
  "INSERT INTO games(id,name,mode,market,status,created_at,start_date,end_date,cursor_date,"
  + "initial_cash,commission,min_commission,stamp_duty,transfer_fee,slippage,benchmark) "
  + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
).run("g1", "训练对局", "replay", "stock", "running", 2000, DAYS[0], DAYS[9], DAYS[4],
  1000000, 0.00025, 5, 0.0005, 0.00001, 0.001, "sh000300");
db.query(
  "INSERT INTO games(id,name,mode,market,status,created_at,start_date,end_date,cursor_date,"
  + "initial_cash,commission,min_commission,stamp_duty,transfer_fee,slippage,benchmark) "
  + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
).run("g2", "已结束对局", "replay", "stock", "finished", 1000, DAYS[0], DAYS[9], DAYS[9],
  1000000, 0.00025, 5, 0.0005, 0.00001, 0.001, "sh000300");

db.query("INSERT INTO players(id,game_id,name,kind,persona,cash,initial_cash,realized_pnl) "
  + "VALUES(?,?,?,?,?,?,?,?)").run("you", "g1", "你", "human", "", 1000990, 1000000, 995);
db.query("INSERT INTO players(id,game_id,name,kind,persona,cash,initial_cash,realized_pnl) "
  + "VALUES(?,?,?,?,?,?,?,?)").run("ai_value", "g1", "价值派老陈", "ai", "ai_value", 899995, 1000000, 0);

for (const [sym, name, kind, tradable] of [
  ["sh000300", "沪深300", "index", 0],
  ["sh600519", "贵州茅台", "stock", 1],
] as Array<[string, string, string, number]>) {
  db.query("INSERT INTO symbols(game_id,symbol,name,kind,tradable) VALUES(?,?,?,?,?)")
    .run("g1", sym, name, kind, tradable);
}

DAYS.forEach((date, i) => {
  db.query("INSERT INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
    + "VALUES(?,?,?,?,?,?,?,?,?)")
    .run("g1", "sh000300", date, 3000 + i * 10, 3010 + i * 10, 2990 + i * 10,
      3000 + i * 10, 100000, 0);
  db.query("INSERT INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
    + "VALUES(?,?,?,?,?,?,?,?,?)")
    .run("g1", "sh600519", date, 1000 + i, 1010 + i, 990 + i, 1000 + i, 50000, 0);
});

// ai_value 持有 100 股（公司行为用）
db.query("INSERT INTO positions(game_id,player_id,symbol,qty,available_qty,avg_cost) "
  + "VALUES(?,?,?,?,?,?)").run("g1", "ai_value", "sh600519", 100, 100, 1000);

// 两笔成交：买 100@1000、卖 100@1010
db.query("INSERT INTO trades(id,game_id,player_id,symbol,side,date,qty,price,fee,amount,"
  + "realized_pnl,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("t1", "g1", "you", "sh600519", "buy", DAYS[1], 100, 1000, 5, 100000, 0, 100);
db.query("INSERT INTO trades(id,game_id,player_id,symbol,side,date,qty,price,fee,amount,"
  + "realized_pnl,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("t2", "g1", "you", "sh600519", "sell", DAYS[3], 100, 1010, 5, 101000, 995, 200);
db.query("INSERT INTO trades(id,game_id,player_id,symbol,side,date,qty,price,fee,amount,"
  + "realized_pnl,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("t3", "g1", "ai_value", "sh600519", "buy", DAYS[1], 100, 1000, 5, 100000, 0, 210);

[1000000, 1010000, 1020000, 1015000, 1030000].forEach((equity, i) => {
  db.query("INSERT INTO snapshots(game_id,player_id,date,cash,market_value,equity,pnl) "
    + "VALUES(?,?,?,?,?,?,?)").run("g1", "you", DAYS[i], equity, 0, equity, equity - 1000000);
  db.query("INSERT INTO snapshots(game_id,player_id,date,cash,market_value,equity,pnl) "
    + "VALUES(?,?,?,?,?,?,?)").run("g1", "ai_value", DAYS[i], 899995, 100400, 1000395, 395);
});

db.query("INSERT INTO predictions(id,game_id,player_id,created_date,target,horizon,"
  + "direction,base_close,threshold,due_date,settle_close,actual_pct,hit,created_at,settled_at) "
  + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("pp_1", "g1", "you", DAYS[0], "benchmark", 1, "up", 3000, 0.5, DAYS[1],
    3010, 0.333, 1, 100, 200);

db.query("INSERT INTO analyses(id,game_id,player_id,date,kind,text,keywords,created_at) "
  + "VALUES(?,?,?,?,?,?,?,?)")
  .run("an_1", "g1", "ai_value", DAYS[2], "个股", "茅台突破平台，量能配合。", "茅台,突破", 300);
db.query("INSERT INTO analysis_symbols(game_id,analysis_id,symbol) VALUES(?,?,?)")
  .run("g1", "an_1", "sh600519");

// g2：已结束，两条分析待归档
db.query("INSERT INTO analyses(id,game_id,player_id,date,kind,text,keywords,created_at) "
  + "VALUES(?,?,?,?,?,?,?,?)").run("an_2", "g2", "ai_value", DAYS[1], "复盘", "旧复盘一", "", 100);
db.query("INSERT INTO analyses(id,game_id,player_id,date,kind,text,keywords,created_at) "
  + "VALUES(?,?,?,?,?,?,?,?)").run("an_3", "g2", "ai_value", DAYS[2], "复盘", "旧复盘二", "", 110);
db.close();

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
    body: JSON.stringify({ game_id: "g1", ...body }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---- 风险指标 ----
  const risk = await post(base, "/api/hall/stock/risk", {});
  const r = (risk["risk"] as Dict) ?? {};
  check("风险指标", risk["ok"] === true && r["days"] === 5
    && r["closed_trades"] === 1 && r["win_rate"] === 100
    && r["profit_factor"] === 0 && r["equity"] === 1030000
    && r["total_return"] === 3 && r["benchmark_return"] === 1.33
    && r["excess_return"] === 1.67 && Number(r["max_drawdown"]) > 0,
    JSON.stringify(r));

  // ---- 审计 ----
  const audit = await post(base, "/api/hall/stock/audit", {});
  check("一致性审计", audit["ok"] === true
    && ((audit["problems"] as unknown[]) ?? []).length === 0,
    JSON.stringify(audit));

  // ---- 下注 ----
  const predict = await post(base, "/api/hall/stock/predict", {
    target: "600519", horizon: 1, direction: "up",
  });
  const pred = (predict["prediction"] as Dict) ?? {};
  check("下注", predict["ok"] === true && pred["target"] === "sh600519"
    && pred["target_name"] === "贵州茅台" && pred["horizon"] === 1
    && pred["due_date"] === DAYS[5] && pred["settled"] === false
    && pred["remaining_days"] === 1 && pred["direction_label"] === "看涨"
    && (predict["analysis"] as Dict)?.["prediction_stats"] !== undefined,
    JSON.stringify(predict).slice(0, 400));

  const dup = await post(base, "/api/hall/stock/predict", {
    target: "600519", horizon: 1, direction: "up",
  });
  check("重复下注", dup["__status"] === 400
    && String(dup["error"]).includes("已经对这只标的"), JSON.stringify(dup));

  const badHorizon = await post(base, "/api/hall/stock/predict", {
    target: "600519", horizon: 2, direction: "up",
  });
  check("非法期限", badHorizon["__status"] === 400
    && badHorizon["error"] === "期限必须是 1 / 3 / 5 个交易日", JSON.stringify(badHorizon));

  const badDir = await post(base, "/api/hall/stock/predict", {
    target: "600519", horizon: 3, direction: "sideways",
  });
  check("非法方向", badDir["__status"] === 400
    && badDir["error"] === "方向只能是 看涨 / 看平 / 看跌", JSON.stringify(badDir));

  const notPool = await post(base, "/api/hall/stock/predict", {
    target: "000001", horizon: 3, direction: "up",
  });
  check("标的不在池", notPool["__status"] === 400
    && notPool["error"] === "这只标的不在本局观察池里", JSON.stringify(notPool));

  // ---- 训练面板 ----
  const bundle = await post(base, "/api/hall/stock/analysis", {});
  const ps = (bundle["prediction_stats"] as Dict) ?? {};
  const board = (bundle["scoreboard"] as Dict) ?? {};
  const ref = (bundle["reference"] as Dict) ?? {};
  check("训练面板", bundle["ok"] === true
    && (bundle["regime"] as Dict)?.["label"] !== undefined
    && ((bundle["predictions"] as unknown[]) ?? []).length === 2
    && ps["total"] === 2 && ps["settled"] === 1 && ps["hits"] === 1
    && (ps["streak"] as Dict)?.["type"] === "hit"
    && ((board["trades"] as unknown[]) ?? []).length === 2
    && ((board["trades"] as Dict[])[0]?.["fwd1"]) === 0.1
    && (board["stats"] as Dict)?.["buy_count"] === 0
    && (board["stats"] as Dict)?.["sell_count"] === 0
    && ((ref["players"] as unknown[]) ?? []).length === 2
    && ((ref["players"] as Dict[])[0]?.["nav"] as unknown[]).length === 5,
    JSON.stringify(bundle).slice(0, 500));

  // ---- 报告 ----
  const md = await post(base, "/api/hall/stock/report", { fmt: "markdown" });
  const mdText = String(md["text"] ?? "");
  check("Markdown 报告", md["ok"] === true && md["format"] === "markdown"
    && md["filename"] === "report_g1_20240105.md"
    && mdText.includes("# 模拟股市报告") && mdText.includes("## 参与者")
    && mdText.includes("## 成交记录") && mdText.includes("## 风险指标")
    && mdText.includes("最大回撤"), JSON.stringify(md).slice(0, 300));

  const csv = await post(base, "/api/hall/stock/report", { fmt: "csv" });
  check("CSV 报告", csv["ok"] === true && csv["format"] === "csv"
    && csv["filename"] === "report_g1_20240105.csv"
    && String(csv["text"]).startsWith("date,player_id,symbol,side,qty,price,amount,fee,realized_pnl")
    && String(csv["text"]).includes("2024-01-02") && String(csv["text"]).includes(",sell,"),
    JSON.stringify(csv).slice(0, 300));

  const badFmt = await post(base, "/api/hall/stock/report", { fmt: "pdf" });
  check("非法报告格式", badFmt["__status"] === 400
    && String(badFmt["error"]).includes("不支持的报告格式"), JSON.stringify(badFmt));

  // ---- 公司行为 ----
  const div = await post(base, "/api/hall/stock/corporate", {
    symbol: "600519", action: { kind: "dividend", per_10: 5 },
  });
  check("现金分红", div["ok"] === true && (div["result"] as Dict)?.["players"] === 1
    && (div["result"] as Dict)?.["cash_total"] === 50,
    JSON.stringify(div));

  const split = await post(base, "/api/hall/stock/corporate", {
    symbol: "600519", action: { kind: "split", per_10: 3 },
  });
  check("送转", split["ok"] === true && (split["result"] as Dict)?.["players"] === 1,
    JSON.stringify(split));

  const stateAfter = await post(base, "/api/hall/stock/state", {});
  const ai = ((stateAfter["game"] as Dict)?.["players"] as Dict[])
    ?.find((p) => p["id"] === "ai_value") ?? {};
  const pos = ((ai["positions"] as Dict[]) ?? [])[0] ?? {};
  check("送转后持仓", Number(pos["qty"]) === 130
    && Number(pos["available_qty"]) === 100
    && Math.abs(Number(pos["avg_cost"]) - 769.230769) < 0.001,
    JSON.stringify({ ai }));

  const suspend = await post(base, "/api/hall/stock/corporate", {
    symbol: "600519", kind: "suspend",
  });
  check("停牌", suspend["ok"] === true
    && (suspend["result"] as Dict)?.["kind"] === "suspend", JSON.stringify(suspend));

  const badKind = await post(base, "/api/hall/stock/corporate", {
    symbol: "600519", action: { kind: "rights" },
  });
  check("不支持的公司行为", badKind["__status"] === 400
    && String(badKind["error"]).includes("不支持的公司行为"), JSON.stringify(badKind));

  // ---- 冷热归档 ----
  const archRun = await post(base, "/api/hall/stock/archive", { game_id: "g1" });
  check("运行中对局不能归档", archRun["__status"] === 400
    && archRun["error"] === "只有已结束的对局才做冷热归档", JSON.stringify(archRun));

  const archived = await post(base, "/api/hall/stock/archive", {
    game_id: "g2", keep_days: 0,
  });
  check("冷热归档", archived["ok"] === true && archived["moved"] === 2,
    JSON.stringify(archived));

  const coldSearch = await post(base, "/api/hall/stock/analyses", {
    game_id: "g2", q: "旧复盘",
  });
  check("归档后仍可检索", coldSearch["ok"] === true && coldSearch["total"] === 2,
    JSON.stringify(coldSearch));

  const auditMissing = await post(base, "/api/hall/stock/audit", { game_id: "nope" });
  check("不存在对局审计", auditMissing["__status"] === 400
    && auditMissing["error"] === "对局不存在", JSON.stringify(auditMissing));

  if (failures.length) {
    console.log("FAIL hall-stock-analysis-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   hall-stock-analysis-api");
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

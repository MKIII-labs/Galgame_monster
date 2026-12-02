/**
 * 功能大厅：模拟股市只读接口验证（SQLite 由测试预置，不依赖 Python / 网络）。
 * 用法（仓库根目录）：bun run ts/tests/integration/hall-stock-api.ts
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";
import { SCHEMA } from "../../apps/server/src/domain/stock/db.ts";

type Dict = Record<string, unknown>;

const TOKEN = "hall-stock-token";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-hall-stock-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: "", order: [], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);

const DAYS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]
  .map((d) => `2024-01-${d}`);

const db = new Database(join(dataDir, "stock.db"), { create: true });
db.exec(SCHEMA);

db.query(
  "INSERT INTO games(id,name,mode,market,status,created_at,start_date,end_date,cursor_date,"
  + "initial_cash,commission,min_commission,stamp_duty,transfer_fee,slippage,benchmark) "
  + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
).run("g1", "测试对局", "replay", "stock", "running", 2000, DAYS[0], DAYS[9], DAYS[4],
  1000000, 0.00025, 5, 0.0005, 0.00001, 0.001, "sh000300");
db.query(
  "INSERT INTO games(id,name,mode,market,status,created_at,start_date,end_date,cursor_date,"
  + "initial_cash,commission,min_commission,stamp_duty,transfer_fee,slippage,benchmark) "
  + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
).run("g0", "旧对局", "replay", "stock", "finished", 1000, DAYS[0], DAYS[9], DAYS[9],
  500000, 0.00025, 5, 0.0005, 0.00001, 0.001, "sh000300");

db.query("INSERT INTO players(id,game_id,name,kind,persona,cash,initial_cash,realized_pnl) "
  + "VALUES(?,?,?,?,?,?,?,?)").run("you", "g1", "你", "human", "", 900000, 1000000, 0);
db.query("INSERT INTO players(id,game_id,name,kind,persona,cash,initial_cash,realized_pnl) "
  + "VALUES(?,?,?,?,?,?,?,?)")
  .run("ai_value", "g1", "价值派老陈", "ai", "价值投资", 1000000, 1000000, 0);

db.query("INSERT INTO symbols(game_id,symbol,name,kind,tradable) VALUES(?,?,?,?,?)")
  .run("g1", "sh000300", "沪深300", "index", 1);
db.query("INSERT INTO symbols(game_id,symbol,name,kind,tradable) VALUES(?,?,?,?,?)")
  .run("g1", "sh600519", "贵州茅台", "stock", 1);

DAYS.forEach((date, i) => {
  db.query("INSERT INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
    + "VALUES(?,?,?,?,?,?,?,?,?)")
    .run("g1", "sh000300", date, 3000 + i * 10, 3010 + i * 10, 2990 + i * 10,
      3000 + i * 10, 100000, 0);
  db.query("INSERT INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
    + "VALUES(?,?,?,?,?,?,?,?,?)")
    .run("g1", "sh600519", date, 1000 + i, 1010 + i, 990 + i, 1000 + i, 50000, 0);
});

db.query("INSERT INTO positions(game_id,player_id,symbol,qty,available_qty,avg_cost) "
  + "VALUES(?,?,?,?,?,?)").run("g1", "you", "sh600519", 100, 100, 1000);
db.query("INSERT INTO trades(id,game_id,player_id,symbol,side,date,qty,price,fee,amount,"
  + "realized_pnl,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("t1", "g1", "you", "sh600519", "buy", DAYS[2], 100, 1000, 5, 100000, 0, 500);
db.query("INSERT INTO snapshots(game_id,player_id,date,cash,market_value,equity,pnl) "
  + "VALUES(?,?,?,?,?,?,?)").run("g1", "you", DAYS[4], 900000, 100400, 1000400, 400);
db.query("INSERT INTO journals(game_id,player_id,date,text,created_at) VALUES(?,?,?,?,?)")
  .run("g1", "ai_value", DAYS[4], "今天没有操作，继续观察。", 900);
db.query("INSERT INTO orders(id,game_id,player_id,created_date,symbol,side,qty,status,reason,"
  + "reject,fill_date,fill_price,fee,created_at,limit_price,filled_qty,pending_days) "
  + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("o1", "g1", "you", DAYS[4], "sh600519", "buy", 100, "pending", "", "", "", 0, 0, 950, 990, 0, 0);
db.query("INSERT INTO analyses(id,game_id,player_id,date,kind,text,keywords,created_at) "
  + "VALUES(?,?,?,?,?,?,?,?)")
  .run("an_1", "g1", "ai_value", DAYS[3], "个股", "茅台突破平台，量能配合。", "茅台,突破", 800);
db.query("INSERT INTO analysis_symbols(game_id,analysis_id,symbol) VALUES(?,?,?)")
  .run("g1", "an_1", "sh600519");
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
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---- 列表 ----
  const list = await post(base, "/api/hall/stock/list", {});
  const games = (list["games"] as Dict[]) ?? [];
  check("对局列表", list["ok"] === true && games.length === 2
    && games[0]?.["id"] === "g1" && games[0]?.["market"] === "stock"
    && games[0]?.["mode"] === "replay" && games[0]?.["equity"] === 1000400
    && games[0]?.["return_pct"] === 0.04, JSON.stringify(list));

  // ---- 完整状态 ----
  const st = await post(base, "/api/hall/stock/state", { game_id: "g1" });
  const g = (st["game"] as Dict) ?? {};
  const players = (g["players"] as Dict[]) ?? [];
  const you = players.find((p) => p["id"] === "you") ?? {};
  const syms = (g["symbols"] as Dict[]) ?? [];
  const moutai = syms.find((s) => s["symbol"] === "sh600519") ?? {};
  check("对局状态", st["ok"] === true && g["cursor_date"] === DAYS[4]
    && g["next_date"] === DAYS[5] && g["remaining_days"] === 5
    && Number(g["initial_cash"]) === 1000000
    && (g["pending_orders"] as unknown[]).length === 1
    && (g["trades"] as unknown[]).length === 1
    && g["ai_count"] === 1 && g["ai_ready"] === true
    && (g["fees"] as Dict)?.["commission"] === 0.00025,
    JSON.stringify({ g: { ...g, players: undefined } }));

  check("参与者资产", you["cash"] === 900000 && you["market_value"] === 100400
    && you["equity"] === 1000400 && you["return_pct"] === 0.04
    && (you["positions"] as Dict[])[0]?.["symbol"] === "sh600519"
    && (you["positions"] as Dict[])[0]?.["pnl_pct"] === 0.4,
    JSON.stringify(you));

  check("观察池行情", moutai["last"] === 1004 && moutai["change_pct"] === 0.1,
    JSON.stringify(moutai));
  check("基准与行情状态", (g["benchmark"] as Dict)?.["symbol"] === "sh000300"
    && (g["benchmark"] as Dict)?.["current_close"] === 3040
    && (g["benchmark"] as Dict)?.["return_pct"] === 1.33
    && (g["regime"] as Dict)?.["label"] !== undefined
    && (g["journals"] as Dict)?.["ai_value"] !== undefined,
    JSON.stringify({ b: g["benchmark"], r: g["regime"] }));

  // ---- 日 K ----
  const bars = await post(base, "/api/hall/stock/bars", {
    game_id: "g1", symbol: "600519", limit: 120,
  });
  const barRows = (bars["bars"] as Dict[]) ?? [];
  check("日 K", bars["ok"] === true && barRows.length === 5
    && barRows[0]?.["date"] === DAYS[0] && barRows[4]?.["close"] === 1004,
    JSON.stringify(bars).slice(0, 200));

  const marked = await post(base, "/api/hall/stock/bars", {
    game_id: "g1", symbol: "sh600519", marks: true,
  });
  check("日 K 带成交点", marked["ok"] === true && marked["as_of"] === DAYS[4]
    && ((marked["marks"] as Dict[]) ?? []).length === 1
    && (marked["marks"] as Dict[])[0]?.["player_name"] === "你",
    JSON.stringify(marked).slice(0, 300));

  const notInPool = await post(base, "/api/hall/stock/bars", {
    game_id: "g1", symbol: "sh600000",
  });
  check("标的不在观察池", notInPool["__status"] === 400
    && notInPool["error"] === "这只标的不在本局观察池里", JSON.stringify(notInPool));

  const noGame = await post(base, "/api/hall/stock/state", { game_id: "nope" });
  check("对局不存在", noGame["__status"] === 400
    && noGame["error"] === "对局不存在", JSON.stringify(noGame));

  // ---- 成交 / 时间轴 ----
  const trades = await post(base, "/api/hall/stock/trades", { game_id: "g1" });
  const tradeRows = (trades["trades"] as Dict[]) ?? [];
  check("成交台账", trades["ok"] === true && tradeRows.length === 1
    && tradeRows[0]?.["symbol"] === "sh600519" && tradeRows[0]?.["name"] === "贵州茅台"
    && tradeRows[0]?.["player_kind"] === "human", JSON.stringify(trades));

  const filtered = await post(base, "/api/hall/stock/trades", {
    game_id: "g1", symbol: "000001",
  });
  check("按标的过滤成交", filtered["ok"] === true
    && ((filtered["trades"] as unknown[]) ?? []).length === 0, JSON.stringify(filtered));

  const timeline = await post(base, "/api/hall/stock/timeline", { game_id: "g1" });
  check("时间轴", timeline["ok"] === true
    && JSON.stringify(timeline["dates"]) === JSON.stringify(DAYS.slice(0, 5)),
    JSON.stringify(timeline));

  // ---- 历史回溯 ----
  const at = await post(base, "/api/hall/stock/state_at", {
    game_id: "g1", date: DAYS[2], symbol: "sh600519",
  });
  const s = (at["state"] as Dict) ?? {};
  const youAt = ((s["players"] as Dict[]) ?? []).find((p) => p["id"] === "you") ?? {};
  check("历史回溯", at["ok"] === true && s["as_of"] === DAYS[2]
    && s["readonly"] === true && youAt["cash"] === 899995
    && (youAt["positions"] as Dict[])[0]?.["avg_cost"] === 1000.05
    && youAt["equity"] === 1000195
    && ((s["analyses"] as unknown[]) ?? []).length === 0
    && (s["chart"] as Dict)?.["symbol"] === "sh600519"
    && ((s["chart"] as Dict)?.["bars"] as unknown[]).length === 3,
    JSON.stringify({ as_of: s["as_of"], youAt }));

  const clampAt = await post(base, "/api/hall/stock/state_at", {
    game_id: "g1", date: "2024-02-01",
  });
  check("回溯日期夹到当前模拟日", clampAt["ok"] === true
    && (clampAt["state"] as Dict)?.["as_of"] === DAYS[4], JSON.stringify(clampAt).slice(0, 200));

  const badDate = await post(base, "/api/hall/stock/state_at", {
    game_id: "g1", date: "abc",
  });
  check("回溯日期格式", badDate["__status"] === 400
    && String(badDate["error"]).includes("时间点格式不对"), JSON.stringify(badDate));

  const cmp = await post(base, "/api/hall/stock/compare", {
    game_id: "g1", dates: [DAYS[1], DAYS[3]],
  });
  check("多时点对比", cmp["ok"] === true && cmp["count"] === 2
    && ((cmp["nodes"] as Dict[]) ?? []).length === 2, JSON.stringify(cmp).slice(0, 200));

  const cmpFew = await post(base, "/api/hall/stock/compare", {
    game_id: "g1", dates: [DAYS[1]],
  });
  check("对比至少两点", cmpFew["__status"] === 400
    && cmpFew["error"] === "至少要选择 2 个时间点做对比", JSON.stringify(cmpFew));

  const cmpMany = await post(base, "/api/hall/stock/compare", {
    game_id: "g1", dates: [DAYS[1], DAYS[2], DAYS[3], DAYS[4]],
  });
  check("对比最多三点", cmpMany["__status"] === 400
    && cmpMany["error"] === "最多同时对比 3 个时间点", JSON.stringify(cmpMany));

  // ---- 分析检索 ----
  const ans = await post(base, "/api/hall/stock/analyses", { game_id: "g1", q: "茅台" });
  const items = (ans["items"] as Dict[]) ?? [];
  check("分析检索", ans["ok"] === true && ans["total"] === 1 && items.length === 1
    && items[0]?.["id"] === "an_1" && items[0]?.["player_name"] === "价值派老陈"
    && JSON.stringify(items[0]?.["symbols"]) === JSON.stringify(["sh600519"])
    && ans["engine"] === "like", JSON.stringify(ans));

  const ansSymbol = await post(base, "/api/hall/stock/analyses", {
    game_id: "g1", symbol: "600519",
  });
  check("按标的筛分析", ansSymbol["ok"] === true && ansSymbol["total"] === 1,
    JSON.stringify(ansSymbol));

  const ansKind = await post(base, "/api/hall/stock/analyses", {
    game_id: "g1", kind: "复盘",
  });
  check("按类型筛分析", ansKind["ok"] === true && ansKind["total"] === 0, JSON.stringify(ansKind));

  const kinds = await post(base, "/api/hall/stock/analysis_kinds", {});
  check("分析类型", kinds["ok"] === true && (kinds["kinds"] as string[]).length === 6
    && kinds["engine"] === "like", JSON.stringify(kinds));

  // ---- 标的搜索（走币市固定名单，不联网） ----
  const emptyQ = await post(base, "/api/hall/stock/search", { q: "  " });
  check("空搜索", emptyQ["ok"] === true
    && (emptyQ["items"] as unknown[]).length === 0, JSON.stringify(emptyQ));

  const coin = await post(base, "/api/hall/stock/search", { q: "比特币" });
  check("币市搜索", coin["ok"] === true && (coin["items"] as Dict[]).length === 1
    && (coin["items"] as Dict[])[0]?.["symbol"] === "BTCUSDT"
    && (coin["items"] as Dict[])[0]?.["type"] === "币", JSON.stringify(coin));

  const coinCode = await post(base, "/api/hall/stock/search", { q: "ethusdt" });
  check("币市代码搜索", coinCode["ok"] === true
    && (coinCode["items"] as Dict[])[0]?.["code"] === "ETH", JSON.stringify(coinCode));

  // ---- 删除 ----
  const del = await post(base, "/api/hall/stock/delete", { game_id: "g0" });
  check("删除对局", del["ok"] === true, JSON.stringify(del));
  const list2 = await post(base, "/api/hall/stock/list", {});
  check("删除后列表", ((list2["games"] as unknown[]) ?? []).length === 1, JSON.stringify(list2));

  const delMissing = await post(base, "/api/hall/stock/delete", { game_id: "g0" });
  check("删除不存在的对局", delMissing["__status"] === 400
    && delMissing["error"] === "对局不存在", JSON.stringify(delMissing));

  if (failures.length) {
    console.log("FAIL hall-stock-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   hall-stock-api");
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

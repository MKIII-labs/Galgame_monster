/**
 * 模拟股市写侧验证：开局 / 加标的 / 下单 / T+1 / 撤单 / 推进撮合 / 限价超时 / AI 无密钥。
 * 行情用测试注入，不联网；开局通过 domain 调用（路由 create 会拉真实行情）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/hall-stock-trade-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";
import { configure } from "../../apps/server/src/domain/stock/db.ts";
import { addSymbol, createGame } from "../../apps/server/src/domain/stock/trade.ts";

type Dict = Record<string, unknown>;

const TOKEN = "hall-stock-trade-token";
const DATES = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]
  .map((d) => `2024-01-${d}`);

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-hall-trade-"));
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

function barsOf(openAt: (i: number) => number, volume = 1_000_000): Dict[] {
  return DATES.map((date, i) => {
    const open = openAt(i);
    return {
      date, open, high: open + 5, low: open - 5, close: open,
      volume, amount: 0,
    };
  });
}

const MAOTAI = barsOf((i) => 1000 + i * 2);
const PINGAN = barsOf((i) => Math.round((10 + i * 0.1) * 100) / 100);
const PUFA = barsOf((i) => 7 + i * 0.05);
const BENCH = barsOf((i) => 3000 + i * 10);

configure(join(dataDir, "stock.db"));
const created = await createGame({
  mode: "replay",
  market: "stock",
  symbols: [{ symbol: "600519" }, { symbol: "000001" }],
  days: 6,
  aiCount: 1,
  initialCash: 1000000,
  barsBySymbol: { sh600519: MAOTAI, sz000001: PINGAN },
  benchmarkBars: BENCH,
  names: { sh600519: "贵州茅台", sz000001: "平安银行" },
});
const gameId = String((created as Dict)["id"] ?? "");
if (!gameId) {
  console.error("开局失败", created);
  process.exit(2);
}
const add = await addSymbol(gameId, "sh600000", { sh600000: PUFA }, { sh600000: "浦发银行" });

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
    body: JSON.stringify({ game_id: gameId, ...body }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---- 开局 / 加标的（domain 调用） ----
  check("开局", created["cursor_date"] === DATES[3]
    && created["start_date"] === DATES[3] && created["end_date"] === DATES[9]
    && created["remaining_days"] === 6 && created["ai_count"] === 1
    && (created["symbols"] as Dict[]).length === 2
    && ((created["players"] as Dict[]) ?? []).length === 2,
    JSON.stringify({ c: created.cursor_date, s: created.start_date, r: created.remaining_days }));
  check("加标的", add["ok"] !== false && add["symbol"] === "sh600000"
    && add["name"] === "浦发银行"
    && ((add["game"] as Dict)?.["symbols"] as Dict[]).length === 3,
    JSON.stringify(add).slice(0, 200));

  // ---- 下单校验 ----
  const lot = await post(base, "/api/hall/stock/order", {
    symbol: "600519", side: "buy", qty: 150,
  });
  check("整手校验", lot["__status"] === 400
    && lot["error"] === "数量必须是 100 的整数倍", JSON.stringify(lot));

  const tooMuch = await post(base, "/api/hall/stock/order", {
    symbol: "600519", side: "buy", qty: 100000,
  });
  check("现金不足", tooMuch["__status"] === 400
    && String(tooMuch["error"]).startsWith("现金不足"), JSON.stringify(tooMuch));

  const notTradable = await post(base, "/api/hall/stock/order", {
    symbol: "sh000300", side: "buy", qty: 100,
  });
  check("基准不可交易", notTradable["__status"] === 400
    && notTradable["error"] === "这只标的不能交易", JSON.stringify(notTradable));

  // ---- 市价买入 + 永不成交的限价单 ----
  const buy = await post(base, "/api/hall/stock/order", {
    symbol: "600519", side: "buy", qty: 100, reason: "测试买入",
  });
  const buyOrder = (buy["order"] as Dict) ?? {};
  check("市价买入挂单", buy["ok"] === true && buyOrder["status"] === "pending"
    && buyOrder["side"] === "buy" && buyOrder["qty"] === 100
    && buyOrder["name"] === "贵州茅台" && Number(buy["__status"]) === 200,
    JSON.stringify(buy).slice(0, 300));

  const limit = await post(base, "/api/hall/stock/order", {
    symbol: "000001", side: "buy", qty: 100, limit_price: 0.01, delta: 1,
  });
  check("限价买入（delta）", limit["ok"] === true
    && (limit["patch"] as Dict)?.["scope"] === "orders"
    && limit["game"] === undefined, JSON.stringify(limit).slice(0, 300));

  const st1 = await post(base, "/api/hall/stock/state", {});
  check("挂单列表", ((st1["game"] as Dict)?.["pending_orders"] as unknown[]).length === 2,
    JSON.stringify((st1["game"] as Dict)?.["pending_orders"]));

  // ---- 推进一天：市价成交，T+1 不可卖 ----
  const n1 = await post(base, "/api/hall/stock/next", {});
  const g1 = (n1["game"] as Dict) ?? {};
  const you1 = ((g1["players"] as Dict[]) ?? []).find((p) => p["id"] === "you") ?? {};
  const pos1 = (you1["positions"] as Dict[]) ?? [];
  check("推进日成交", n1["ok"] === true && g1["cursor_date"] === DATES[4]
    && pos1.length === 1 && pos1[0]?.["symbol"] === "sh600519"
    && pos1[0]?.["qty"] === 100 && pos1[0]?.["available_qty"] === 0
    && ((g1["trades"] as unknown[]) ?? []).length === 1
    && Number(you1["cash"]) < 1000000 && Number(you1["equity"]) > 800000,
    JSON.stringify({ cursor: g1["cursor_date"], you: you1 }).slice(0, 500));

  const t1Sell = await post(base, "/api/hall/stock/order", {
    symbol: "600519", side: "sell", qty: 100,
  });
  check("T+1 不可卖", t1Sell["__status"] === 400
    && String(t1Sell["error"]).includes("T+1"), JSON.stringify(t1Sell));

  // ---- 第二天：解锁，卖出 ----
  const n2 = await post(base, "/api/hall/stock/next", {});
  check("第二天解锁", n2["ok"] === true
    && (n2["game"] as Dict)?.["cursor_date"] === DATES[5], JSON.stringify(n2).slice(0, 200));
  const sell = await post(base, "/api/hall/stock/order", {
    symbol: "600519", side: "sell", qty: 100,
  });
  check("卖出挂单", sell["ok"] === true
    && (sell["order"] as Dict)?.["side"] === "sell", JSON.stringify(sell).slice(0, 200));

  const n3 = await post(base, "/api/hall/stock/next", {});
  const g3 = (n3["game"] as Dict) ?? {};
  const you3 = ((g3["players"] as Dict[]) ?? []).find((p) => p["id"] === "you") ?? {};
  check("卖出成交", g3["cursor_date"] === DATES[6]
    && ((you3["positions"] as unknown[]) ?? []).length === 0
    && Number(you3["realized_pnl"]) !== 0,
    JSON.stringify(you3));

  // ---- 撤单 ----
  const toCancel = await post(base, "/api/hall/stock/order", {
    symbol: "600000", side: "buy", qty: 100,
  });
  const oid = String((toCancel["order"] as Dict)?.["id"] ?? "");
  const canceled = await post(base, "/api/hall/stock/cancel", { order_id: oid, delta: 1 });
  check("撤单", canceled["ok"] === true
    && (canceled["patch"] as Dict)?.["scope"] === "orders", JSON.stringify(canceled));
  const cancelAgain = await post(base, "/api/hall/stock/cancel", { order_id: oid });
  check("重复撤单", cancelAgain["__status"] === 400
    && cancelAgain["error"] === "找不到这笔委托", JSON.stringify(cancelAgain));

  // ---- AI：未配置密钥 / 非法参与者 ----
  const aiNoKey = await post(base, "/api/hall/stock/ai", { player_id: "ai_value" });
  check("AI 无密钥", aiNoKey["__status"] === 400
    && String(aiNoKey["error"]).includes("聊天 API 密钥"), JSON.stringify(aiNoKey));
  const aiHuman = await post(base, "/api/hall/stock/ai", { player_id: "you" });
  check("AI 只服务 AI", aiHuman["__status"] === 400
    && aiHuman["error"] === "只有 AI 参与者需要自动决策", JSON.stringify(aiHuman));

  // ---- 限价超时自动撤销 ----
  const n4 = await post(base, "/api/hall/stock/next", {});
  const n5 = await post(base, "/api/hall/stock/next", {});
  check("继续推进", n4["ok"] === true && n5["ok"] === true
    && (n5["game"] as Dict)?.["cursor_date"] === DATES[8], JSON.stringify(n5).slice(0, 200));
  const limitOrders = await post(base, "/api/hall/stock/trades", {});
  check("成交台账可读", limitOrders["ok"] === true, JSON.stringify(limitOrders).slice(0, 120));

  const n6 = await post(base, "/api/hall/stock/next", {});
  check("对局结束", n6["ok"] === true
    && (n6["game"] as Dict)?.["status"] === "finished"
    && (n6["game"] as Dict)?.["cursor_date"] === DATES[9],
    JSON.stringify(n6).slice(0, 200));

  const finishedState = await post(base, "/api/hall/stock/state", {});
  const orders = (finishedState["game"] as Dict)?.["pending_orders"] as Dict[];
  check("挂单已清空", (orders ?? []).length === 0, JSON.stringify(orders));

  const afterEnd = await post(base, "/api/hall/stock/next", {});
  check("结束后不能再推进", afterEnd["__status"] === 502
    && afterEnd["error"] === "这一局已经结束了", JSON.stringify(afterEnd));

  if (failures.length) {
    console.log("FAIL hall-stock-trade-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   hall-stock-trade-api");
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

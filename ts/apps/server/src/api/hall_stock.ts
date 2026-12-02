/**
 * 功能大厅：模拟股市只读 API（自注册）。
 * 对齐 app/api/hall_stock.py 的查询侧；下单 / 推进 / AI / 预测 / 报告仍走 Python 回落。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  analysisKinds, barsFor, compareStates, deleteGame, ftsMode, gameState, listGames,
  searchAnalyses, searchSymbols, stateAt, timelineDates, tradesFor,
} from "../domain/stock/index.ts";
import {
  addSymbol, aiDecide, applyCorporateAction, cancelOrder, changePatch, createGame,
  nextDayAsync, placeOrder,
} from "../domain/stock/trade.ts";
import {
  analysisBundle, archiveAnalyses, auditGame, createPrediction, exportReport,
  riskMetrics,
} from "../domain/stock/analysis.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** delta=1 时只回增量 patch；不传或 0 时保持旧结构。 */
function wantDelta(body: Dict): boolean {
  const v = body["delta"];
  if (v == null || v === "" || v === 0 || v === "0" || v === false) return false;
  return !["0", "false", "no"].includes(String(v).toLowerCase());
}

function fail(msg: string, code = 400): Response {
  return jsonResponse({ ok: false, error: msg }, code);
}

function errOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

route("/api/hall/stock/search")(async (h) => {
  const body = await h.body();
  const q = str(body["q"]).trim();
  if (!q) return jsonResponse({ ok: true, items: [] }, 200, h.req);
  try {
    return jsonResponse({ ok: true, items: await searchSymbols(q) }, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 502);
  }
});

route("/api/hall/stock/list")(async (h) => {
  try {
    return jsonResponse({ ok: true, games: listGames() }, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 500);
  }
});

route("/api/hall/stock/state")(async (h) => {
  const body = await h.body();
  try {
    return jsonResponse({ ok: true, game: gameState(str(body["game_id"])) }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/bars")(async (h) => {
  const body = await h.body();
  try {
    const bars = barsFor(
      body["game_id"], body["symbol"], Number(body["limit"]) || 120,
      str(body["date"]), Boolean(body["marks"]),
    );
    if (!Array.isArray(bars)) return jsonResponse({ ok: true, ...bars }, 200, h.req);
    return jsonResponse({ ok: true, bars }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/trades")(async (h) => {
  const body = await h.body();
  try {
    const rows = tradesFor(
      body["game_id"], str(body["player_id"]), str(body["symbol"]),
      str(body["date_from"]), str(body["date_to"]), Number(body["limit"]) || 200,
    );
    return jsonResponse({ ok: true, trades: rows }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/timeline")(async (h) => {
  const body = await h.body();
  try {
    return jsonResponse({ ok: true, dates: timelineDates(body["game_id"]) }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/state_at")(async (h) => {
  const body = await h.body();
  try {
    return jsonResponse({
      ok: true,
      state: stateAt(
        body["game_id"], str(body["date"]), str(body["symbol"]),
        Number(body["limit"]) || 120,
      ),
    }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/compare")(async (h) => {
  const body = await h.body();
  try {
    const dates = Array.isArray(body["dates"]) ? body["dates"] : [];
    const out = compareStates(
      body["game_id"], dates, str(body["symbol"]), Number(body["limit"]) || 120,
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/analyses")(async (h) => {
  const body = await h.body();
  try {
    const out = searchAnalyses({
      gameId: str(body["game_id"]), q: str(body["q"]), kind: str(body["kind"]),
      symbol: str(body["symbol"]), playerId: str(body["player_id"]),
      dateFrom: str(body["date_from"]), dateTo: str(body["date_to"]),
      page: Number(body["page"]) || 1, size: Number(body["size"]) || 20,
    });
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/analysis_kinds")(async (h) => {
  return jsonResponse({ ok: true, kinds: analysisKinds(), engine: ftsMode() || "like" }, 200, h.req);
});

route("/api/hall/stock/delete")(async (h) => {
  const body = await h.body();
  try {
    deleteGame(str(body["game_id"]));
    return jsonResponse({ ok: true }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

// ---------------------------------------------------------------- 写侧

route("/api/hall/stock/create")(async (h) => {
  const body = await h.body();
  try {
    const game = await createGame({
      mode: str(body["mode"]) || "replay",
      market: str(body["market"]) || "stock",
      symbols: body["symbols"] ?? [],
      days: Number(body["days"]) || 20,
      aiCount: body["ai_count"] === undefined ? 3 : Number(body["ai_count"]),
      initialCash: Number(body["initial_cash"]) || 1000000,
      name: str(body["name"]),
      endDate: str(body["end_date"]),
    });
    return jsonResponse({ ok: true, game }, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 502);
  }
});

route("/api/hall/stock/add_symbol")(async (h) => {
  const body = await h.body();
  try {
    const out = await addSymbol(body["game_id"], body["symbol"]);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 502);
  }
});

route("/api/hall/stock/order")(async (h) => {
  const body = await h.body();
  try {
    const order = placeOrder(
      body["game_id"], "you", body["symbol"], str(body["side"]) || "buy",
      body["qty"] ?? 0, str(body["reason"]), body["limit_price"] ?? 0,
    );
    const ret: Dict = { ok: true, order };
    if (wantDelta(body)) ret["patch"] = changePatch(body["game_id"], "orders");
    else ret["game"] = gameState(str(body["game_id"]));
    return jsonResponse(ret, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/cancel")(async (h) => {
  const body = await h.body();
  try {
    cancelOrder(body["game_id"], body["order_id"], "you");
    const ret: Dict = { ok: true };
    if (wantDelta(body)) ret["patch"] = changePatch(body["game_id"], "orders");
    else ret["game"] = gameState(str(body["game_id"]));
    return jsonResponse(ret, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/next")(async (h) => {
  const body = await h.body();
  const gid = str(body["game_id"]);
  try {
    const out = await nextDayAsync(gid);
    const game = out["game"] as Dict | undefined;
    const ret: Dict = { ok: true };
    if (wantDelta(body) && game) {
      ret["patch"] = changePatch(gid, "all");
      ret["game"] = {
        id: gid, cursor_date: game["cursor_date"], status: game["status"],
      };
    } else {
      ret["game"] = game;
    }
    if (out["no_new_day"]) {
      ret["no_new_day"] = true;
      ret["message"] = out["message"] ?? "";
    }
    if (out["finished"]) ret["finished"] = true;
    return jsonResponse(ret, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 502);
  }
});

route("/api/hall/stock/ai")(async (h) => {
  const body = await h.body();
  const gid = str(body["game_id"]);
  const pid = str(body["player_id"]);
  try {
    const out = await aiDecide(gid, pid);
    if (wantDelta(body)) out["patch"] = changePatch(gid, "ai", pid);
    else out["game"] = gameState(gid);
    out["ok"] = true;
    return jsonResponse(out, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

// ---------------------------------------------------------------- 训练 / 报告 / 公司行为

route("/api/hall/stock/analysis")(async (h) => {
  const body = await h.body();
  try {
    const out = analysisBundle(str(body["game_id"]), "you");
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/predict")(async (h) => {
  const body = await h.body();
  const gid = str(body["game_id"]);
  try {
    const prediction = createPrediction(
      gid, "you", body["target"], Number(body["horizon"]) || 3,
      str(body["direction"]) || "up",
    );
    return jsonResponse({
      ok: true, prediction, analysis: analysisBundle(gid, "you"),
    }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/audit")(async (h) => {
  const body = await h.body();
  try {
    return jsonResponse({
      ok: true, problems: auditGame(str(body["game_id"])),
    }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/archive")(async (h) => {
  const body = await h.body();
  try {
    const out = archiveAnalyses(body["game_id"], Number(body["keep_days"]) || 0);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/risk")(async (h) => {
  const body = await h.body();
  try {
    return jsonResponse({
      ok: true,
      risk: riskMetrics(body["game_id"], str(body["player_id"]) || "you"),
    }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/report")(async (h) => {
  const body = await h.body();
  try {
    const out = exportReport(
      body["game_id"], str(body["fmt"]) || "markdown", str(body["player_id"]) || "you",
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

route("/api/hall/stock/corporate")(async (h) => {
  const body = await h.body();
  try {
    const rawAction = body["action"];
    const action: Dict = rawAction && typeof rawAction === "object" && !Array.isArray(rawAction)
      ? rawAction as Dict
      : {
        kind: str(body["kind"]),
        per_10: body["per_10"] ?? 0,
        ratio: body["ratio"] ?? 0,
        per_share: body["per_share"] ?? 0,
      };
    return jsonResponse({
      ok: true,
      result: applyCorporateAction(body["game_id"], body["symbol"], action),
    }, 200, h.req);
  } catch (e) {
    return fail(errOf(e));
  }
});

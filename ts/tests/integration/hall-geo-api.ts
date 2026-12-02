/**
 * 图寻接口验证（TS 单侧）：Panoramax 取题用本地桩，识图用聊天模型桩。
 * 覆盖 new / guess / ai / analyze / reveal 五条路由与盲猜降级、取题失败。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/hall-geo-api.ts
 */
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "geo-token";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const state = { search: "ok", llm: "json" };

const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/search") {
      if (state.search === "empty") return Response.json({ features: [] });
      return Response.json({
        features: [{
          id: "p1",
          geometry: { type: "Point", coordinates: [2.35, 48.85] },
          properties: {
            datetime: "2024-05-01T10:00:00",
            license: "CC-BY-SA",
            "geovisio:producer": "Test",
          },
          assets: {
            sd: { href: `${url.origin}/photo.png` },
            thumb: { href: `${url.origin}/photo.png` },
          },
        }],
      });
    }
    if (url.pathname === "/photo.png") {
      return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    }
    if (url.pathname === "/v1/chat/completions") {
      const body = await req.json() as Dict;
      const messages = Array.isArray(body["messages"]) ? body["messages"] as Dict[] : [];
      const content = messages[0]?.["content"];
      const text = Array.isArray(content)
        ? (content as Dict[]).filter((p) => p["type"] === "text")
          .map((p) => String(p["text"] ?? "")).join("\n")
        : String(content ?? "");
      let out = "我看不出来。";
      if (state.llm === "json") {
        if (text.includes("只描述这张照片")) {
          out = "1. 招牌为法语\n2. 车辆靠右行驶\n3. 建筑为奥斯曼风格\n"
            + "4. 温带落叶植被\n5. 日照偏南\n6. 车牌为欧盟样式";
        } else if (text.includes("拍摄地点")) {
          out = JSON.stringify({
            lat: 48.9, lng: 2.4, confidence: 0.6,
            clue: "法语招牌与奥斯曼建筑",
            reason: ["招牌是法语", "建筑是奥斯曼风格"],
          });
        }
      }
      return Response.json({
        choices: [{ message: { role: "assistant", content: out } }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-geo-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_api_key: "stub-key",
  chat_url: `http://127.0.0.1:${stub.port}/v1`,
  chat_model: "stub-model",
}, null, 2), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env,
    GM_PORT: "0",
    GM_TOKEN: TOKEN,
    GM_DATA_DIR: dataDir,
    GM_GEO_SEARCH_URL: `http://127.0.0.1:${stub.port}/api/search`,
  },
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

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function playerIds(round: Dict): string[] {
  return ((round["players"] as Dict[]) ?? []).map((p) => String(p["id"]));
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---------------------------------------------------------------- 开一局
  const created = await post(base, "/api/hall/geo/new", { ai_count: 2 });
  const round = (created["round"] as Dict) ?? {};
  check("开局", created["ok"] === true && /^[a-f0-9]{12}$/.test(String(round["id"]))
    && playerIds(round).join(",") === "you,ai_scout,ai_arch"
    && String(round["image_url"]).includes("/photo.png")
    && round["ai_vision"] === "chat"
    && (round["ai_roster"] as Dict[]).length === 4,
  JSON.stringify(created).slice(0, 300));
  check("题面不含真值", !("lat" in round) && !("lng" in round), JSON.stringify(round).slice(0, 200));
  const rid = String(round["id"]);

  // ---------------------------------------------------------------- 标注
  const badCoord = await post(base, "/api/hall/geo/guess", {
    round_id: rid, player_id: "you", lat: 100, lng: 0,
  });
  check("坐标非法", badCoord["__status"] === 400
    && badCoord["error"] === "坐标不合法", JSON.stringify(badCoord));

  const badPlayer = await post(base, "/api/hall/geo/guess", {
    round_id: rid, player_id: "nobody", lat: 48.85, lng: 2.35,
  });
  check("参与者不存在", badPlayer["__status"] === 400
    && String(badPlayer["error"]).includes("没有这个参与者"), JSON.stringify(badPlayer));

  const human = await post(base, "/api/hall/geo/guess", {
    round_id: rid, player_id: "you", lat: 48.85, lng: 2.35,
  });
  check("真人标注", human["ok"] === true
    && (human["guess"] as Dict)?.["mode"] === "human", JSON.stringify(human));

  // ---------------------------------------------------------------- AI 定位
  const ai = await post(base, "/api/hall/geo/ai", { round_id: rid, player_id: "ai_scout" });
  const aiGuess = (ai["guess"] as Dict) ?? {};
  check("AI 定位", ai["ok"] === true && ai["reused"] !== true
    && aiGuess["mode"] === "chat" && aiGuess["lat"] === 48.9 && aiGuess["lng"] === 2.4
    && String(aiGuess["note"]).includes("法语")
    && (aiGuess["reason"] as string[]).length === 2, JSON.stringify(ai).slice(0, 300));

  const reused = await post(base, "/api/hall/geo/ai", { round_id: rid, player_id: "ai_scout" });
  check("AI 重复请求复用结果", reused["ok"] === true && reused["reused"] === true
    && (reused["guess"] as Dict)?.["lat"] === 48.9, JSON.stringify(reused));

  const notAi = await post(base, "/api/hall/geo/ai", { round_id: rid, player_id: "you" });
  check("真人不能走 AI 接口", notAi["__status"] === 400
    && String(notAi["error"]).includes("没有这个 AI"), JSON.stringify(notAi));

  // ---------------------------------------------------------------- 识图辅助
  const desc1 = await post(base, "/api/hall/geo/analyze", { round_id: rid });
  check("识图辅助", desc1["ok"] === true && desc1["cached"] === false
    && String(desc1["text"]).includes("招牌为法语")
    && String(desc1["text"]).split("\n").length >= 6, JSON.stringify(desc1).slice(0, 300));
  const desc2 = await post(base, "/api/hall/geo/analyze", { round_id: rid });
  check("识图结果缓存", desc2["cached"] === true && desc2["text"] === desc1["text"],
    JSON.stringify(desc2).slice(0, 200));

  // ---------------------------------------------------------------- 结算
  const revealed = await post(base, "/api/hall/geo/reveal", { round_id: rid });
  const result = (revealed["result"] as Dict) ?? {};
  const results = (result["results"] as Dict[]) ?? [];
  const me = results.find((r) => r["player_id"] === "you") ?? {};
  const arch = results.find((r) => r["player_id"] === "ai_arch") ?? {};
  check("结算真值与排名", revealed["ok"] === true
    && (result["truth"] as Dict)?.["lat"] === 48.85
    && (result["truth"] as Dict)?.["lng"] === 2.35
    && me["rank"] === 1 && me["distance_km"] === 0
    && (result["winner"] as Dict)?.["player_id"] === "you"
    && arch["rank"] === null && arch["distance_km"] === null
    && results.length === 3, JSON.stringify(revealed).slice(0, 400));

  const revealed2 = await post(base, "/api/hall/geo/reveal", { round_id: rid });
  check("结算幂等", JSON.stringify(revealed2["result"]) === JSON.stringify(result));

  const afterReveal = await post(base, "/api/hall/geo/guess", {
    round_id: rid, player_id: "you", lat: 0, lng: 0,
  });
  check("结算后拒绝标注", afterReveal["__status"] === 400
    && afterReveal["error"] === "这一局已经结算了", JSON.stringify(afterReveal));

  // ---------------------------------------------------------------- 名册开关
  const allAi = await post(base, "/api/hall/geo/new", { ai_off: [] });
  check("ai_off 空列表 = 全员上场", playerIds((allAi["round"] as Dict) ?? {}).length === 5,
    JSON.stringify(allAi).slice(0, 200));

  const offTwo = await post(base, "/api/hall/geo/new", { ai_off: ["ai_scout", "ai_arch"] });
  check("按人关闭 AI", playerIds((offTwo["round"] as Dict) ?? {}).join(",")
    === "you,ai_geo,ai_yuke", JSON.stringify(offTwo).slice(0, 200));

  const oneAi = await post(base, "/api/hall/geo/new", { ai_count: 1 });
  check("按人数取前 N 位", playerIds((oneAi["round"] as Dict) ?? {}).join(",")
    === "you,ai_scout", JSON.stringify(oneAi).slice(0, 200));

  // ---------------------------------------------------------------- 降级
  state.llm = "garbage";
  const blindRound = (await post(base, "/api/hall/geo/new", { ai_count: 1 }))["round"] as Dict;
  const blind = await post(base, "/api/hall/geo/ai", {
    round_id: blindRound["id"], player_id: "ai_scout",
  });
  const blindGuess = (blind["guess"] as Dict) ?? {};
  check("模型无坐标时盲猜并标注", blind["ok"] === true && blindGuess["mode"] === "blind"
    && Number(blindGuess["lat"]) >= -90 && Number(blindGuess["lat"]) <= 90
    && Number(blindGuess["lng"]) >= -180 && Number(blindGuess["lng"]) <= 180
    && String(blindGuess["note"]).length > 0
    && (blindGuess["reason"] as string[]).length > 0, JSON.stringify(blind).slice(0, 300));
  state.llm = "json";

  state.search = "empty";
  const empty = await post(base, "/api/hall/geo/new", { ai_count: 1 });
  check("取题失败 502", empty["__status"] === 502
    && String(empty["error"]).includes("取题失败"), JSON.stringify(empty).slice(0, 200));
  state.search = "ok";

  const gone = await post(base, "/api/hall/geo/guess", {
    round_id: "nope", player_id: "you", lat: 0, lng: 0,
  });
  check("对局不存在", gone["__status"] === 400
    && String(gone["error"]).includes("对局已过期"), JSON.stringify(gone));

  if (failures.length) {
    console.log("FAIL hall-geo-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   hall-geo-api");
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

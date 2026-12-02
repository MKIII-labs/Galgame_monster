/**
 * 功能大厅：图寻（对齐 app/hall.py）。
 *
 * 三类设施：
 *   1. 地理计算 haversineKm / clampLatLng —— 纯函数；
 *   2. 题面数据源 fetchPhoto / normalizePhoto —— Panoramax 开放街景；
 *   3. 对局仓库 newRound / putGuess / reveal —— 进程内状态（TTL 6h）。
 * AI 定位优先视觉、解析不出坐标则如实标注为 blind。
 */
import { Buffer } from "node:buffer";
import { getApiConf, useChatForVision } from "./config.ts";
import { recognizeWith } from "./vision.ts";
import type { Dict } from "./mobile/types.ts";

const EARTH_R_KM = 6371.0088; // IUGG 平均地球半径
const PANORAMAX_SEARCH = "https://api.panoramax.xyz/api/search";
const USER_AGENT = "Galgame_monster/1.0 (local geo game)";
const IMAGE_LIMIT = 12 * 1024 * 1024;
const ROUND_TTL_SEC = 6 * 3600;
const HUMAN_ID = "you";

function searchUrl(): string {
  return process.env.GM_GEO_SEARCH_URL || PANORAMAX_SEARCH;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function shuffle<T>(rows: T[]): T[] {
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return rows;
}

// ---------------------------------------------------------------- 1. 地理计算

/** 两点大圆距离（公里）。跨洲标注必须用球面公式，平面近似会严重失真。 */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_R_KM * Math.asin(Math.min(1.0, Math.sqrt(a)));
}

/** 校验并归一化经纬度；任一非法返回 [null, null]。 */
export function clampLatLng(lat: unknown, lng: unknown): [number | null, number | null] {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return [null, null];
  if (!(la >= -90 && la <= 90)) return [null, null];
  let fixed = ln;
  if (fixed < -180 || fixed > 180) fixed = ((fixed + 180) % 360 + 360) % 360 - 180;
  return [la, fixed];
}

// ---------------------------------------------------------------- 2. 题面数据源

interface Region {
  name: string;
  bbox: [number, number, number, number];
  continent: string;
}

/** 题面区域池：城市量级 bbox，已逐个实测有照片。 */
export const GEO_REGIONS: Region[] = [
  { name: "巴黎", bbox: [2.25, 48.80, 2.45, 48.92], continent: "欧洲" },
  { name: "里昂", bbox: [4.78, 45.70, 4.92, 45.80], continent: "欧洲" },
  { name: "马赛", bbox: [5.30, 43.25, 5.42, 43.33], continent: "欧洲" },
  { name: "图卢兹", bbox: [1.40, 43.56, 1.49, 43.64], continent: "欧洲" },
  { name: "波尔多", bbox: [-0.62, 44.80, -0.53, 44.87], continent: "欧洲" },
  { name: "里尔", bbox: [3.02, 50.60, 3.11, 50.66], continent: "欧洲" },
  { name: "斯特拉斯堡", bbox: [7.70, 48.55, 7.79, 48.61], continent: "欧洲" },
  { name: "南特", bbox: [-1.60, 47.19, -1.51, 47.25], continent: "欧洲" },
  { name: "阿尔萨斯", bbox: [7.30, 48.30, 7.60, 48.60], continent: "欧洲" },
  { name: "布鲁塞尔", bbox: [4.32, 50.82, 4.42, 50.88], continent: "欧洲" },
  { name: "阿姆斯特丹", bbox: [4.85, 52.34, 4.95, 52.40], continent: "欧洲" },
  { name: "乌得勒支", bbox: [5.08, 52.07, 5.14, 52.11], continent: "欧洲" },
  { name: "米兰", bbox: [9.14, 45.44, 9.24, 45.50], continent: "欧洲" },
  { name: "都灵", bbox: [7.63, 45.03, 7.72, 45.10], continent: "欧洲" },
  { name: "罗马", bbox: [12.44, 41.86, 12.54, 41.93], continent: "欧洲" },
  { name: "那不勒斯", bbox: [14.24, 40.83, 14.29, 40.87], continent: "欧洲" },
  { name: "巴塞罗那", bbox: [2.12, 41.36, 2.21, 41.43], continent: "欧洲" },
  { name: "马德里", bbox: [-3.74, 40.39, -3.65, 40.45], continent: "欧洲" },
  { name: "里斯本", bbox: [-9.18, 38.70, -9.10, 38.75], continent: "欧洲" },
  { name: "波尔图", bbox: [-8.63, 41.14, -8.58, 41.18], continent: "欧洲" },
  { name: "塞维利亚", bbox: [-6.00, 37.38, -5.95, 37.41], continent: "欧洲" },
  { name: "维也纳", bbox: [16.32, 48.17, 16.42, 48.24], continent: "欧洲" },
  { name: "苏黎世", bbox: [8.50, 47.35, 8.58, 47.40], continent: "欧洲" },
  { name: "柏林", bbox: [13.35, 52.48, 13.48, 52.55], continent: "欧洲" },
  { name: "哥本哈根", bbox: [12.53, 55.65, 12.62, 55.70], continent: "欧洲" },
  { name: "斯德哥尔摩", bbox: [18.02, 59.30, 18.12, 59.35], continent: "欧洲" },
  { name: "奥斯陆", bbox: [10.72, 59.90, 10.78, 59.94], continent: "欧洲" },
  { name: "赫尔辛基", bbox: [24.92, 60.16, 24.98, 60.19], continent: "欧洲" },
  { name: "都柏林", bbox: [-6.30, 53.32, -6.22, 53.36], continent: "欧洲" },
  { name: "爱尔兰西部", bbox: [-9.60, 53.20, -9.00, 53.40], continent: "欧洲" },
  { name: "布拉格", bbox: [14.38, 50.05, 14.48, 50.11], continent: "欧洲" },
  { name: "布达佩斯", bbox: [19.02, 47.47, 19.10, 47.53], continent: "欧洲" },
  { name: "华沙", bbox: [21.00, 52.22, 21.05, 52.26], continent: "欧洲" },
  { name: "卢森堡", bbox: [6.10, 49.59, 6.16, 49.63], continent: "欧洲" },
  { name: "达喀尔", bbox: [-17.48, 14.66, -17.40, 14.74], continent: "非洲" },
  { name: "塔那那利佛", bbox: [47.48, -18.94, 47.56, -18.87], continent: "非洲" },
  { name: "墨西哥城", bbox: [-99.16, 19.40, -99.10, 19.45], continent: "北美洲" },
  { name: "哥斯达黎加", bbox: [-84.10, 9.92, -84.05, 9.96], continent: "北美洲" },
  { name: "布宜诺斯艾利斯", bbox: [-58.45, -34.65, -58.35, -34.55], continent: "南美洲" },
  { name: "圣地亚哥", bbox: [-70.68, -33.47, -70.60, -33.41], continent: "南美洲" },
  { name: "里约热内卢", bbox: [-43.22, -22.93, -43.14, -22.87], continent: "南美洲" },
  { name: "波哥大", bbox: [-74.10, 4.62, -74.03, 4.68], continent: "南美洲" },
  { name: "基多", bbox: [-78.53, -0.23, -78.47, -0.17], continent: "南美洲" },
  { name: "内罗毕", bbox: [36.79, -1.31, 36.85, -1.25], continent: "非洲" },
  { name: "突尼斯", bbox: [10.15, 36.78, 10.22, 36.83], continent: "非洲" },
  { name: "东京", bbox: [139.68, 35.65, 139.78, 35.72], continent: "亚洲" },
  { name: "大阪", bbox: [135.47, 34.65, 135.53, 34.71], continent: "亚洲" },
  { name: "首尔", bbox: [126.95, 37.53, 127.02, 37.58], continent: "亚洲" },
  { name: "曼谷", bbox: [100.47, 13.72, 100.55, 13.77], continent: "亚洲" },
  { name: "马尼拉", bbox: [120.96, 14.57, 121.02, 14.62], continent: "亚洲" },
  { name: "伊斯坦布尔", bbox: [28.94, 41.00, 29.02, 41.06], continent: "亚洲" },
  { name: "悉尼", bbox: [151.18, -33.89, 151.24, -33.84], continent: "大洋洲" },
  { name: "奥克兰", bbox: [174.74, -36.86, 174.80, -36.83], continent: "大洋洲" },
  { name: "纽约", bbox: [-74.02, 40.70, -73.95, 40.76], continent: "北美洲" },
  { name: "旧金山", bbox: [-122.45, 37.76, -122.39, 37.80], continent: "北美洲" },
  { name: "多伦多", bbox: [-79.40, 43.64, -79.34, 43.68], continent: "北美洲" },
  { name: "温哥华", bbox: [-123.14, 49.26, -123.08, 49.30], continent: "北美洲" },
];

/** 默认抽题时约一半探测名额给非欧洲，避免总被法国 / 西欧刷屏。 */
function sampleRegions(tries: number): Region[] {
  const europe = shuffle(GEO_REGIONS.filter((r) => r.continent === "欧洲"));
  const others = shuffle(GEO_REGIONS.filter((r) => r.continent !== "欧洲"));
  const nOther = Math.max(1, Math.floor(tries / 2));
  const picked = [...others.slice(0, nOther), ...europe.slice(0, Math.max(0, tries - nOther))];
  if (picked.length < tries) {
    const rest = shuffle([...europe, ...others].filter((r) => !picked.includes(r)));
    picked.push(...rest.slice(0, tries - picked.length));
  }
  return shuffle(picked);
}

function isEquirectangular(props: Dict): boolean {
  // 360° 全景：传感器阵列宽高比接近 2:1，按平面展示会严重变形
  const ori = isDict(props["pers:interior_orientation"])
    ? props["pers:interior_orientation"] as Dict : {};
  const dim = Array.isArray(ori["sensor_array_dimensions"])
    ? ori["sensor_array_dimensions"] as unknown[] : [];
  const w = Number(dim[0]);
  const h = Number(dim[1]);
  if (!Number.isFinite(w) || !Number.isFinite(h)) return false;
  return h > 0 && w / h > 1.9;
}

export interface Photo {
  photo_id: string;
  image_url: string;
  thumb_url: string;
  lat: number;
  lng: number;
  license: string;
  taken_at: string;
  credit: string;
}

/** 把一条 Panoramax GeoJSON feature 归一化成题面；不合格返回 null。 */
export function normalizePhoto(feat: unknown): Photo | null {
  if (!isDict(feat)) return null;
  const geo = isDict(feat["geometry"]) ? feat["geometry"] : {};
  const coords = Array.isArray(geo["coordinates"]) ? geo["coordinates"] as unknown[] : [];
  if (geo["type"] !== "Point" || coords.length < 2) return null;
  const [lat, lng] = clampLatLng(coords[1], coords[0]);
  if (lat === null || lng === null) return null;
  const props = isDict(feat["properties"]) ? feat["properties"] : {};
  if (isEquirectangular(props)) return null;
  const assets = isDict(feat["assets"]) ? feat["assets"] : {};
  const sd = isDict(assets["sd"]) ? assets["sd"] : {};
  const hd = isDict(assets["hd"]) ? assets["hd"] : {};
  const thumb = isDict(assets["thumb"]) ? assets["thumb"] : {};
  const img = String(sd["href"] ?? "") || String(hd["href"] ?? "");
  const thumbUrl = String(thumb["href"] ?? "") || img;
  if (!img.startsWith("http")) return null;
  const producer = String(props["geovisio:producer"] ?? "开放街景");
  const license = props["license"];
  return {
    photo_id: String(feat["id"] ?? ""),
    image_url: img,
    thumb_url: thumbUrl,
    lat,
    lng,
    license: typeof license === "string" ? license : "",
    taken_at: String(props["datetime"] ?? ""),
    credit: "Panoramax · " + producer,
  };
}

/** 随机取一道合格题面；全部落空才抛错，让上层给明确提示。 */
export async function fetchPhoto(
  timeout = 15, tries = 6, regions?: Region[],
): Promise<Photo> {
  const pool = regions ? shuffle([...regions]) : sampleRegions(tries);
  let lastErr = "";
  for (const region of pool.slice(0, Math.max(1, tries))) {
    try {
      const params = new URLSearchParams({
        bbox: region.bbox.map((v) => String(v)).join(","),
        limit: "60",
      });
      const resp = await fetch(`${searchUrl()}?${params.toString()}`, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(timeout * 1000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json() as Dict;
      const feats = Array.isArray(data["features"]) ? data["features"] as unknown[] : [];
      const cands = feats.map(normalizePhoto).filter((p): p is Photo => !!p);
      if (cands.length) return cands[Math.floor(Math.random() * cands.length)];
    } catch (e) {
      lastErr = `${(e as Error).name}: ${(e as Error).message}`;
    }
  }
  throw new Error("取题失败（" + (lastErr || "所选区域都没有可用照片") + "）");
}

// ---------------------------------------------------------------- 3. 参与者

interface AiPlayer {
  id: string;
  name: string;
  desc: string;
  style: string;
  tag?: string;
  prompt?: string;
}

export const AI_PLAYERS: AiPlayer[] = [
  {
    id: "ai_scout", name: "背包客阿岚",
    desc: "从植被、土壤和地形切入，先判断气候带与纬度，再落到具体国家。",
    style: "先看植被与地貌（植被带、土壤颜色、山形、水体），据此判断气候带与大致纬度",
  },
  {
    id: "ai_arch", name: "建筑迷小柯",
    desc: "盯建筑风格、招牌文字与道路标线，用人文细节锁定国家与城市。",
    style: "先看建筑风格、路牌与招牌上的文字和字体、路面标线与交通设施，据此锁定国家与城市",
  },
  {
    id: "ai_geo", name: "地理老师老周",
    desc: "用太阳方位、影子、左右舵和市政设施做硬性排除，风格最像教科书。",
    style: "先看太阳高度与影子方向、车辆行驶方向（左舵还是右舵）、电线杆与市政设施规格，据此推断地区",
  },
  {
    id: "ai_yuke", name: "宇科君", tag: "B站", prompt: "yuke",
    desc: "按车牌→道路→太阳→植被→建筑→选点的固定顺序，先列候选国再逐个排除。",
    style: "按车牌、道路方向、太阳方位、植被、建筑设施、选点的固定顺序逐步排除",
  },
];

const MAX_AI_PLAYERS = AI_PLAYERS.length;

export function aiRoster(count: unknown): Dict[] {
  const n = Math.trunc(Number(count) || 0);
  const c = Math.max(0, Math.min(n, MAX_AI_PLAYERS));
  return AI_PLAYERS.slice(0, c).map((p) => ({ ...p, kind: "ai" }));
}

/** 按「关闭名单」组建 AI：列表里的选手不参战，其余全部上场。 */
export function aiRosterOff(offIds: unknown): Dict[] {
  const off = new Set((Array.isArray(offIds) ? offIds : []).map((x) => String(x)));
  return AI_PLAYERS.filter((p) => !off.has(p.id)).map((p) => ({ ...p, kind: "ai" }));
}

/** 给前端的完整 AI 名册（含风格介绍），不随本局开关变化。 */
export function aiCatalog(): Dict[] {
  return AI_PLAYERS.map((p) => {
    const item: Dict = { id: p.id, name: p.name, desc: p.desc };
    if (p.tag) item["tag"] = p.tag;
    return item;
  });
}

function locateOrder(): Array<["chat" | "vision", string]> {
  return useChatForVision() ? [["chat", "chat"], ["vision", "vision"]]
    : [["vision", "vision"], ["chat", "chat"]];
}

/** AI 当前能不能看图：vision | chat | none。 */
export function aiCapability(): string {
  for (const [provider, tag] of locateOrder()) {
    if (String(getApiConf(provider)[0] ?? "").trim()) return tag;
  }
  return "none";
}

// ---------------------------------------------------------------- 4. 结算规则

/** 按与真实拍摄点的距离排名；同距离并列同名次（下一名跳号）。 */
export function scoreRound(
  guesses: Dict[], truth: [number, number],
): Array<{ player_id: unknown; distance_km: number; rank: number }> {
  const rows: Array<{ player_id: unknown; distance_km: number; rank: number }> = [];
  for (const g of guesses ?? []) {
    const [la, ln] = clampLatLng(g["lat"], g["lng"]);
    if (la === null || ln === null) continue;
    rows.push({
      player_id: g["player_id"],
      distance_km: round2(haversineKm(la, ln, truth[0], truth[1])),
      rank: 0,
    });
  }
  rows.sort((a, b) => a.distance_km - b.distance_km);
  rows.forEach((row, i) => {
    if (i && row.distance_km === rows[i - 1].distance_km) row.rank = rows[i - 1].rank;
    else row.rank = i + 1;
  });
  return rows;
}

// ---------------------------------------------------------------- 5. AI 定位

const GEO_AI_ASK = "这是一张真实拍摄的户外照片，请你判断它的拍摄地点。\n"
  + "你的分析角度：{style}\n"
  + "请按这个顺序观察：文字与招牌（语言 / 字体）→ 建筑与道路 → 植被与地貌 → "
  + "车辆 / 车牌 → 日照与影子方向。\n"
  + "只输出一个 JSON 对象，不要任何多余文字："
  + '{"lat": 纬度数字, "lng": 经度数字, "confidence": 0.0到1.0的小数, '
  + '"clue": "一句话结论", "reason": ["依据1：画面里看到了什么，说明什么", '
  + '"依据2：……", "依据3：为什么排除其他地区"]}\n'
  + "reason 写 2–4 条，每条一句话，必须具体到画面里真实看到的细节，"
  + "不要写「可能 / 大概」这类空话；看不到图或无法判断时写"
  + "「没有可用的画面线索」。";

const GEO_AI_ASK_YUKE = "这是一张真实拍摄的户外照片，你要像图寻高手一样先缩小国家范围，再给坐标。\n"
  + "固定顺序：车牌（颜色 / 前后）→ 道路（中心线颜色、路标底色、左行 / 右行）→ "
  + "太阳方位 → 植被 → 建筑 / 设施 → 选点。\n"
  + "先列出 2–4 个候选国，再用能排除其他候选的硬特征逐个排除；"
  + "不要把草垛、沙漠化这类软特征当成排他证据。\n"
  + "只输出一个 JSON 对象，不要多余文字："
  + '{"lat": 纬度数字, "lng": 经度数字, "confidence": 0.0到1.0的小数, '
  + '"clue": "一句话结论", "candidates": ["候选国"], '
  + '"decided_by": "起决定作用的硬特征", '
  + '"reason": ["看到什么 → 排除/锁定谁", "……"]}\n'
  + "reason 写 3–4 条，每条一句话，按「观察 → 排除/锁定」的顺序；"
  + "不要复述整段推理，不要写「可能 / 大概」这类空话。\n"
  + "看不到图或无法判断时写「没有可用的画面线索」。";

const NO_KEY_MARKS = ["⚠️", "❌"];
const DIR_AXIS: Record<string, ["lat" | "lng", number]> = {
  N: ["lat", 1], S: ["lat", -1], E: ["lng", 1], W: ["lng", -1],
};

// 后缀方位（数字在前）：48.85N / 48°51'30"N，要求数字与方位字母紧邻
const SUFFIX_RE = /(\d{1,3}(?:\.\d+)?)(?:[°度](?:(\d{1,2}(?:\.\d+)?)['′分])?(?:(\d{1,2}(?:\.\d+)?)["″秒])?)?([NSEWnsew])(?![A-Za-z])/g;
// 前缀方位（字母在前）：N48.85 / 东经 139.76
const PREFIX_RE = /(?<![A-Za-z])([NSEWnsew])\s*(\d{1,3}(?:\.\d+)?)/g;
const LAT_LABEL_RE = /(?:纬度|lat(?:itude)?)\D{0,6}(-?\d{1,3}(?:\.\d+)?)/i;
const LNG_LABEL_RE = /(?:经度|lng|lon(?:gitude)?)\D{0,6}(-?\d{1,3}(?:\.\d+)?)/i;
const PAIR_RE = [
  /(-?\d{1,3}\.\d+)\s*[,，;；/\s]\s*(-?\d{1,3}\.\d+)/,
  /(-?\d{1,3}(?:\.\d+)?)\s*[,，;；/]\s*(-?\d{1,3}(?:\.\d+)?)/,
];

function normDirs(text: string): string {
  let out = text;
  for (const [zh, en] of [["北纬", " N"], ["南纬", " S"], ["东经", " E"], ["西经", " W"]]) {
    out = out.split(zh).join(en);
  }
  return out;
}

function fromJson(text: string): [number, number] | null {
  for (const m of text.matchAll(/\{[^{}]*\}/g)) {
    let obj: unknown;
    try {
      obj = JSON.parse(m[0]);
    } catch {
      continue;
    }
    if (!isDict(obj)) continue;
    const low: Dict = {};
    for (const [k, v] of Object.entries(obj)) low[k.toLowerCase()] = v;
    const la = ["lat", "latitude", "纬度"].map((k) => low[k]).find((v) => v !== undefined);
    const ln = ["lng", "lon", "long", "longitude", "经度"].map((k) => low[k]).find((v) => v !== undefined);
    const [lat, lng] = clampLatLng(la, ln);
    if (lat !== null && lng !== null) return [lat, lng];
  }
  return null;
}

function fromDirection(text: string): [number, number] | null {
  const pre: Record<string, number> = {};
  for (const m of text.matchAll(PREFIX_RE)) {
    const [axis, sign] = DIR_AXIS[m[1].toUpperCase()];
    if (!(axis in pre)) pre[axis] = sign * Number(m[2]);
  }
  let [lat, lng] = clampLatLng(pre["lat"], pre["lng"]);
  if (lat !== null && lng !== null) return [lat, lng];

  const suf: Record<string, number> = {};
  for (const m of text.matchAll(SUFFIX_RE)) {
    const [axis, sign] = DIR_AXIS[m[4].toUpperCase()];
    let val = Number(m[1]);
    if (m[2]) val += Number(m[2]) / 60;
    if (m[3]) val += Number(m[3]) / 3600;
    if (!(axis in suf)) suf[axis] = sign * val;
  }
  [lat, lng] = clampLatLng(suf["lat"], suf["lng"]);
  return lat !== null && lng !== null ? [lat, lng] : null;
}

function fromLabel(text: string): [number, number] | null {
  const a = LAT_LABEL_RE.exec(text);
  const b = LNG_LABEL_RE.exec(text);
  if (!a || !b) return null;
  const [lat, lng] = clampLatLng(a[1], b[1]);
  return lat !== null && lng !== null ? [lat, lng] : null;
}

function fromPair(text: string): [number, number] | null {
  for (const rx of PAIR_RE) {
    const m = rx.exec(text);
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (Math.abs(a) <= 90 && Math.abs(b) <= 180) return [a, b];
    if (Math.abs(b) <= 90 && Math.abs(a) <= 180) return [b, a];
  }
  return null;
}

/** 从模型回复里解析 (lat, lng)：JSON → 方位 → 标签 → 裸数字对。 */
export function parseLatLng(text: unknown): [number, number] | null {
  if (!text) return null;
  const s = normDirs(String(text));
  return fromJson(s) ?? fromDirection(s) ?? fromLabel(s) ?? fromPair(s);
}

function clueOf(text: string): string {
  if (!text) return "";
  const m = /"clue"\s*:\s*"([^"]{0,120})"/.exec(text);
  if (m) return m[1].trim();
  return text.replace(/\s+/g, " ").trim().slice(0, 60);
}

function reasonOf(text: string): string[] {
  if (!text) return [];
  const raw = String(text);
  const whole = /\{.*\}/s.exec(raw);
  if (whole) {
    try {
      const obj = JSON.parse(whole[0]) as Dict;
      let items = obj["reason"] ?? obj["reasons"] ?? [];
      if (typeof items === "string") items = [items];
      if (Array.isArray(items)) {
        const out = items.map((x) => String(x).replace(/\s+/g, " ").trim().slice(0, 180))
          .filter(Boolean);
        if (out.length) return out.slice(0, 4);
      }
    } catch {
      /* 落到数组兜底 */
    }
  }
  const arr = /"reason"\s*:\s*\[(.*?)\]/s.exec(raw);
  if (arr) {
    const items = Array.from(arr[1].matchAll(/"([^"]{2,180})"/g)).map((m) => m[1]);
    if (items.length) return items.map((x) => x.replace(/\s+/g, " ").trim()).slice(0, 4);
  }
  return [];
}

async function readRemoteImage(
  url: string, timeout = 25, limit = IMAGE_LIMIT,
): Promise<{ mime: string; b64: string }> {
  const resp = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(timeout * 1000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const mime = (resp.headers.get("Content-Type") ?? "image/jpeg").split(";")[0].trim();
  if (!resp.body) throw new Error("图片为空");
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    size += value.length;
    if (size > limit) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new Error(`图片超过 ${Math.floor(limit / 1024 / 1024)} MB`);
    }
    chunks.push(Buffer.from(value));
  }
  if (!size) throw new Error("图片为空");
  return { mime, b64: Buffer.concat(chunks).toString("base64") };
}

/** 让一个 AI 参与者给出坐标；任何一步失败都退化成盲猜，不抛异常。 */
export async function aiLocate(imageUrl: string, style = ""): Promise<Dict> {
  let mime = "";
  let b64 = "";
  try {
    const got = await readRemoteImage(imageUrl);
    mime = got.mime;
    b64 = got.b64;
  } catch {
    mime = "";
    b64 = "";
  }
  return aiLocateBytes(mime, b64, style);
}

async function aiLocateBytes(
  mime: string, b64: string, style = "", template = "",
): Promise<Dict> {
  let mode = "blind";
  let text = "";
  if (b64) {
    const ask = (template === "yuke" ? GEO_AI_ASK_YUKE : GEO_AI_ASK)
      .replace("{style}", style || "综合判断");
    for (const [provider, tag] of locateOrder()) {
      if (!String(getApiConf(provider)[0] ?? "").trim()) continue;
      let out = "";
      try {
        out = (await recognizeWith(provider, mime, b64, ask, 600) || "").trim();
      } catch {
        continue;
      }
      if (out && !NO_KEY_MARKS.some((m) => out.startsWith(m))) {
        text = out;
        mode = tag;
        break;
      }
    }
  }
  let got = text ? parseLatLng(text) : null;
  if (!got) {
    // 盲猜也落在题库区域内，至少不会把 AI 扔到南太平洋
    const [w, s, e, n] = GEO_REGIONS[Math.floor(Math.random() * GEO_REGIONS.length)].bbox;
    got = [
      round4(s + Math.random() * (n - s)),
      round4(w + Math.random() * (e - w)),
    ];
    mode = "blind";
  }
  let note = clueOf(text);
  if (!note && mode === "blind") note = "没有可用的图像判断，只能凭运气挑了个地方";
  let reason = reasonOf(text);
  if (!reason.length && note) reason = [note];
  return { lat: got[0], lng: got[1], mode, note, reason };
}

// ---------------------------------------------------------------- 6. 对局仓库

interface Guess {
  lat: number;
  lng: number;
  mode: string;
  note: string;
  reason: string[];
  at?: number;
}

interface Round {
  id: string;
  created: number;
  photo: Photo;
  players: Dict[];
  guesses: Record<string, Guess>;
  revealed: boolean;
  result?: Dict;
  desc?: string;
  img?: { mime: string; b64: string };
  imgPromise?: Promise<[string, string]>;
}

const ROUNDS = new Map<string, Round>();
const AI_BUSY = new Set<string>();

function gc(): void {
  const now = Date.now() / 1000;
  for (const [rid, r] of ROUNDS) {
    if (now - r.created > ROUND_TTL_SEC) ROUNDS.delete(rid);
  }
}

function playerOf(round: Round, pid: unknown): Dict | undefined {
  return round.players.find((p) => p["id"] === pid);
}

/** 下发给前端的题面：不含真实坐标（真值只在 reveal 时给出）。 */
export function publicRound(round: Round): Dict {
  const guesses: Dict = {};
  for (const [pid, g] of Object.entries(round.guesses)) {
    guesses[pid] = {
      lat: g.lat, lng: g.lng, mode: g.mode, note: g.note, reason: g.reason ?? [],
    };
  }
  return {
    id: round.id,
    image_url: round.photo.image_url,
    thumb_url: round.photo.thumb_url,
    credit: round.photo.credit,
    license: round.photo.license,
    taken_at: round.photo.taken_at,
    players: round.players.map((p) => {
      const item: Dict = { id: p["id"], name: p["name"], kind: p["kind"] };
      if (p["tag"]) item["tag"] = p["tag"];
      if (p["desc"]) item["desc"] = p["desc"];
      return item;
    }),
    guesses,
    revealed: round.revealed,
  };
}

/** 开一局：取一道题 + 建参与者名单。photo 可注入（测试用，跳过网络）。 */
export async function newRound(
  aiCount: unknown = 2, photo?: Photo | null, aiOff?: unknown[] | null,
): Promise<Round> {
  const picked = photo ?? await fetchPhoto();
  const players: Dict[] = [{ id: HUMAN_ID, name: "你", kind: "human" }];
  players.push(...(aiOff === undefined || aiOff === null ? aiRoster(aiCount) : aiRosterOff(aiOff)));
  const rid = randomId();
  gc();
  const round: Round = {
    id: rid, created: Date.now() / 1000, photo: picked,
    players, guesses: {}, revealed: false,
  };
  ROUNDS.set(rid, round);
  return round;
}

function randomId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function liveRound(rid: unknown): [Round | null, string] {
  gc();
  const r = ROUNDS.get(String(rid ?? ""));
  if (!r) return [null, "对局已过期，请开新的一局"];
  if (r.revealed) return [null, "这一局已经结算了"];
  return [r, ""];
}

/** 记录一次标注；同一人重复提交按最后一次算。 */
export function putGuess(
  rid: unknown, pid: unknown, lat: unknown, lng: unknown,
  mode = "human", note = "", reason?: unknown[],
): [Dict | null, string] {
  const [la, ln] = clampLatLng(lat, lng);
  if (la === null || ln === null) return [null, "坐标不合法"];
  const [r, err] = liveRound(rid);
  if (err || !r) return [null, err];
  if (!playerOf(r, pid)) return [null, "对局里没有这个参与者"];
  r.guesses[String(pid)] = {
    lat: la, lng: ln, mode, note: note || "",
    reason: (reason ?? []).map((x) => String(x).slice(0, 180)).slice(0, 4),
    at: Date.now() / 1000,
  };
  return [{ ...r.guesses[String(pid)] }, ""];
}

/** 给 AI 用的一次性上下文（模型调用在锁外做）。 */
export function aiContext(rid: unknown, pid: unknown): [Dict | null, string] {
  const [r, err] = liveRound(rid);
  if (err || !r) return [null, err];
  const p = playerOf(r, pid);
  if (!p || p["kind"] !== "ai") return [null, "对局里没有这个 AI 参与者"];
  return [{ image_url: r.photo.image_url, style: p["style"] ?? "" }, ""];
}

/** 校验参与者并占位；已有标注直接返回，避免重复调用模型。 */
export function aiBegin(rid: unknown, pid: unknown): [Dict | null, string] {
  const [r, err] = liveRound(rid);
  if (err || !r) return [null, err];
  const p = playerOf(r, pid);
  if (!p || p["kind"] !== "ai") return [null, "对局里没有这个 AI 参与者"];
  const guess = r.guesses[String(pid)];
  if (guess) {
    return [{ style: p["style"] ?? "", template: p["prompt"] ?? "", guess: { ...guess } }, ""];
  }
  const key = `${String(rid)}:${String(pid)}`;
  if (AI_BUSY.has(key)) return [null, "这个 AI 正在定位，请稍候"];
  AI_BUSY.add(key);
  return [{ style: p["style"] ?? "", template: p["prompt"] ?? "", guess: null }, ""];
}

export function aiEnd(rid: unknown, pid: unknown): void {
  AI_BUSY.delete(`${String(rid)}:${String(pid)}`);
}

/** 每局只下载 / 编码一次图片，供多个 AI 共用；优先缩略图。 */
async function aiImage(rid: unknown): Promise<[string, string]> {
  const r = ROUNDS.get(String(rid ?? ""));
  if (!r) return ["", ""];
  if (r.img) return [r.img.mime, r.img.b64];
  if (r.imgPromise) return r.imgPromise;
  r.imgPromise = (async (): Promise<[string, string]> => {
    const sources: Array<[string, number]> = [];
    const thumb = String(r.photo.thumb_url ?? "");
    const full = String(r.photo.image_url ?? "");
    if (thumb) sources.push([thumb, 3 * 1024 * 1024]);
    if (full && full !== thumb) sources.push([full, IMAGE_LIMIT]);
    for (const [url, limit] of sources) {
      try {
        const got = await readRemoteImage(url, 25, limit);
        if (got.b64) {
          r.img = got;
          return [got.mime, got.b64];
        }
      } catch {
        /* 缩略图失败就试原图 */
      }
    }
    return ["", ""];
  })();
  try {
    return await r.imgPromise;
  } finally {
    if (!r.img) r.imgPromise = undefined;
  }
}

/** 用该局缓存的图片做一次定位（取不到图时自动盲猜）。 */
export async function aiLocateRound(
  rid: unknown, style = "", template = "",
): Promise<Dict> {
  const [mime, b64] = await aiImage(rid);
  return aiLocateBytes(mime, b64, style, template);
}

// ---------------------------------------------------------------- 玩家识图辅助

const GEO_DESCRIBE_ASK = "只描述这张照片里能直接看到的特征，帮助玩家自己判断地点。"
  + "不要推断国家、城市、地区或坐标，不要给结论。\n"
  + "按下面 6 类各写 1 句，没有就写「不明显」：\n"
  + "1. 文字语言：招牌 / 路牌上的文字、字母体系\n"
  + "2. 道路：中心线颜色、路标形状与底色、车辆靠哪一侧行驶\n"
  + "3. 建筑：材质、屋顶、层数、风格\n"
  + "4. 植被地貌：树型、草、土壤、地形\n"
  + "5. 气候光线：干湿、日照方向、影子长短\n"
  + "6. 车辆设施：车牌颜色、电线杆、卫星锅、护栏\n"
  + "每句不超过 30 字，只写观察，不写推理；不要 Markdown。";

const DESC_TTL = 3600;
const DESC_MAX = 64;
const DESC_CACHE = new Map<string, { ts: number; text: string }>();

function descCacheGet(photoId: string): string {
  if (!photoId) return "";
  const item = DESC_CACHE.get(photoId);
  if (!item) return "";
  if (Date.now() / 1000 - item.ts > DESC_TTL) {
    DESC_CACHE.delete(photoId);
    return "";
  }
  return item.text;
}

function descCachePut(photoId: string, text: string): void {
  if (!photoId || !text) return;
  DESC_CACHE.set(photoId, { ts: Date.now() / 1000, text });
  while (DESC_CACHE.size > DESC_MAX) {
    const first = DESC_CACHE.keys().next();
    if (first.done) break;
    DESC_CACHE.delete(first.value);
  }
}

export function descLines(textInput: unknown): string[] {
  const lines: string[] = [];
  for (const raw of String(textInput ?? "").split(/[\r\n]+/)) {
    const s = raw.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, "").trim();
    if (s) lines.push(s.slice(0, 120));
    if (lines.length >= 8) break;
  }
  return lines.length ? lines : [String(textInput ?? "").slice(0, 300)];
}

/** 玩家点「识图辅助」时才调用：只描述画面特征，结果按照片缓存。 */
export async function geoDescribe(rid: unknown): Promise<[Dict | null, string]> {
  const r = ROUNDS.get(String(rid ?? ""));
  if (!r) return [null, "对局已过期，请开新的一局"];
  if (r.desc) return [{ text: r.desc, cached: true }, ""];
  const photoId = String(r.photo.photo_id ?? "");
  const cached = descCacheGet(photoId);
  if (cached) {
    r.desc = cached;
    return [{ text: cached, cached: true }, ""];
  }
  const [mime, b64] = await aiImage(rid);
  if (!b64) return [null, "取不到本局图片，暂时无法识图"];
  let text = "";
  for (const [provider] of locateOrder()) {
    if (!String(getApiConf(provider)[0] ?? "").trim()) continue;
    let out = "";
    try {
      out = (await recognizeWith(provider, mime, b64, GEO_DESCRIBE_ASK, 350) || "").trim();
    } catch {
      continue;
    }
    if (out && !NO_KEY_MARKS.some((m) => out.startsWith(m))) {
      text = out;
      break;
    }
  }
  if (!text) return [null, "当前没有可用的识图模型，或图片识别失败"];
  text = descLines(text).join("\n");
  if (ROUNDS.has(String(rid))) ROUNDS.get(String(rid))!.desc = text;
  descCachePut(photoId, text);
  return [{ text, cached: false }, ""];
}

/** 结算：算距离、排名、找冠军；已结算则幂等返回同一份结果。 */
export function reveal(rid: unknown): [Dict | null, string] {
  gc();
  const r = ROUNDS.get(String(rid ?? ""));
  if (!r) return [null, "对局已过期，请开新的一局"];
  if (!r.revealed) {
    r.revealed = true;
    r.result = settle(r);
  }
  return [r.result ?? null, ""];
}

function settle(r: Round): Dict {
  const truth = { lat: r.photo.lat, lng: r.photo.lng };
  const rows = scoreRound(
    Object.entries(r.guesses).map(([pid, g]) => ({ ...g, player_id: pid })),
    [truth.lat, truth.lng],
  );
  const results: Dict[] = rows.map((row) => {
    const p = playerOf(r, row.player_id as string) ?? {};
    const g = r.guesses[String(row.player_id)];
    return {
      player_id: row.player_id, name: p["name"] ?? "", kind: p["kind"] ?? "",
      lat: g ? g.lat : null, lng: g ? g.lng : null,
      mode: g ? g.mode : "", note: g ? g.note : "",
      reason: g ? g.reason : [], distance_km: row.distance_km, rank: row.rank,
    };
  });
  // 没标注的人单列（无距离、无名次）
  for (const p of r.players) {
    if (String(p["id"]) in r.guesses) continue;
    results.push({
      player_id: p["id"], name: p["name"], kind: p["kind"],
      lat: null, lng: null, mode: "", note: "", reason: [],
      distance_km: null, rank: null,
    });
  }
  return {
    truth,
    results,
    winner: results.find((x) => x["rank"] === 1) ?? null,
    image_url: r.photo.image_url,
    credit: r.photo.credit,
    license: r.photo.license,
    taken_at: r.photo.taken_at,
  };
}

/** 清空所有对局（仅供测试与调试）。 */
export function resetStore(): void {
  ROUNDS.clear();
  AI_BUSY.clear();
  DESC_CACHE.clear();
}

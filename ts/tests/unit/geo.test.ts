/**
 * 图寻纯函数（对齐 app/hall.py 的 haversine / clamp / parse_latlng / score_round / 名册）。
 */
import { expect, test } from "bun:test";
import {
  aiCatalog, aiRoster, aiRosterOff, clampLatLng, descLines, haversineKm, normalizePhoto,
  parseLatLng, scoreRound,
} from "../../apps/server/src/domain/geo.ts";

test("haversine：巴黎到里昂约 392 km", () => {
  const km = haversineKm(48.8566, 2.3522, 45.7640, 4.8357);
  expect(km).toBeGreaterThan(385);
  expect(km).toBeLessThan(400);
  // 对称
  expect(haversineKm(45.7640, 4.8357, 48.8566, 2.3522)).toBeCloseTo(km, 9);
});

test("clamp_latlng：纬度越界拒绝，经度绕圈", () => {
  expect(clampLatLng(48.85, 2.35)).toEqual([48.85, 2.35]);
  expect(clampLatLng("48.85", "2.35")).toEqual([48.85, 2.35]);
  expect(clampLatLng(91, 0)).toEqual([null, null]);
  expect(clampLatLng(0, 190)).toEqual([0, -170]);
  expect(clampLatLng(0, -190)).toEqual([0, 170]);
  expect(clampLatLng("x", 2)).toEqual([null, null]);
});

test("parse_latlng：JSON / 方位 / 标签 / 数字对", () => {
  expect(parseLatLng('{"lat": 48.85, "lng": 2.35}')).toEqual([48.85, 2.35]);
  expect(parseLatLng('结论如下 {"latitude": 48.8, "longitude": 2.3} 完毕')).toEqual([48.8, 2.3]);
  expect(parseLatLng("N48.85 E2.35")).toEqual([48.85, 2.35]);
  expect(parseLatLng("48.85N 2.35E")).toEqual([48.85, 2.35]);
  const dms = parseLatLng('48°51\'30"N 2°21\'00"E');
  expect(dms?.[0]).toBeCloseTo(48.858333, 4);
  expect(dms?.[1]).toBeCloseTo(2.35, 6);
  expect(parseLatLng("纬度 48.85，经度 2.35")).toEqual([48.85, 2.35]);
  expect(parseLatLng("48.85, 2.35")).toEqual([48.85, 2.35]);
  // 纬度越界时按 (经度, 纬度) 反读
  expect(parseLatLng("120.5, 30.2")).toEqual([30.2, 120.5]);
  expect(parseLatLng("看不到图片，没有可用的画面线索")).toBeNull();
  expect(parseLatLng("")).toBeNull();
});

test("score_round：同距离并列且下一名跳号", () => {
  const rows = scoreRound([
    { player_id: "a", lat: 0, lng: 0 },
    { player_id: "b", lat: 0, lng: 0.01 },
    { player_id: "c", lat: 10, lng: 10 },
  ], [0, 0.01]);
  expect(rows.map((r) => r.player_id)).toEqual(["b", "a", "c"]);
  expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
  const tie = scoreRound([
    { player_id: "x", lat: 0, lng: 0 },
    { player_id: "y", lat: 0, lng: 0 },
    { player_id: "z", lat: 10, lng: 0 },
  ], [0, 0]);
  expect(tie.map((r) => r.rank)).toEqual([1, 1, 3]);
});

test("normalize_photo：点几何 / 过滤全景 / 缺图", () => {
  const feature = {
    id: "p1",
    geometry: { type: "Point", coordinates: [2.35, 48.85] },
    properties: { datetime: "2024-01-01", license: "CC-BY", "geovisio:producer": "Panoramax" },
    assets: { sd: { href: "https://example.com/a.jpg" }, thumb: { href: "https://example.com/t.jpg" } },
  };
  const photo = normalizePhoto(feature);
  expect(photo?.lat).toBe(48.85);
  expect(photo?.lng).toBe(2.35);
  expect(photo?.credit).toBe("Panoramax · Panoramax");
  expect(normalizePhoto({ ...feature, geometry: { type: "LineString", coordinates: [] } })).toBeNull();
  expect(normalizePhoto({ ...feature, assets: {} })).toBeNull();
  expect(normalizePhoto({
    ...feature,
    properties: {
      ...feature.properties,
      "pers:interior_orientation": { sensor_array_dimensions: [5760, 2880] },
    },
  })).toBeNull();
});

test("AI 名册：按人数 / 按关闭名单", () => {
  expect(aiRoster(2).map((p) => p["id"])).toEqual(["ai_scout", "ai_arch"]);
  expect(aiRoster(99).length).toBe(4);
  expect(aiRoster(0).length).toBe(0);
  expect(aiRosterOff([]).length).toBe(4);
  expect(aiRosterOff(["ai_scout", "ai_arch"]).map((p) => p["id"]))
    .toEqual(["ai_geo", "ai_yuke"]);
  const catalog = aiCatalog();
  expect(catalog.length).toBe(4);
  expect(catalog.find((x) => x["id"] === "ai_yuke")?.["tag"]).toBe("B站");
});

test("desc_lines：去列表符 / 最多 8 行 / 空文本兜底", () => {
  expect(descLines("1. 法语招牌\n- 靠右行驶\n\n3) 奥斯曼建筑"))
    .toEqual(["法语招牌", "靠右行驶", "奥斯曼建筑"]);
  expect(descLines("a\nb\nc\nd\ne\nf\ng\nh\ni").length).toBe(8);
  expect(descLines("")).toEqual([""]);
});

/**
 * 3D 模型体检（对齐 app/mesh.py）：把「模型说建好了」变成可断言的结构化事实。
 *
 * 只解析文件本身，不做渲染、不做拓扑修复、不做布尔运算：
 *
 * - glTF / GLB：nodes / meshes / primitives / materials / textures / images、
 *   三角面与顶点数、包围盒（应用节点变换）、法线与 UV 缺失、贴图引用缺失；
 * - OBJ：v / vt / vn / f 计数、三角化后的三角面数、包围盒、对象 / 分组、
 *   mtllib 是否存在、非法面与越界索引；
 * - 统一输出 `__MESH_METRICS__` JSON，供 acceptance 直接断言。
 *
 * 限制：只认几何与文件引用，判断不了「好不好看」；非流形 / 自交 / 法线朝外
 * 这类需要解码顶点与拓扑的检查不在本模块范围内（会明确标注「未检查」）。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, normalize } from "node:path";
import { MODEL_EXTS } from "./assets.ts";

export type Dict = Record<string, unknown>;

export const MAX_FILE = 64 * 1024 * 1024; // 单文件上限：再大就别塞进上下文了
export const MAX_LIST = 8; // 明细列表最多列几项

const GLB_MAGIC = "glTF";
const CHUNK_JSON = 0x4e4f534a;

/** 解析类错误：文案与 Python 的 ValueError 分支一致。 */
class ParseError extends Error {}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function num(v: unknown): number {
  const f = Number(v);
  if (!Number.isFinite(f)) return 0;
  if (Math.abs(f - Math.round(f)) < 1e-9) return Math.round(f);
  return Math.round(f * 10000) / 10000;
}

function fmtSize(n: unknown): string {
  let v = Number(n ?? 0);
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (v < 1024 || unit === "GB") {
      return unit === "B" ? `${v.toFixed(0)}${unit}` : `${v.toFixed(1)}${unit}`;
    }
    v /= 1024.0;
  }
  return `${v.toFixed(1)}GB`;
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** 把 glTF / OBJ 里的相对引用拼成绝对路径；data: / http: 不当作本地文件。 */
function joinRef(path: string, uri: unknown): string {
  let u = String(uri ?? "").trim();
  if (!u || u.startsWith("data:") || u.startsWith("http://")
    || u.startsWith("https://") || u.startsWith("blob:")) {
    return "";
  }
  u = u.replace(/\\/g, "/");
  const full = normalize(isAbsolute(u) ? u : join(dirname(path), u));
  return full;
}

function missingRefs(path: string, uris: unknown[]): string[] {
  const out: string[] = [];
  for (const u of uris) {
    const full = joinRef(path, u);
    if (full && !isFile(full)) out.push(String(u));
  }
  return out.slice(0, MAX_LIST);
}

// ---------------------------------------------------------------- glTF / GLB

function readGlb(path: string): Dict {
  const raw = readFileSync(path);
  if (raw.length < 12 || raw.toString("ascii", 0, 4) !== GLB_MAGIC) {
    throw new ParseError("不是合法的 GLB（magic 不匹配）");
  }
  const total = raw.readUInt32LE(8);
  let got = 12;
  while (got < total && got + 8 <= raw.length) {
    const clen = raw.readUInt32LE(got);
    const ctype = raw.readUInt32LE(got + 4);
    const start = got + 8;
    const body = raw.subarray(start, Math.min(start + clen, raw.length));
    got += 8 + clen;
    if (ctype === CHUNK_JSON) {
      const parsed: unknown = JSON.parse(body.toString("utf8"));
      return isDict(parsed) ? parsed : {};
    }
  }
  throw new ParseError("GLB 里没有 JSON chunk");
}

function readJson(path: string): Dict {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isDict(parsed)) throw new ParseError("glTF 根节点不是对象");
  return parsed;
}

/** 4×4 矩阵乘法（列主序，与 glTF 一致）。 */
function matMul(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += (a[k * 4 + r] ?? 0) * (b[c * 4 + k] ?? 0);
      }
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

function matApply(m: number[], p: [number, number, number]): [number, number, number] {
  const [x, y, z] = p;
  return [
    (m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[8] ?? 0) * z + (m[12] ?? 0),
    (m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[9] ?? 0) * z + (m[13] ?? 0),
    (m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 0) * z + (m[14] ?? 0),
  ];
}

function padNums(v: unknown, defaults: number[]): number[] {
  const list = asList(v).map((x) => Number(x) || 0);
  const out = defaults.slice();
  for (let i = 0; i < defaults.length && i < list.length; i += 1) out[i] = list[i]!;
  return out;
}

function trsMatrix(node: Dict): number[] {
  const m = node["matrix"];
  if (Array.isArray(m) && m.length === 16) {
    const vals = m.map((x) => Number(x));
    if (vals.every((x) => Number.isFinite(x))) return vals;
  }
  const [tx, ty, tz] = padNums(node["translation"], [0, 0, 0]);
  const [qx, qy, qz, qw] = padNums(node["rotation"], [0, 0, 0, 1]);
  const [sx, sy, sz] = padNums(node["scale"], [1, 1, 1]);
  // 四元数 → 旋转矩阵（列主序）
  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;
  const r = [
    1 - 2 * (yy + zz), 2 * (xy + wz), 2 * (xz - wy), 0,
    2 * (xy - wz), 1 - 2 * (xx + zz), 2 * (yz + wx), 0,
    2 * (xz + wy), 2 * (yz - wx), 1 - 2 * (xx + yy), 0,
    0, 0, 0, 1,
  ];
  const s = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
  const t = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1];
  return matMul(t, matMul(r, s));
}

/** 一个 primitive 的三角面数：优先用 indices，其次用 POSITION 数量。 */
function primTriangles(prim: Dict, acc: unknown[]): number {
  const mode = prim["mode"] === null || prim["mode"] === undefined ? 4 : Number(prim["mode"]);
  const idx = prim["indices"];
  let n = 0;
  if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0 && idx < acc.length) {
    const a = acc[idx];
    n = isDict(a) ? Number(a["count"] ?? 0) || 0 : 0;
  }
  if (!n) {
    const attrs = isDict(prim["attributes"]) ? prim["attributes"] : {};
    const pos = attrs["POSITION"];
    if (typeof pos === "number" && Number.isInteger(pos) && pos >= 0 && pos < acc.length) {
      const a = acc[pos];
      n = isDict(a) ? Number(a["count"] ?? 0) || 0 : 0;
    }
  }
  n = Math.trunc(n);
  if (mode === 4) return Math.trunc(n / 3);
  if (mode === 5 || mode === 6) return Math.max(0, n - 2);
  return 0;
}

function inspectGltf(path: string, data: Dict, units = ""): [string, Dict] {
  const nodes = asList(data["nodes"]);
  const meshes = asList(data["meshes"]);
  const acc = asList(data["accessors"]);
  const mats = asList(data["materials"]);
  const textures = asList(data["textures"]);
  const images = asList(data["images"]);
  const warnings: string[] = [];
  let vertices = 0;
  let triangles = 0;
  let primitives = 0;
  let normalsMissing = 0;
  let uvMissing = 0;
  let degenerate = 0;
  const bboxMin = [Infinity, Infinity, Infinity];
  const bboxMax = [-Infinity, -Infinity, -Infinity];
  let hasBox = false;

  // 每个 mesh 的局部包围盒（POSITION accessor 的 min/max）
  const localBox = new Map<number, [number[], number[]]>();
  meshes.forEach((mesh, mi) => {
    const mn = [Infinity, Infinity, Infinity];
    const mx = [-Infinity, -Infinity, -Infinity];
    let ok = false;
    for (const primRaw of asList(isDict(mesh) ? mesh["primitives"] : [])) {
      primitives += 1;
      if (!isDict(primRaw)) continue;
      const prim = primRaw;
      const attr = isDict(prim["attributes"]) ? prim["attributes"] : {};
      const pos = attr["POSITION"];
      if (typeof pos !== "number" || !Number.isInteger(pos) || pos < 0 || pos >= acc.length) {
        degenerate += 1;
        continue;
      }
      const a = isDict(acc[pos]) ? acc[pos] as Dict : {};
      vertices += Math.trunc(Number(a["count"] ?? 0) || 0);
      const tri = primTriangles(prim, acc);
      triangles += tri;
      if (tri <= 0) degenerate += 1;
      if (!("NORMAL" in attr)) normalsMissing += 1;
      if (!("TEXCOORD_0" in attr)) uvMissing += 1;
      const amin = a["min"];
      const amax = a["max"];
      if (Array.isArray(amin) && amin.length >= 3
        && Array.isArray(amax) && amax.length >= 3) {
        for (let k = 0; k < 3; k += 1) {
          mn[k] = Math.min(mn[k]!, Number(amin[k]));
          mx[k] = Math.max(mx[k]!, Number(amax[k]));
        }
        ok = true;
      }
    }
    if (ok) localBox.set(mi, [mn, mx]);
  });

  // 节点变换：把每个 mesh 的局部包围盒变换到世界空间
  const visited = new Set<number>();
  const walk = (ni: unknown, parent: number[]): void => {
    if (typeof ni !== "number" || !Number.isInteger(ni) || ni < 0 || ni >= nodes.length) return;
    if (visited.has(ni)) return;
    visited.add(ni);
    const node = isDict(nodes[ni]) ? nodes[ni] as Dict : {};
    const world = matMul(parent, trsMatrix(node));
    const mi = node["mesh"];
    if (typeof mi === "number" && Number.isInteger(mi) && localBox.has(mi)) {
      const [mn, mx] = localBox.get(mi)!;
      for (const x of [mn[0]!, mx[0]!]) {
        for (const y of [mn[1]!, mx[1]!]) {
          for (const z of [mn[2]!, mx[2]!]) {
            const p = matApply(world, [x, y, z]);
            for (let k = 0; k < 3; k += 1) {
              bboxMin[k] = Math.min(bboxMin[k]!, p[k]!);
              bboxMax[k] = Math.max(bboxMax[k]!, p[k]!);
            }
            hasBox = true;
          }
        }
      }
    }
    for (const child of asList(node["children"])) walk(child, world);
  };

  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let roots: unknown[] = [];
  for (const sc of asList(data["scenes"])) {
    if (isDict(sc)) roots = roots.concat(asList(sc["nodes"]));
  }
  if (!roots.length) {
    const referenced = new Set<unknown>();
    for (const n of nodes) {
      if (!isDict(n)) continue;
      if ("mesh" in n) referenced.add(n["mesh"]);
    }
    roots = nodes
      .map((n, i) => (isDict(n) && "mesh" in n && referenced.has(n["mesh"]) ? i : -1))
      .filter((i) => i >= 0);
    if (!roots.length) roots = Array.from({ length: Math.min(nodes.length, 64) }, (_, i) => i);
  }
  for (const r of roots) walk(r, identity);
  if (!hasBox) {
    // 没有节点 / 没有 min-max：退回局部包围盒
    for (const [mn, mx] of localBox.values()) {
      for (let k = 0; k < 3; k += 1) {
        bboxMin[k] = Math.min(bboxMin[k]!, mn[k]!);
        bboxMax[k] = Math.max(bboxMax[k]!, mx[k]!);
      }
      hasBox = true;
    }
  }

  const uris: unknown[] = [];
  for (const img of images) if (isDict(img)) uris.push(img["uri"]);
  for (const b of asList(data["buffers"])) if (isDict(b)) uris.push(b["uri"]);
  const missing = missingRefs(path, uris);
  const missingTex = missing;
  if (missingTex.length) warnings.push(`有 ${missingTex.length} 个外部引用找不到`);
  if (normalsMissing) warnings.push(`${normalsMissing} 个 primitive 没有 NORMAL（光照可能发黑/错误）`);
  if (uvMissing) warnings.push(`${uvMissing} 个 primitive 没有 TEXCOORD_0（贴图无法定位）`);
  if (degenerate) warnings.push(`${degenerate} 个 primitive 没有可用的三角面`);
  const required = asList(data["extensionsRequired"]);
  if (required.length) {
    warnings.push("依赖扩展：" + required.slice(0, MAX_LIST).map(String).join("、"));
  }

  let size: Dict = {};
  if (hasBox) {
    size = {
      x: num(bboxMax[0]! - bboxMin[0]!),
      y: num(bboxMax[1]! - bboxMin[1]!),
      z: num(bboxMax[2]! - bboxMin[2]!),
    };
  }

  const isGlb = path.toLowerCase().endsWith(".glb");
  const metrics: Dict = {
    format: isGlb ? "glb" : "gltf",
    bytes: statSync(path).size,
    nodes: nodes.length, meshes: meshes.length, primitives,
    vertices, triangles,
    materials: mats.length, textures: textures.length, images: images.length,
    animations: asList(data["animations"]).length,
    skins: asList(data["skins"]).length,
    degenerate,
    missing_textures: missingTex.length,
    missing_files: missing.length,
    normals_missing: normalsMissing,
    uv_missing: uvMissing,
  };
  if (hasBox) {
    metrics["bbox_x"] = size["x"];
    metrics["bbox_y"] = size["y"];
    metrics["bbox_z"] = size["z"];
  }
  const lines = [
    `【模型体检】${basename(path)} · ${metrics["format"] === "glb" ? "GLB" : "glTF"} · ${fmtSize(metrics["bytes"])}`,
    `结构：${nodes.length} 个节点 · ${meshes.length} 个 mesh · ${primitives} 个 primitive · ${mats.length} 个材质 · ${textures.length} 张纹理`,
    `几何：${num(triangles)} 个三角面 · ${num(vertices)} 个顶点`
      + (hasBox ? ` · bbox ${size["x"]}×${size["y"]}×${size["z"]}` : ""),
  ];
  if (asList(data["animations"]).length) {
    lines.push(`动画：${asList(data["animations"]).length} 段 · 蒙皮 ${asList(data["skins"]).length} 个`);
  }
  if (warnings.length) lines.push("注意：" + warnings.slice(0, MAX_LIST).join("；"));
  else lines.push("注意：没有发现结构性问题（未检查法线朝向 / 自交 / 非流形）");
  lines.push("单位：" + (units || (metrics["format"] === "gltf" ? "米（glTF 约定）" : "米（GLB 约定）")));
  lines.push("__MESH_METRICS__ " + JSON.stringify(metrics));
  return [lines.join("\n"), metrics];
}

// ---------------------------------------------------------------- OBJ

/** OBJ 的面索引：正数从 1 开始，负数相对末尾；0 / 越界视为非法。 */
function parseIndex(tok: string, total: number, kind: string): [number, string] {
  const i0 = Number.parseInt(tok, 10);
  if (!Number.isFinite(i0) || !/^[+-]?\d+$/.test(tok)) return [0, kind + "索引不是整数"];
  let i = i0;
  if (i < 0) i = total + i + 1;
  if (i <= 0 || i > total) return [0, kind + "索引越界"];
  return [i, ""];
}

function inspectObj(path: string, units = ""): [string, Dict] {
  let vertices = 0;
  let texcoords = 0;
  let normals = 0;
  let faces = 0;
  let triangles = 0;
  let badFaces = 0;
  let badRefs = 0;
  let degenerate = 0;
  const objects: string[] = [];
  const groups: string[] = [];
  const materials: string[] = [];
  const mtllibs: string[] = [];
  const mn = [Infinity, Infinity, Infinity];
  const mx = [-Infinity, -Infinity, -Infinity];

  const text = readFileSync(path, "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const tag = parts[0]!;
    if (tag === "v" && parts.length >= 4) {
      const p = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
      if (p.some((x) => !Number.isFinite(x))) {
        badFaces += 1;
        continue;
      }
      vertices += 1;
      for (let k = 0; k < 3; k += 1) {
        mn[k] = Math.min(mn[k]!, p[k]!);
        mx[k] = Math.max(mx[k]!, p[k]!);
      }
    } else if (tag === "vt") {
      texcoords += 1;
    } else if (tag === "vn") {
      normals += 1;
    } else if (tag === "f") {
      faces += 1;
      const toks = parts.slice(1);
      if (toks.length < 3) {
        badFaces += 1;
        continue;
      }
      const idxs: number[] = [];
      let bad = false;
      for (const t of toks) {
        const head = t.split("/")[0] ?? "";
        if (!head) {
          bad = true;
          break;
        }
        const [i, err] = parseIndex(head, vertices, "顶点");
        if (err) {
          badRefs += 1;
          bad = true;
          break;
        }
        idxs.push(i);
      }
      if (bad) continue;
      if (new Set(idxs).size < 3) {
        degenerate += 1;
        continue;
      }
      triangles += idxs.length - 2;
    } else if (tag === "o" && parts.length > 1) {
      objects.push(parts.slice(1).join(" ").slice(0, 60));
    } else if (tag === "g" && parts.length > 1) {
      groups.push(parts.slice(1).join(" ").slice(0, 60));
    } else if (tag === "usemtl" && parts.length > 1) {
      materials.push(parts.slice(1).join(" ").slice(0, 60));
    } else if (tag === "mtllib" && parts.length > 1) {
      mtllibs.push(parts.slice(1).join(" "));
    }
  }

  const missing = missingRefs(path, mtllibs);
  const warnings: string[] = [];
  if (badFaces) warnings.push(`${badFaces} 行面数据格式错误`);
  if (badRefs) warnings.push(`${badRefs} 个面引用了不存在的顶点`);
  if (degenerate) warnings.push(`${degenerate} 个面退化成一条线 / 一个点`);
  if (missing.length) warnings.push("mtllib 找不到：" + missing.slice(0, 3).join("、"));
  if (!texcoords) warnings.push("没有 UV（vt）");

  let size: Dict = {};
  if (vertices) {
    size = {
      x: num(mx[0]! - mn[0]!),
      y: num(mx[1]! - mn[1]!),
      z: num(mx[2]! - mn[2]!),
    };
  }
  const metrics: Dict = {
    format: "obj", bytes: statSync(path).size,
    vertices, triangles,
    faces, objects: objects.length, groups: groups.length,
    materials: new Set(materials).size, textures: 0, images: 0,
    normals, uvs: texcoords,
    degenerate: degenerate + badFaces + badRefs,
    missing_textures: 0, missing_files: missing.length,
    normals_missing: normals ? 0 : 1,
    uv_missing: texcoords ? 0 : 1,
  };
  if (vertices) {
    metrics["bbox_x"] = size["x"];
    metrics["bbox_y"] = size["y"];
    metrics["bbox_z"] = size["z"];
  }
  const lines = [
    `【模型体检】${basename(path)} · OBJ · ${fmtSize(metrics["bytes"])}`,
    `几何：${num(triangles)} 个三角面 · ${num(vertices)} 个顶点 · ${num(faces)} 个面（原始）`
      + (vertices ? ` · bbox ${size["x"]}×${size["y"]}×${size["z"]}` : ""),
    `属性：UV ${texcoords} · 法线 ${normals} · 材质 ${metrics["materials"]} · 对象 ${objects.length} · 分组 ${groups.length}`,
  ];
  if (warnings.length) lines.push("注意：" + warnings.slice(0, MAX_LIST).join("；"));
  else lines.push("注意：没有发现结构性问题（未检查非流形 / 自交 / 法线朝向）");
  lines.push("单位：" + (units || "未指定（OBJ 本身没有单位）"));
  lines.push("__MESH_METRICS__ " + JSON.stringify(metrics));
  return [lines.join("\n"), metrics];
}

// ---------------------------------------------------------------- 入口

/** 体检一个 3D 模型文件；返回 (给模型看的文本, 指标 dict)。 */
export function inspect(path: unknown, units = ""): [string, Dict] {
  const rel = String(path ?? "");
  if (!rel) return ["❌ mesh_inspect 需要 path。", {}];
  if (!isFile(rel)) return [`❌ 文件不存在：${rel}`, {}];
  const ext = extname(rel).toLowerCase();
  if (!MODEL_EXTS.has(ext)) {
    return [`❌ mesh_inspect 只支持 ${[...MODEL_EXTS].sort().join(" / ")}（当前：${ext || "无扩展名"}）`, {}];
  }
  if (ext === ".mtl") {
    return ["❌ .mtl 是材质文件，不是模型；请传 .obj / .gltf / .glb。", {}];
  }
  let size = 0;
  try {
    size = statSync(rel).size;
  } catch (e) {
    return [`❌ 读取模型失败：${(e as Error).message}`, {}];
  }
  if (size > MAX_FILE) {
    return [`❌ 文件太大（${fmtSize(size)}），超过体检上限 ${fmtSize(MAX_FILE)}。`, {}];
  }
  try {
    if (ext === ".glb") return inspectGltf(rel, readGlb(rel), units);
    if (ext === ".gltf") return inspectGltf(rel, readJson(rel), units);
    return inspectObj(rel, units);
  } catch (e) {
    if (e instanceof ParseError) return [`❌ 模型文件解析失败：${e.message}`, {}];
    const code = (e as NodeJS.ErrnoException).code;
    if (code && code.startsWith("E") && code !== "EJSONPARSE") {
      return [`❌ 读取模型失败：${(e as Error).message}`, {}];
    }
    if (e instanceof SyntaxError) return [`❌ 模型文件解析失败：${e.message}`, {}];
    return [`❌ 模型体检失败：${(e as Error).message}`, {}];
  }
}

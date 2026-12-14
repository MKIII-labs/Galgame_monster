/**
 * 工具参数校验：在执行前按 schema 检查 required / type / enum。
 *
 * 目的不是替代各工具自身的业务校验，而是把「缺 path」「limit 传了文本」
 * 这类调用错误尽早变成结构化反馈，避免模型只看到一段含糊的异常。
 * 未知工具或没有 parameters 的 schema 直接放行（MCP / 动态插件可能不在表里）。
 */
type Dict = Record<string, unknown>;

export interface ArgCheckOk {
  ok: true;
  args: Dict;
}

export interface ArgCheckFail {
  ok: false;
  message: string;
  errors: string[];
}

export type ArgCheck = ArgCheckOk | ArgCheckFail;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function fnName(schema: unknown): string {
  if (!isDict(schema)) return "";
  const fn = schema["function"];
  return isDict(fn) ? String(fn["name"] ?? "") : "";
}

function fnParams(schema: unknown): Dict | null {
  if (!isDict(schema)) return null;
  const fn = schema["function"];
  if (!isDict(fn)) return null;
  const params = fn["parameters"];
  return isDict(params) ? params : null;
}

/** 从下发的 schema 列表构建 name → parameters。 */
export function buildToolSchemaMap(schemas: unknown[]): Map<string, Dict> {
  const out = new Map<string, Dict>();
  for (const schema of schemas) {
    const name = fnName(schema);
    const params = fnParams(schema);
    if (name && params) out.set(name, params);
  }
  return out;
}

function typeOfSchema(prop: Dict): string {
  const t = prop["type"];
  if (Array.isArray(t)) return String(t.find((x) => x !== "null") ?? "");
  return String(t ?? "");
}

function expectedText(prop: Dict): string {
  const t = typeOfSchema(prop);
  const en = Array.isArray(prop["enum"]) ? (prop["enum"] as unknown[]) : [];
  if (en.length) return `${t || "value"}（可选：${en.map((x) => String(x)).join(" / ")}）`;
  return t || "value";
}

function coerce(value: unknown, prop: Dict): { ok: boolean; value: unknown } {
  const t = typeOfSchema(prop);
  if (!t) return { ok: true, value };
  if (t === "string") return { ok: typeof value === "string", value };
  if (t === "integer") {
    if (typeof value === "number" && Number.isFinite(value)) {
      return { ok: true, value: Math.trunc(value) };
    }
    if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
      return { ok: true, value: Number.parseInt(value, 10) };
    }
    return { ok: false, value };
  }
  if (t === "number") {
    if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value };
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return { ok: true, value: Number(value) };
    }
    return { ok: false, value };
  }
  if (t === "boolean") {
    if (typeof value === "boolean") return { ok: true, value };
    if (typeof value === "number" && (value === 0 || value === 1)) return { ok: true, value: value === 1 };
    const s = String(value).trim().toLowerCase();
    if (s === "true" || s === "1") return { ok: true, value: true };
    if (s === "false" || s === "0") return { ok: true, value: false };
    return { ok: false, value };
  }
  if (t === "array") return { ok: Array.isArray(value), value };
  if (t === "object") return { ok: isDict(value), value };
  return { ok: true, value };
}

function looksMissing(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** 工具自身带默认值的必填项（schema 写 required，但 handler 允许省略）。 */
const DEFAULTED_REQUIRED: Record<string, Set<string>> = {
  shell: new Set(["action"]),
  archify: new Set(["action"]),
  research_note: new Set(["action"]),
  sleep: new Set(["seconds"]),
};

/** 工具自身接受的等价参数名：有别名就不算缺参。 */
const REQUIRED_ALIASES: Record<string, Record<string, string[]>> = {
  run_command: { argv: ["cmd", "command"] },
};

/** 允许把单个字符串当数组用的字段（handler 已做同样兼容）。 */
const SCALAR_AS_ARRAY: Record<string, Set<string>> = {
  read_files: new Set(["paths"]),
  geometry_compare: new Set(["reference", "candidate", "names"]),
  asset_atlas: new Set(["images"]),
  asset_inline: new Set(["images"]),
};

/**
 * 校验一次调用；通过时返回可能做过温和类型收敛的参数副本。
 * 失败消息直接回灌给模型，包含缺什么、期望什么。
 */
export function validateToolArgs(
  name: string,
  args: Dict,
  schemas: Map<string, Dict>,
): ArgCheck {
  // 能力工具的 schema 名把点号换成了下划线（memory.search → memory_search）
  const params = schemas.get(name) ?? schemas.get(name.replace(/\./g, "_"));
  if (!params) return { ok: true, args };
  const props = isDict(params["properties"]) ? (params["properties"] as Dict) : {};
  const required = Array.isArray(params["required"])
    ? (params["required"] as unknown[]).map((x) => String(x)) : [];
  const out: Dict = { ...args };
  const errors: string[] = [];

  for (const key of required) {
    const prop = isDict(props[key]) ? (props[key] as Dict) : {};
    const en = Array.isArray(prop["enum"]) ? (prop["enum"] as unknown[]) : [];
    // 普通字符串参数允许空字符串（edit_file new="" 表示删掉片段，write_file 写空文件）
    if (out[key] === "" && typeOfSchema(prop) === "string" && !en.length) continue;
    if (!looksMissing(out[key])) continue;
    if (DEFAULTED_REQUIRED[name]?.has(key)) continue;
    const alias = REQUIRED_ALIASES[name]?.[key] ?? [];
    if (alias.some((k) => !looksMissing(out[k]))) continue;
    errors.push(`缺少必填参数：${key}（${expectedText(prop)}）`);
  }

  for (const [key, raw] of Object.entries(args)) {
    const prop = isDict(props[key]) ? (props[key] as Dict) : null;
    if (!prop || looksMissing(raw)) continue;
    const scalarArray = SCALAR_AS_ARRAY[name]?.has(key) && typeof raw === "string";
    const got = scalarArray
      ? { ok: true, value: [raw] }
      : coerce(raw, prop);
    if (!got.ok) {
      errors.push(`参数类型错误：${key} 需要 ${expectedText(prop)}`);
      continue;
    }
    out[key] = got.value;
    const en = Array.isArray(prop["enum"]) ? (prop["enum"] as unknown[]) : [];
    if (en.length && !en.some((x) => x === got.value || String(x) === String(got.value))) {
      errors.push(`参数取值不支持：${key} = ${String(got.value)}（${expectedText(prop)}）`);
    }
    if (errors.length >= 4) break;
  }

  if (!errors.length) return { ok: true, args: out };
  const message = [
    "❌ 【工具参数错误】INVALID_ARGS",
    `工具：${name}`,
    ...errors.map((e) => `- ${e}`),
    "请按工具 schema 重新调用；不要省略必填参数，也不要把数字/布尔写成无法识别的文本。",
  ].join("\n");
  return { ok: false, message, errors };
}

/**
 * 能力契约：让「对话 Agent」与「任务引擎」共用同一套工具（对齐 app/capabilities.py）。
 *
 * 一个能力由四部分组成：
 * - id          模型看到的工具名，如 calendar.create
 * - description 给模型看的一句话说明
 * - schema      参数说明（用于拼提示词，不做严格校验）
 * - permission  read | write；write 在任务自动执行时必须人工确认
 *
 * 插件（data/plugins 下的 Python 文件）在 TS 版不加载：那是 Python 进程的扩展点。
 */
type Dict = Record<string, unknown>;

export type CapHandler = (args: Dict, ctx: Dict) => string | Promise<string>;

export interface Capability {
  id: string;
  description: string;
  schema: Dict;
  permission: "read" | "write";
  handler: CapHandler;
  /** 是否允许在主对话里直接调用 */
  chat: boolean;
  /** 必填参数（schema 里是完整 JSON Schema 时用） */
  required: string[];
}

export interface CapabilityOptions {
  permission?: "read" | "write";
  chat?: boolean;
  required?: string[];
}

const CAPS = new Map<string, Capability>();

/** 注册一个能力。重复注册直接报错，和 Python 版一致。 */
export function capability(
  cid: string,
  description: string,
  schema: Dict = {},
  opts: CapabilityOptions = {},
): (fn: CapHandler) => CapHandler {
  const permission = opts.permission ?? "read";
  if (permission !== "read" && permission !== "write") {
    throw new Error(`permission 只能是 read / write：${permission}`);
  }
  return (fn: CapHandler): CapHandler => {
    if (CAPS.has(cid)) throw new Error(`能力重复注册：${cid}`);
    CAPS.set(cid, {
      id: cid,
      description,
      schema: { ...schema },
      permission,
      handler: fn,
      chat: opts.chat !== false,
      required: [...(opts.required ?? [])],
    });
    return fn;
  };
}

export function getCapability(cid: unknown): Capability | null {
  return CAPS.get(String(cid ?? "").trim()) ?? null;
}

/**
 * 执行能力。返回 [结果文本, 是否写操作]。
 *
 * 失败不抛异常：统一返回以「❌」开头的文本，调用方据此判断成败。
 */
export async function invokeCapability(
  cid: unknown,
  args: unknown,
  ctx: Dict = {},
): Promise<[string, boolean]> {
  const cap = getCapability(cid);
  if (!cap) return [`❌ 未知能力：${String(cid ?? "")}`, false];
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Dict) : {};
  try {
    const text = await cap.handler(a, ctx ?? {});
    return [String(text ?? ""), cap.permission === "write"];
  } catch (e) {
    return [`❌ ${cap.id} 执行失败：${(e as Error).message ?? e}`,
      cap.permission === "write"];
  }
}

/** 给系统提示词用的能力清单。 */
export function describeLines(chatOnly = true): string[] {
  let caps = [...CAPS.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (chatOnly) caps = caps.filter((c) => c.chat);
  return caps.map((c) => {
    const args = Object.keys(c.schema).join(", ");
    return `- ${c.id.padEnd(16)} {${args}}  ${c.description}`;
  });
}

export function capIds(): string[] {
  return [...CAPS.keys()].sort();
}

/** 主对话可见的能力对象（供原生 function calling 生成 schema）。 */
export function chatItems(): Capability[] {
  return [...CAPS.values()]
    .filter((c) => c.chat)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

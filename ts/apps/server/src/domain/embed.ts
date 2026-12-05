/**
 * 本地 embedding（bge-small-zh-v1.5）：给代码索引 / 记忆召回提供向量。
 *
 * 实现方式：常驻一个 Python 辅助进程（ts/tools/embed_host.py，fastembed + ONNX），
 * TS 侧按需批量请求。为什么不用纯 JS：模型缓存与运行环境已经在 runtime/python 里，
 * 复用它能避免再引入一份 ONNX 运行时与 tokenizer 实现。
 *
 * 开关：设置里的 semantic_search（默认 false）——关闭时只走字符检索，不拉起进程。
 * 模型随包内置在 resources/models/fastembed，不联网；开发机若只在 data/ 下有缓存，
 * 也继续复用。
 *
 * 约定：模型缺失 / 进程失败 / 超时一律返回 null，调用方回退关键词检索；
 * 不允许因为向量不可用让主流程报错。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, RESOURCES_DIR, ROOT } from "@gm/shared";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

export const MODEL_NAME = "BAAI/bge-small-zh-v1.5";
export const EMBED_DIM = 512;

const MODEL_BUNDLED_CACHE = join(RESOURCES_DIR, "models", "fastembed");
const MODEL_DATA_CACHE = join(DATA_DIR, "models", "fastembed");
const HOST_SCRIPT = join(ROOT, "ts", "tools", "embed_host.py");
const BATCH = 32;
const TIMEOUT_MS = 180_000;
const BROKEN_TTL = 60_000;
const QUERY_CACHE_MAX = 128;

const READY = { at: 0, ok: false };

/** 语义检索是否启用：设置里的 semantic_search（默认关）；GM_EMBED=0/1 可强制覆盖。 */
export function semanticEnabled(): boolean {
  const env = String(process.env["GM_EMBED"] ?? "").trim();
  if (env === "0") return false;
  if (env === "1") return true;
  try {
    return (loadConfig() as Dict)["semantic_search"] === true;
  } catch {
    return false;
  }
}

/** 模型目录：优先随包内置的 resources/models/fastembed，其次开发机的 data 缓存。 */
export function modelCacheDir(): string {
  return hasOnnx(MODEL_BUNDLED_CACHE, 0) ? MODEL_BUNDLED_CACHE : MODEL_DATA_CACHE;
}

/** 模型文件是否已存在（不触发下载）；结果缓存 60 秒。 */
export function modelReady(): boolean {
  if (!semanticEnabled()) return false;
  const now = Date.now();
  if (READY.at && now - READY.at < 60_000) return READY.ok;
  let ok = false;
  try {
    ok = hasOnnx(modelCacheDir(), 0);
  } catch {
    ok = false;
  }
  READY.at = now;
  READY.ok = ok;
  return ok;
}

function hasOnnx(dir: string, depth: number): boolean {
  if (depth > 6) return false;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of names) {
    const full = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      if (hasOnnx(full, depth + 1)) return true;
    } else if (name.toLowerCase().endsWith(".onnx")) {
      return true;
    }
  }
  return false;
}

function pythonPath(): string {
  const override = String(process.env["GM_PYTHON"] ?? "").trim();
  if (override) return override;
  const cands = process.platform === "win32"
    ? [join(ROOT, "runtime", "python", "python.exe"), join(ROOT, ".venv", "Scripts", "python.exe")]
    : [join(ROOT, "runtime", "python", "bin", "python3"), join(ROOT, ".venv", "bin", "python")];
  for (const p of cands) if (existsSync(p)) return p;
  return process.platform === "win32" ? "python" : "python3";
}

interface Pending {
  resolve(v: number[][] | null): void;
  timer: ReturnType<typeof setTimeout>;
}

let proc: ChildProcess | null = null;
let seq = 0;
let brokenUntil = 0;
const pending = new Map<number, Pending>();
let buf = "";
/** 串行化请求：模型推理本身不是并发安全的，且批处理顺序不重要。 */
let chain: Promise<unknown> = Promise.resolve();
const queryCache = new Map<string, number[]>();

function failAll(): void {
  for (const [id, slot] of [...pending]) {
    clearTimeout(slot.timer);
    pending.delete(id);
    slot.resolve(null);
  }
}

function ensureHost(): ChildProcess | null {
  if (proc && proc.exitCode === null && proc.signalCode === null) return proc;
  buf = "";
  let next: ChildProcess;
  try {
    next = spawn(pythonPath(), ["-u", HOST_SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        GM_EMBED_CACHE: modelCacheDir(),
        // 模型已随包内置：强制离线，避免依赖缺失时悄悄联网下载。
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch {
    brokenUntil = Date.now() + BROKEN_TTL;
    return null;
  }
  proc = next;
  next.stdin?.on("error", () => undefined);
  next.stdout?.on("error", () => undefined);
  next.stderr?.on("error", () => undefined);
  next.stderr?.setEncoding("utf8");
  next.stderr?.on("data", () => undefined); // 只排空，避免管道写满
  next.stdout?.setEncoding("utf8");
  next.stdout?.on("data", (chunk: string) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  });
  next.on("error", () => {
    brokenUntil = Date.now() + BROKEN_TTL;
    failAll();
  });
  next.on("exit", () => {
    if (proc === next) {
      proc = null;
      // 异常退出：60 秒内不再反复拉起（模型 / 依赖缺失时避免每次请求都等启动）
      brokenUntil = Date.now() + BROKEN_TTL;
    }
    failAll();
  });
  return next;
}

function onLine(raw: string): void {
  const line = raw.trim();
  if (!line) return;
  let obj: Dict;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    obj = parsed as Dict;
  } catch {
    return;
  }
  const id = Number(obj["id"]);
  const slot = pending.get(id);
  if (!slot) {
    // {"ready": false}：模型 / 依赖不可用，短期内不再拉起
    if (obj["ready"] === false) {
      brokenUntil = Date.now() + BROKEN_TTL;
      failAll();
      try {
        proc?.kill();
      } catch {
        /* 已退出 */
      }
    }
    return;
  }
  pending.delete(id);
  clearTimeout(slot.timer);
  const vecs = obj["vectors"];
  if (!Array.isArray(vecs)) {
    slot.resolve(null);
    return;
  }
  const out: number[][] = [];
  for (const row of vecs) {
    if (!Array.isArray(row)) {
      slot.resolve(null);
      return;
    }
    out.push((row as unknown[]).map((x) => Number(x)));
  }
  slot.resolve(out);
}

function request(texts: string[]): Promise<number[][] | null> {
  const host = ensureHost();
  if (!host) return Promise.resolve(null);
  seq += 1;
  const id = seq;
  const promise = new Promise<number[][] | null>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, TIMEOUT_MS);
    pending.set(id, { resolve, timer });
  });
  try {
    host.stdin?.write(JSON.stringify({ id, texts }) + "\n");
  } catch {
    const slot = pending.get(id);
    if (slot) {
      clearTimeout(slot.timer);
      pending.delete(id);
      slot.resolve(null);
    }
  }
  return promise;
}

/**
 * 批量 embedding；模型缺失 / 失败返回 null。
 * 单条短查询会走进程内缓存（记忆召回每轮都会问同一句话）。
 */
export async function embedTexts(texts: unknown[]): Promise<number[][] | null> {
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t ?? ""));
  if (!list.length) return [];
  if (!modelReady()) return null;
  if (Date.now() < brokenUntil) return null;
  const out: number[][] = [];
  for (let i = 0; i < list.length; i += BATCH) {
    const part = list.slice(i, i + BATCH);
    const run = chain.then(() => request(part));
    chain = run.catch(() => null);
    const got = await run;
    if (!got) return null;
    out.push(...got);
  }
  return out;
}

/** 单条查询 embedding（带缓存）；不可用返回 null。 */
export async function embedQuery(text: string): Promise<number[] | null> {
  const q = String(text ?? "").trim();
  if (!q) return null;
  const hit = queryCache.get(q);
  if (hit) {
    queryCache.delete(q);
    queryCache.set(q, hit);
    return hit;
  }
  const got = await embedTexts([q]);
  if (!got?.[0]) return null;
  const vec = got[0];
  queryCache.set(q, vec);
  while (queryCache.size > QUERY_CACHE_MAX) {
    const first = queryCache.keys().next();
    if (first.done) break;
    queryCache.delete(first.value);
  }
  return vec;
}

/** 余弦相似度（向量已归一化时等价点积；这里仍做归一化兜底）。 */
export function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 退出时关闭辅助进程（测试 / 主动重置用）。 */
export function shutdown(): void {
  const p = proc;
  proc = null;
  failAll();
  try {
    p?.kill();
  } catch {
    /* 已退出 */
  }
}

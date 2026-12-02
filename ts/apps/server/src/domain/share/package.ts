/**
 * .gmshare 包：zip(manifest.json + messages.json + preview.html [+ assets/*])。
 * 对齐 app/share/package.py；导入侧只解析 JSON 与受控资源，不执行包内 HTML。
 */
import { createHash } from "node:crypto";
import { unzipSync, zipSync } from "fflate";

type Dict = Record<string, unknown>;

export const FORMAT = "gmshare";
export const VERSION = 1;
export const MAX_ZIP = 40 * 1024 * 1024;
export const MAX_UNZIP = 120 * 1024 * 1024;
export const MAX_FILES = 200;
const NAME_RE = /^(?:manifest|messages)\.json$|^preview\.html$|^assets\/[A-Za-z0-9_.\-]+$/;

function sha(buf: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(buf).digest("hex");
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 返回 zip 字节。messages 是 dict（会被 JSON 序列化）。 */
export function build(
  messages: unknown,
  previewHtml: unknown,
  title = "",
  appVersion = "",
  redacted: Dict | null = null,
  options: Dict | null = null,
): Uint8Array {
  const enc = new TextEncoder();
  const body = enc.encode(JSON.stringify(messages, null, 1));
  const preview = enc.encode(String(previewHtml ?? ""));
  const manifest = {
    format: FORMAT,
    version: VERSION,
    created_at: Math.trunc(Date.now() / 1000),
    app: appVersion,
    title: String(title ?? "").slice(0, 120),
    options: options ?? {},
    redacted: redacted ?? {},
    checksums: { "messages.json": sha(body), "preview.html": sha(preview) },
  };
  const man = enc.encode(JSON.stringify(manifest, null, 1));
  return zipSync({
    "manifest.json": man,
    "messages.json": body,
    "preview.html": preview,
  }, { level: 6 });
}

/** 解析并校验；失败抛 Error（消息可直接给用户）。 */
export function read(data: Uint8Array): { manifest: Dict; messages: unknown; preview: string } {
  if (!data || !data.length) throw new Error("包是空的");
  if (data.length > MAX_ZIP) throw new Error("包超过 40MB");
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(data) as Record<string, Uint8Array>;
  } catch {
    throw new Error("不是有效的 .gmshare（zip）文件");
  }
  const names = Object.keys(unzipped).filter((n) => !n.endsWith("/"));
  if (names.length > MAX_FILES) throw new Error("包内文件过多");
  let total = 0;
  for (const n of names) {
    if (!NAME_RE.test(n)) throw new Error(`包内出现不允许的路径：${n.slice(0, 60)}`);
    total += unzipped[n].length;
  }
  if (total > MAX_UNZIP) throw new Error("解压后体积超过上限");
  const rawM = unzipped["messages.json"];
  const rawP = unzipped["preview.html"];
  const rawMan = unzipped["manifest.json"];
  if (!rawM || !rawP || !rawMan) {
    const missing = !rawM ? "messages.json" : !rawP ? "preview.html" : "manifest.json";
    throw new Error(`包缺少必要文件：'${missing}'`);
  }
  let manifest: unknown;
  let messages: unknown;
  let preview: string;
  try {
    manifest = JSON.parse(new TextDecoder().decode(rawMan));
    messages = JSON.parse(new TextDecoder().decode(rawM));
    preview = new TextDecoder().decode(rawP);
  } catch {
    throw new Error("包内 JSON 损坏");
  }
  if (!isDict(manifest) || manifest["format"] !== FORMAT) {
    throw new Error("不是 gmshare 格式");
  }
  if (Number(manifest["version"] || 0) > VERSION) {
    throw new Error("包版本比当前应用新，请升级后再导入");
  }
  const sums = isDict(manifest["checksums"]) ? manifest["checksums"] : {};
  for (const [name, raw] of [["messages.json", rawM], ["preview.html", rawP]] as const) {
    const want = sums[name];
    if (want && want !== sha(raw)) {
      throw new Error(`包内容校验失败：${name}`);
    }
  }
  return { manifest, messages, preview };
}

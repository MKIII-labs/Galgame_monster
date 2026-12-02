/**
 * 下载类工具：对齐 app/agent/tools_web.py 的 _t_download_file。
 *
 * fetch_url（读进上下文）在 extraTools.ts 里实现（复用 search.ts 的正文抓取）；
 * 本模块只负责把 URL 直接落盘到沙箱、不占上下文。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { checkUrl } from "./netPolicy.ts";
import { UA, publicGet, publicUrlError } from "./net.ts";
import { relPath, resolvePath } from "./sandbox.ts";
import { snap } from "./writeTools.ts";
import type { UndoOp } from "./undoStore.ts";

type Dict = Record<string, unknown>;

export const DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;
export const DOWNLOAD_CHUNK = 64 * 1024;

export interface DownloadResult {
  text: string;
  undo: UndoOp[] | null;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 把 URL 直接下载到沙箱，内容不经过模型上下文。 */
export async function downloadFile(root: unknown, argsIn: unknown): Promise<DownloadResult> {
  const args = isDict(argsIn) ? argsIn : {};
  const url = String(args["url"] ?? "").trim();
  const dest = String(args["path"] ?? "").trim();
  if (!/^https?:\/\//i.test(url)) return { text: "❌ url 必须是 http(s) 地址", undo: null };
  if (!dest) return { text: "❌ 缺少 path（下载到沙箱内的相对路径）", undo: null };
  const err = await publicUrlError(url);
  if (err) return { text: "❌ " + err, undo: null };
  const why = checkUrl(url);
  if (why) return { text: "❌ " + why, undo: null };
  let p: string;
  try {
    p = resolvePath(root, dest);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  try {
    if (statSync(p).isDirectory()) {
      return { text: "❌ 目标是目录，不能写入：" + relPath(root, p), undo: null };
    }
  } catch {
    /* 不存在 */
  }
  if (existsSync(p) && !args["overwrite"]) {
    return {
      text: `❌ 目标已存在：${relPath(root, p)}。确认覆盖请传 overwrite=true`,
      undo: null,
    };
  }

  const got = await publicGet(url, {
    timeout: 30, headers: { "User-Agent": UA, Accept: "*/*" },
  });
  if (!got) return { text: `❌ 下载失败：无法连接 ${url}`, undo: null };
  const { res, finalUrl } = got;
  if (res.status < 200 || res.status >= 300) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { text: `❌ 下载失败：HTTP ${res.status}`, undo: null };
  }
  const finalErr = await publicUrlError(finalUrl);
  if (finalErr) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { text: "❌ 重定向被拒绝：" + finalErr, undo: null };
  }
  const finalWhy = checkUrl(finalUrl);
  if (finalWhy) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { text: "❌ 重定向后的域名不在白名单：" + finalWhy, undo: null };
  }
  let total = 0;
  const rawLen = res.headers.get("content-length");
  if (rawLen) {
    const n = Number.parseInt(rawLen, 10);
    if (Number.isFinite(n) && n > 0) total = n;
  }
  if (total > DOWNLOAD_MAX_BYTES) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return {
      text: `❌ 文件 ${total} 字节，超过 ${DOWNLOAD_MAX_BYTES / (1024 * 1024)} MB 上限`,
      undo: null,
    };
  }

  const undoOp = snap(p);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = p + ".part-" + randomBytes(4).toString("hex");
  const h = createHash("sha1");
  let size = 0;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w");
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const buf = chunk.value;
        if (!buf || !buf.length) continue;
        size += buf.length;
        if (size > DOWNLOAD_MAX_BYTES) {
          throw new Error(`超过 ${DOWNLOAD_MAX_BYTES / (1024 * 1024)} MB 上限`);
        }
        h.update(buf);
        writeSync(fd, buf);
      }
    }
    closeSync(fd);
    fd = null;
    renameSync(tmp, p);
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    rmSync(tmp, { force: true });
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { text: "❌ 下载中断：" + (e as Error).message, undo: null };
  }

  const existed = undoOp.kind === "restore" ? undoOp.existed : true;
  return {
    text: `已${existed ? "覆盖" : "下载"} ${relPath(root, p)}（${size} 字节，sha1=${h.digest("hex")}）\n`
      + `来源：${finalUrl}`,
    undo: [undoOp],
  };
}

/** fetch_url 的 SSRF 护栏文案（下载工具之外，供未来 fetch_url 复用）。 */
export { publicUrlError };

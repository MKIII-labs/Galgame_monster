/**
 * 写前读守卫：对齐 app/agent/read_tracking.py 的 _remember_read / _check_read_before_write。
 *
 * 只有「覆盖已有内容」才要求先读；新建文件、建目录、删除都不拦。
 * 版本戳用 mtimeMs + size（只需要「是否变化」，与 Python 的 mtime_ns + size 等价）。
 */
import { statSync } from "node:fs";
import { basename, join } from "node:path";
import { toolError, READ_REQUIRED, STALE_VERSION } from "./protocol.ts";
import { SandboxError, realPath, relPath, resolvePath } from "./sandbox.ts";

type Dict = Record<string, unknown>;
type Ver = string;

const READ_STATE = new Map<string, Ver>();
const READ_STATE_MAX = 4096;

const READ_BEFORE_WRITE = new Set([
  "write_file", "edit_file", "multi_edit", "apply_patch", "notebook_edit",
  // 这三个也会覆盖已有文件：复制 / 下载 / 恢复历史版本
  "copy_file", "download_file", "recover_file",
]);

/** 写入工具最终落在哪个路径（copy_file 的目标是 to，且可能是目录）。 */
function targetPath(sandbox: unknown, name: string, args: Dict): string {
  let p: string;
  try {
    p = resolvePath(sandbox, name === "copy_file" ? args["to"] : args["path"]);
  } catch (e) {
    if (e instanceof SandboxError) return "";
    throw e;
  }
  if (name === "copy_file") {
    try {
      if (statSync(p).isDirectory()) {
        const src = String(args["from"] ?? "");
        if (src) p = join(p, basename(src));
      }
    } catch {
      /* 目标不存在：按原路径处理 */
    }
  }
  return p;
}

function fileVer(p: string): Ver | null {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function stateKey(sandbox: unknown, p: string): string {
  return `${realPath(String(sandbox ?? ""))}\u0000${p}`;
}

export function rememberRead(sandbox: unknown, p: string): void {
  // 与 checkReadBeforeWrite 的 resolvePath 保持同一路径形态：
  // CI 的临时目录可能是 8.3 短路径（RUNNER~1），不归一化会导致读过的文件仍被判为未读。
  const target = realPath(String(p || ""));
  const ver = fileVer(target);
  if (ver === null) return;
  const key = stateKey(sandbox, target);
  READ_STATE.delete(key);
  READ_STATE.set(key, ver);
  while (READ_STATE.size > READ_STATE_MAX) {
    const first = READ_STATE.keys().next().value;
    if (first === undefined) break;
    READ_STATE.delete(first);
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 覆盖已有文件前必须读过；读过但文件变了则要求重读。返回错误文本或空串。 */
export function checkReadBeforeWrite(
  sandbox: unknown,
  name: string,
  args: Dict,
): string {
  if (!READ_BEFORE_WRITE.has(name)) return "";
  const p = targetPath(sandbox, name, args);
  if (!p || !isFile(p)) return "";
  const known = READ_STATE.get(stateKey(sandbox, p));
  const rel = relPath(sandbox, p);
  if (known === undefined) {
    return toolError(READ_REQUIRED, `目标文件已存在，但本会话还没读过它：${rel}`, name, args);
  }
  if (known !== fileVer(p)) {
    return toolError(STALE_VERSION, `文件在读取后已变化：${rel}`, name, args);
  }
  return "";
}

/**
 * 写前读守卫：对齐 app/agent/read_tracking.py 的 _remember_read / _check_read_before_write。
 *
 * 只有「覆盖已有内容」才要求先读；新建文件、建目录、删除都不拦。
 * 版本戳用 mtimeMs + size（只需要「是否变化」，与 Python 的 mtime_ns + size 等价）。
 */
import { statSync } from "node:fs";
import { toolError, READ_REQUIRED, STALE_VERSION } from "./protocol.ts";
import { SandboxError, realPath, relPath, resolvePath } from "./sandbox.ts";

type Dict = Record<string, unknown>;
type Ver = string;

const READ_STATE = new Map<string, Ver>();
const READ_STATE_MAX = 4096;

const READ_BEFORE_WRITE = new Set([
  "write_file", "edit_file", "multi_edit", "apply_patch", "notebook_edit",
]);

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
  const ver = fileVer(p);
  if (ver === null) return;
  const key = stateKey(sandbox, p);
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
  let p: string;
  try {
    p = resolvePath(sandbox, args["path"]);
  } catch (e) {
    if (e instanceof SandboxError) return ""; // 路径越界交给工具自己报
    throw e;
  }
  if (!isFile(p)) return "";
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

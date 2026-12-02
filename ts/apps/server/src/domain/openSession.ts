/**
 * 「用 Galgame Monster 打开 <目录>」→ 落成一个会话（对齐 app/open_session.py）。
 *
 * 已有会话的沙箱指向同一目录时复用最近更新的那条；否则新建并打开 Agent。
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { newId } from "@gm/shared";
import type { Session } from "@gm/shared";
import {
  ensureSessionKbFields,
  loadSessions,
  normPathCase,
  saveSessions,
} from "./sessions.ts";

type Dict = Record<string, unknown>;

function isDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 把 ``--open`` / ``%1`` 传进来的值收敛成已存在的目录；文件取其所在目录。 */
export function normDir(pathIn: unknown): string {
  let p = String(pathIn ?? "").trim().replace(/^['"]+|['"]+$/g, "");
  if (!p) return "";
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    p = resolve(homedir(), p.slice(p === "~" ? 1 : 2));
  }
  try {
    p = resolve(p);
  } catch {
    return "";
  }
  if (existsSync(p) && statSync(p).isFile()) p = dirname(p);
  return isDir(p) ? p : "";
}

function sameDir(a: unknown, b: unknown): boolean {
  try {
    return normPathCase(String(a)) === normPathCase(String(b));
  } catch {
    return false;
  }
}

/** 返回 [会话, 是否新建]；path 必须是 normDir 处理过的目录。 */
export function openDirSession(path: string): [Session, boolean] {
  const data = loadSessions();
  const rows = data.sessions as unknown as Dict[];
  let newest: Dict | null = null;
  for (const s of rows) {
    if (!s["sandbox"] || !sameDir(s["sandbox"], path)) continue;
    if (newest === null
      || Number(s["updated_at"] ?? 0) > Number(newest["updated_at"] ?? 0)) {
      newest = s;
    }
  }
  let created = false;
  if (newest === null) {
    newest = {
      id: newId(),
      title: basename(resolve(path)) || path,
      updated_at: Date.now() / 1000,
      messages: [],
    };
    ensureSessionKbFields(newest);
    newest["sandbox"] = path;
    newest["agent_enabled"] = true;
    rows.unshift(newest);
    created = true;
  }
  data.current = String(newest["id"]);
  saveSessions(data);
  return [newest as unknown as Session, created];
}

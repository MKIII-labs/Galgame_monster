/**
 * 本地缓存治理：阅读器解析缓存、旧会话备份。
 *
 * - `data/reader/<doc>/` 里的解析块 / OCR 截图 / 公式 / 术语表 / 翻译都是可再生缓存，
 *   但用户导出到 `exports/` 的文件不可再生，这里一律不碰。
 * - `sessions.json.bak-*` / `session_store.bak-*` 是每次压缩前打的整份备份，
 *   无上限会一直堆积，只保留最近 N 份。
 */
import { existsSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

type Dict = Record<string, unknown>;

/** 阅读器缓存上限：总大小与最长闲置时间，任一超出即淘汰最久未用的文档缓存。 */
export const READER_MAX_BYTES = 200 * 1024 * 1024;
export const READER_MAX_AGE_MS = 90 * 86400_000;
/** 会话备份保留份数（每个前缀各留 N 份）。 */
export const BACKUP_KEEP = 2;

const CACHE_DIRS = ["crops", "formulas"];
const CACHE_FILE = /^(ts-blocks-v1|glossary_.+|t_.+)\.json$/;
const BACKUP_FILE = /^(sessions\.json|session_store)\.bak-/;

interface DocCache {
  path: string;
  bytes: number;
  at: number;
}

/** 只统计可再生缓存条目，忽略 exports/ 与其他未知文件。 */
function measure(dir: string): DocCache {
  let bytes = 0;
  let at = 0;
  const visit = (cur: string, depth: number): void => {
    let names: string[] = [];
    try {
      names = readdirSync(cur);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(cur, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth === 0 && CACHE_DIRS.includes(name)) visit(p, depth + 1);
        continue;
      }
      if (!st.isFile() || !CACHE_FILE.test(name)) continue;
      bytes += st.size;
      at = Math.max(at, st.mtimeMs);
    }
  };
  visit(dir, 0);
  return { path: dir, bytes, at };
}

function dropCache(doc: DocCache): void {
  for (const name of CACHE_DIRS) {
    try {
      rmSync(join(doc.path, name), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  let names: string[] = [];
  try {
    names = readdirSync(doc.path);
  } catch {
    return;
  }
  for (const name of names) {
    if (!CACHE_FILE.test(name)) continue;
    try {
      unlinkSync(join(doc.path, name));
    } catch {
      /* ignore */
    }
  }
  // 缓存清空后目录若空，顺手删掉；还有 exports/ 就留着
  try {
    if (!readdirSync(doc.path).length) rmSync(doc.path, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * 淘汰阅读器缓存：先删超过 `maxAgeMs` 未使用的，再按最久未用逐个删到 `maxBytes` 以下。
 * 返回删掉的文档数与释放字节数。
 */
export function pruneReaderCache(
  root: string,
  maxBytes = READER_MAX_BYTES,
  maxAgeMs = READER_MAX_AGE_MS,
): Dict {
  const base = join(root, "reader");
  if (!existsSync(base)) return { removed: 0, freed: 0 };
  let names: string[] = [];
  try {
    names = readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return { removed: 0, freed: 0 };
  }
  const docs = names.map((n) => measure(join(base, n))).filter((d) => d.bytes > 0);
  const now = Date.now();
  const victims = docs.filter((d) => now - d.at > maxAgeMs);
  const live = docs.filter((d) => !victims.includes(d)).sort((a, b) => a.at - b.at);
  let total = live.reduce((sum, d) => sum + d.bytes, 0);
  while (total > maxBytes && live.length) {
    const d = live.shift()!;
    victims.push(d);
    total -= d.bytes;
  }
  let freed = 0;
  for (const d of victims) {
    dropCache(d);
    freed += d.bytes;
  }
  return { removed: victims.length, freed };
}

/** 只保留每个前缀最近 `keep` 份会话备份，返回删除数与释放字节数。 */
export function pruneSessionBackups(root: string, keep = BACKUP_KEEP): Dict {
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return { removed: 0, freed: 0 };
  }
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const m = BACKUP_FILE.exec(name);
    if (!m) continue;
    const list = groups.get(m[1]) ?? [];
    list.push(name);
    groups.set(m[1], list);
  }
  let removed = 0;
  let freed = 0;
  for (const list of groups.values()) {
    // 时间戳格式固定为 YYYYMMDD-HHMMSS，字典序即时间序
    list.sort().reverse();
    for (const name of list.slice(keep)) {
      const p = join(root, name);
      try {
        const st = statSync(p);
        if (!st.isFile()) continue;
        unlinkSync(p);
        removed += 1;
        freed += st.size;
      } catch {
        /* ignore */
      }
    }
  }
  return { removed, freed };
}

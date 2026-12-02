/**
 * 内置静态发布（对齐 app/deploy.py）：
 * - 只复制「发布用文件」到 data/deploy/sites/<id>/public，跳过隐藏文件 / .git / node_modules；
 * - 本机 + 局域网地址，禁目录列表，路径越界直接 404；
 * - 同一来源重复发布原地更新并保持原端口。
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";

type Dict = Record<string, unknown>;

const DEPLOY_DIR = resolve(DATA_DIR, "deploy");
const SITES_DIR = join(DEPLOY_DIR, "sites");
const REG_PATH = join(DEPLOY_DIR, "sites.json");
const BASE_PORT = 7801;
const PORT_SPAN = 60;
const MAX_FILES = 500;
const MAX_BYTES = 50 * 1024 * 1024;
const SKIP_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
  ".idea", ".vscode", ".next", ".cache",
]);
const SKIP_EXT = new Set([".map", ".pyc", ".pyo", ".log", ".tmp", ".part"]);

const SITES = new Map<string, Dict>();
const SERVERS = new Map<string, ReturnType<typeof Bun.serve>>();
let loaded = false;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function strOf(v: unknown): string {
  return v == null ? "" : String(v);
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const rows: unknown = JSON.parse(readFileSync(REG_PATH, "utf8"));
    for (const it of Array.isArray(rows) ? rows : []) {
      if (isDict(it) && strOf(it["id"])) SITES.set(strOf(it["id"]), it);
    }
  } catch {
    /* 没有 / 坏了：从空注册表开始 */
  }
}

function save(): void {
  try {
    mkdirSync(DEPLOY_DIR, { recursive: true });
    const tmp = REG_PATH + ".tmp";
    writeFileSync(tmp, JSON.stringify([...SITES.values()]), "utf8");
    renameSync(tmp, REG_PATH);
  } catch {
    /* 注册表写失败不影响已启动的服务 */
  }
}

function slug(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, 40) || "site";
}

/** 局域网 IPv4（找不到就返回空串，只给本机地址）。 */
export function lanIp(): string {
  try {
    const nets = networkInterfaces();
    for (const rows of Object.values(nets)) {
      for (const row of rows ?? []) {
        if (row.family === "IPv4" && !row.internal) return row.address;
      }
    }
  } catch {
    /* ignore */
  }
  return "";
}

/** 复制发布文件；返回 (文件数, 字节数)。符号链接一律跳过。 */
function copyPublic(src: string, dst: string): { files: number; bytes: number } {
  if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true });
  let files = 0;
  let bytes = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      const full = join(dir, name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
        walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      if (name.startsWith(".") || SKIP_EXT.has(extname(name).toLowerCase())) continue;
      const rel = relative(src, full);
      const out = join(dst, rel);
      try {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, readFileSync(full));
        files += 1;
        bytes += statSync(out).size;
      } catch {
        continue;
      }
      if (files > MAX_FILES || bytes > MAX_BYTES) {
        throw new Error(`发布内容过大：最多 ${MAX_FILES} 个文件 / `
          + `${Math.floor(MAX_BYTES / 1048576)} MB（隐藏文件与地图文件已跳过）`);
      }
    }
  };
  walk(src);
  return { files, bytes };
}

function serveSite(root: string, port: number): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "0.0.0.0",
    port,
    fetch(req) {
      let pathname = "/";
      try {
        pathname = decodeURIComponent(new URL(req.url).pathname);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      if (pathname.endsWith("/")) pathname += "index.html";
      const abs = resolve(root, "." + pathname);
      if (abs !== root && !abs.startsWith(root + sep)) {
        return new Response("Not Found", { status: 404 });
      }
      try {
        if (!statSync(abs).isFile()) return new Response("Not Found", { status: 404 });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(Bun.file(abs), { headers: { "Cache-Control": "no-store" } });
    },
  });
}

function startServer(site: Dict): void {
  const sid = strOf(site["id"]);
  const old = SERVERS.get(sid);
  if (old) {
    try { old.stop(true); } catch { /* ignore */ }
    SERVERS.delete(sid);
  }
  const publicDir = strOf(site["public"]);
  if (!publicDir || !existsSync(publicDir)) {
    throw new Error("发布目录不存在：" + publicDir);
  }
  const want = Math.trunc(Number(site["port"])) || 0;
  let lastErr = "";
  const ports = want ? [want, ...portRange()] : portRange();
  for (const port of ports) {
    try {
      SERVERS.set(sid, serveSite(publicDir, port));
      site["port"] = port;
      return;
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  throw new Error(`本地端口 ${BASE_PORT}–${BASE_PORT + PORT_SPAN - 1} 都被占用`
    + (lastErr ? `：${lastErr}` : ""));
}

function portRange(): number[] {
  const out: number[] = [];
  for (let i = 0; i < PORT_SPAN; i += 1) out.push(BASE_PORT + i);
  return out;
}

function siteView(site: Dict): Dict {
  const port = Math.trunc(Number(site["port"])) || 0;
  const lan = lanIp();
  return {
    ...site,
    running: SERVERS.has(strOf(site["id"])),
    url: `http://127.0.0.1:${port}/`,
    lan_url: lan ? `http://${lan}:${port}/` : "",
  };
}

/** 发布目录；同一来源重复发布原地更新。 */
export function publishSite(
  srcIn: string, name = "", portIn = 0, sourceLabel = "",
): Dict {
  load();
  const src = resolve(strOf(srcIn));
  let isDir = false;
  try { isDir = statSync(src).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error("来源目录不存在：" + src);

  let hit: Dict | undefined;
  for (const s of SITES.values()) {
    if (strOf(s["source"]) && resolve(strOf(s["source"])) === src) { hit = s; break; }
  }
  const label = name.trim() || basename(src) || "site";
  let sid = hit ? strOf(hit["id"]) : slug(label);
  if (!hit) {
    let n = 2;
    while (SITES.has(sid)) { sid = `${slug(label)}-${n}`; n += 1; }
  }
  const publicDir = join(SITES_DIR, sid, "public");
  const copied = copyPublic(src, publicDir);
  if (!copied.files) {
    throw new Error("来源目录里没有可发布的文件（已跳过隐藏文件 / .git / node_modules）");
  }
  const hasIndex = existsSync(join(publicDir, "index.html"));
  const now = Date.now() / 1000;
  const site: Dict = hit ?? { id: sid, created_at: now, source_label: sourceLabel || src };
  const keepPort = SERVERS.has(sid) ? Math.trunc(Number(site["port"])) || 0 : 0;
  const wantPort = Math.trunc(Number(portIn)) || keepPort || 0;
  Object.assign(site, {
    name: label,
    source: src,
    source_label: sourceLabel || strOf(site["source_label"]) || src,
    public: publicDir,
    port: wantPort,
    updated_at: now,
    files: copied.files,
    bytes: copied.bytes,
    has_index: hasIndex,
  });
  SITES.set(sid, site);
  save();
  startServer(site);
  save();
  return siteView(site);
}

export function listSites(): Dict[] {
  load();
  return [...SITES.values()]
    .sort((a, b) => (Number(b["updated_at"]) || 0) - (Number(a["updated_at"]) || 0))
    .map(siteView);
}

export function stopSite(siteId: unknown): Dict {
  load();
  let sid = strOf(siteId).trim();
  if (sid && !SITES.has(sid)) {
    const cand = [...SITES.values()].find((s) => strOf(s["name"]) === sid);
    sid = cand ? strOf(cand["id"]) : "";
  }
  const srv = sid ? SERVERS.get(sid) : undefined;
  if (!srv) return { ok: false, error: "站点没有在运行：" + (sid || "（空）") };
  try { srv.stop(true); } catch { /* ignore */ }
  SERVERS.delete(sid);
  return { ok: true, id: sid };
}

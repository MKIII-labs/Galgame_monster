/**
 * Skill：按需加载与预设播种。
 *
 * L1：name + description + 参考文件清单，常驻系统提示；
 * L2：正文，通过 skill.read 展开；L3：references/*.md 按文件名读取。
 * 存储：data/skills/<id>/SKILL.md（frontmatter + 正文）+ references/。
 */
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { DATA_DIR, RESOURCES_DIR, readJson, writeJson } from "@gm/shared";
import { loadConfig, saveConfig } from "./config.ts";
import { tokens as textmatchTokens } from "./textmatch.ts";
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const SKILLS_DIR = resolve(DATA_DIR, "skills");
const PRESETS_DIR = resolve(RESOURCES_DIR, "presets", "skills");
const FILE_NAME = "SKILL.md";
const REF_DIR = "references";
const BODY_LIMIT = 8000;
const REF_LIMIT = 12000;
const MAX_REF_BYTES = 512 * 1024;
export const MAX_REF_FILES = 40;
const MAX_ZIP_BYTES = 2 * 1024 * 1024;
const PRESET_VERSION = 3;
const REF_SUFFIX = [".md", ".txt"];
/** Skill 附带的离线资产目录（字体 / JS 库 / 图示脚本 / 脚手架），由 skill_asset 复制到沙箱。 */
const ASSET_DIRS = ["assets", "canvas-fonts", "diagrams", "scripts"];
const LEGACY_PRESETS = ["code-review", "debug-helper", "decision-compare", "doc-digest", "study-coach"];
const BAD_CHARS = new Set('\\/:*?"<>|');
interface SkillFile {
  name: string;
  size: number;
}
interface SkillItem {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  when_not: string[];
  enabled: boolean;
  body: string;
  text: string;
  path: string;
  folder: string;
  files: SkillFile[];
}
export function skillsDir(): string {
  return SKILLS_DIR;
}
function statsPath(): string {
  return resolve(SKILLS_DIR, ".stats.json");
}
export function safeId(sid: unknown): string {
  const s = String(sid ?? "").trim();
  if (!s || s.length > 40 || s === "." || s === ".." || s.endsWith(".") || s.endsWith(" ")) return "";
  for (const ch of s) {
    if (BAD_CHARS.has(ch)) return "";
  }
  return s;
}
function safeRefName(name: unknown): string {
  let s = String(name ?? "").trim().replace(/\\/g, "/");
  if (s.toLowerCase().startsWith(REF_DIR + "/")) s = s.slice(REF_DIR.length + 1);
  if (!s || s.length > 80 || s.includes("/") || s === "." || s === ".." || s.startsWith(".")) return "";
  for (const ch of s) {
    if (BAD_CHARS.has(ch)) return "";
  }
  if (!REF_SUFFIX.some((suf) => s.toLowerCase().endsWith(suf))) return "";
  return s;
}
export function parse(text: string): { meta: Dict; body: string } {
  const raw = String(text ?? "").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== "---") return { meta: {}, body: raw.trim() };
  const meta: Dict = {};
  let end = 0;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
    const idx = lines[i].indexOf(":");
    if (idx >= 0) meta[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
  }
  if (!end) return { meta: {}, body: raw.trim() };
  return { meta, body: lines.slice(end + 1).join("\n").trim() };
}
function asList(value: unknown): string[] {
  return String(value ?? "").replace(/，/g, ",").split(",").map((x) => x.trim()).filter(Boolean);
}
function referenceFiles(folder: string): SkillFile[] {
  let names: string[] = [];
  try {
    names = readdirSync(join(folder, REF_DIR));
  } catch {
    return [];
  }
  const out: SkillFile[] = [];
  for (const name of names.sort()) {
    const full = join(folder, REF_DIR, name);
    try {
      if (!statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    if (!REF_SUFFIX.some((suf) => name.toLowerCase().endsWith(suf))) continue;
    out.push({ name, size: statSync(full).size });
    if (out.length >= MAX_REF_FILES) break;
  }
  return out;
}
function readSkill(path: string, sid: string): SkillItem | null {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    console.log(`[Skill] 读取失败 ${path}：${(e as Error).message}`);
    return null;
  }
  const { meta, body } = parse(raw);
  const folder = resolve(path, "..");
  return {
    id: sid, name: String(meta["name"] || sid).trim(), description: String(meta["description"] || "").trim(),
    keywords: asList(meta["keywords"]), when_not: asList(meta["when_not"]),
    enabled: !["false", "0", "no"].includes(String(meta["enabled"] || "true").trim().toLowerCase()), body, text: raw, path,
    folder, files: referenceFiles(folder),
  };
}
interface Cache {
  sig: string;
  items: SkillItem[];
}
let CACHE: Cache = { sig: "", items: [] };
let SEEDED = false;
function dirSignature(folder: string): string {
  const parts: string[] = [];
  const rels = [FILE_NAME].concat(referenceFiles(folder).map((f) => join(REF_DIR, f.name)));
  for (const rel of rels) {
    try {
      const st = statSync(join(folder, rel));
      parts.push(`${rel}:${Math.trunc(st.mtimeMs * 1e6)}:${st.size}`);
    } catch {
      /* ignore */
    }
  }
  return parts.join("|");
}
function signature(): string {
  if (!existsSync(SKILLS_DIR)) return "";
  const parts: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(SKILLS_DIR).sort();
  } catch {
    return "";
  }
  for (const name of names) {
    const folder = join(SKILLS_DIR, name);
    let isDir = false;
    try {
      isDir = statSync(folder).isDirectory();
    } catch {
      continue;
    }
    if (!isDir || !existsSync(join(folder, FILE_NAME))) continue;
    parts.push(`${name}:${dirSignature(folder)}`);
  }
  return parts.join("\n");
}
function copyPreset(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  copyFileSync(join(srcDir, FILE_NAME), join(dstDir, FILE_NAME));
  const refSrc = join(srcDir, REF_DIR);
  if (existsSync(refSrc)) {
    const refDst = join(dstDir, REF_DIR);
    mkdirSync(refDst, { recursive: true });
    for (const name of readdirSync(refSrc).sort()) {
      if (!safeRefName(name)) continue;
      const full = join(refSrc, name);
      try {
        if (!statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      copyFileSync(full, join(refDst, name));
    }
  }
  for (const sub of ASSET_DIRS) {
    const assetSrc = join(srcDir, sub);
    if (!existsSync(assetSrc)) continue;
    try {
      cpSync(assetSrc, join(dstDir, sub), { recursive: true, force: true });
    } catch (e) {
      console.log(`[Skill] 资产复制失败 ${sub}：${(e as Error).message}`);
    }
  }
}
function upgradePresets(cfg: Dict): number {
  let done = 1;
  try {
    const n = Number(cfg["skills_preset_version"] ?? 1);
    done = Number.isFinite(n) ? Math.trunc(n) : 1;
  } catch {
    done = 1;
  }
  if (done >= PRESET_VERSION) return 0;
  let copied = 0;
  const removed = new Set((Array.isArray(cfg["skills_deleted"]) ? cfg["skills_deleted"] : []).map(String));
  if (existsSync(PRESETS_DIR)) {
    for (const sid of readdirSync(PRESETS_DIR).sort()) {
      const srcDir = join(PRESETS_DIR, sid);
      const src = join(srcDir, FILE_NAME);
      const dstDir = join(SKILLS_DIR, sid);
      const dst = join(dstDir, FILE_NAME);
      if (!safeId(sid) || removed.has(sid)) continue;
      if (!(existsSync(src) && existsSync(dst))) continue;
      try {
        copyFileSync(dst, dst + ".bak-" + timestamp());
        copyPreset(srcDir, dstDir);
        copied += 1;
      } catch (e) {
        console.log(`[Skill] 预设升级失败 ${sid}：${(e as Error).message}`);
      }
    }
  }
  cfg["skills_preset_version"] = PRESET_VERSION;
  try {
    saveConfig(cfg);
  } catch (e) {
    console.log(`[Skill] 保存配置失败：${(e as Error).message}`);
  }
  return copied;
}
function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
/** 把 presets 里「还没播种过、也没被用户删除」的 Skill 复制到 data/skills。 */
export function seedDefaults(): number {
  const cfg = loadConfig() as Dict;
  upgradePresets(cfg);
  if (!existsSync(PRESETS_DIR)) return 0;
  const done = new Set((Array.isArray(cfg["skills_seeded_ids"]) ? cfg["skills_seeded_ids"] : []).map(String));
  const removed = new Set((Array.isArray(cfg["skills_deleted"]) ? cfg["skills_deleted"] : []).map(String));
  if (!done.size && cfg["skills_seeded"]) for (const x of LEGACY_PRESETS) done.add(x);
  let copied = 0;
  for (const sid of readdirSync(PRESETS_DIR).sort()) {
    if (!safeId(sid) || done.has(sid) || removed.has(sid)) continue;
    const srcDir = join(PRESETS_DIR, sid);
    if (!existsSync(join(srcDir, FILE_NAME))) continue;
    const dstDir = join(SKILLS_DIR, sid);
    if (existsSync(join(dstDir, FILE_NAME))) {
      done.add(sid);
      continue;
    }
    try {
      copyPreset(srcDir, dstDir);
      done.add(sid);
      copied += 1;
    } catch (e) {
      console.log(`[Skill] 预设复制失败 ${sid}：${(e as Error).message}`);
    }
  }
  cfg["skills_seeded"] = true;
  cfg["skills_seeded_ids"] = [...done].sort();
  try {
    saveConfig(cfg);
  } catch (e) {
    console.log(`[Skill] 保存配置失败：${(e as Error).message}`);
  }
  return copied;
}
function ensureSeeded(): void {
  if (SEEDED) return;
  SEEDED = true;
  try {
    seedDefaults();
  } catch (e) {
    console.log(`[Skill] 播种失败：${(e as Error).message}`);
  }
}
/** 返回 Skill 元数据（默认过滤停用项）。 */
export function allSkills(includeDisabled = false): SkillItem[] {
  ensureSeeded();
  const sig = signature();
  if (CACHE.sig !== sig) {
    const items: SkillItem[] = [];
    const pairs = sig ? sig.split("\n") : [];
    for (const pair of pairs) {
      const sid = pair.split(":")[0];
      const it = readSkill(join(SKILLS_DIR, sid, FILE_NAME), sid);
      if (it) items.push(it);
    }
    CACHE = { sig, items };
  }
  const items = [...CACHE.items];
  if (includeDisabled) return items;
  const off = new Set((Array.isArray(loadConfig()["skills_disabled"])
    ? (loadConfig()["skills_disabled"] as unknown[]) : []).map(String));
  return items.filter((x) => x.enabled && !off.has(x.id));
}
export function getSkill(sid: unknown): SkillItem | null {
  const key = String(sid ?? "").trim();
  if (!key) return null;
  for (const it of allSkills(true)) {
    if (it.id === key || it.name === key) return it;
  }
  return null;
}
export function skillEnabled(sid: unknown): boolean {
  const it = getSkill(sid);
  if (!it || !it.enabled) return false;
  const off = new Set((Array.isArray(loadConfig()["skills_disabled"])
    ? (loadConfig()["skills_disabled"] as unknown[]) : []).map(String));
  return !off.has(it.id);
}
/** L1：名称 + 描述 + 参考文件清单。没有可用 Skill 时返回空串。 */
export function indexBlock(): string {
  const items = allSkills();
  if (!items.length) return "";
  const lines = ["## 可用 Skill（专业流程包，按需展开）", "任务开始前先扫一遍这里的条目：用户的要求与某个 Skill 的「何时用」对得上时，"
    + "**先**调用 skill_read 读取完整步骤，再按步骤回答；不要凭描述猜内容。", "- 多个命中时，流程 / 方法论类优先，具体实现类其次；开始前说一句「使用 <名称> 处理」。",
    "- 涉及改代码 / 改文件时，优先看「先读后改」「验证先行」「安全重构」这几个 Skill。", "- 每轮最多展开 1 个；无关话题不要调用。",
    "- 正文里指到 references/ 下的文件时，用 skill_read(file=\"references/文件名\") 单独读取。",
    "- Skill 附带的字体 / JS 库 / 模板资产用 skill_asset(skill=\"<id>\", file=\"assets/...\", dest=\"沙箱内路径\") 复制；不要用外链 CDN。",
    "- 正文建议包含：何时用 / 不适用 / 核心步骤 / 输出格式 / 失败处理 / 常见错误。", "- 条目格式：名称（id）：何时用；有参考文件时附「参考：…」；有 when_not 时附「不适用：…」。", ];
  for (const it of items) {
    let tail = "";
    if (it.files.length) tail = "；参考：" + it.files.slice(0, 4).map((f) => f.name).join("、");
    if (it.when_not.length) tail += "；不适用：" + it.when_not.slice(0, 3).join("、");
    lines.push(`- ${it.name}（id: ${it.id}）：${it.description || "无描述"}${tail}`);
  }
  return lines.join("\n");
}
/** L2：取正文。超长时截断并注明。 */
export function body(sid: unknown, limit = BODY_LIMIT): string {
  const it = getSkill(sid);
  if (!it) return "";
  let text = it.body;
  if (limit && text.length > limit) {
    text = text.slice(0, limit) + `\n\n（正文超过 ${limit} 字，已截断；更长的内容应拆到 references/）`;
  }
  return text;
}
/** L3：读取一个参考文件；不存在 / 不合法返回空串。 */
export function readReference(sid: unknown, name: unknown, limit = REF_LIMIT): string {
  const it = getSkill(sid);
  const fname = safeRefName(name);
  if (!it || !fname) return "";
  const hit = it.files.find((f) => f.name.toLowerCase() === fname.toLowerCase());
  if (!hit) return "";
  const path = join(it.folder, REF_DIR, hit.name);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    console.log(`[Skill] 参考文件读取失败 ${path}：${(e as Error).message}`);
    return "";
  }
  if (limit && text.length > limit) {
    text = text.slice(0, limit) + `\n\n（参考文件超过 ${limit} 字，已截断）`;
  }
  return text;
}
/** 解析组合指令 `/skill <skill-id 或名称> [补充说明]`；不匹配或找不到启用中的 Skill 返回 null。 */
export function parseSkillCommand(text: unknown): { id: string; name: string; rest: string } | null {
  const s = String(text ?? "").trimStart();
  const m = /^\/skill[ \t]+([\s\S]*)$/.exec(s);
  if (!m) return null;
  const raw = (m[1] || "").trim();
  if (!raw) return null;
  const low = raw.toLowerCase();
  const items = allSkills();
  // id 优先（不含空格，按边界匹配），其次按名称（兼容带空格的名称）
  for (const it of items) {
    const idLow = it.id.toLowerCase();
    if (low === idLow || low.startsWith(idLow + " ") || low.startsWith(idLow + "\n")) {
      return { id: it.id, name: it.name, rest: raw.slice(it.id.length).trim() };
    }
  }
  const sorted = [...items].sort((a, b) => b.name.length - a.name.length);
  for (const it of sorted) {
    const nameLow = it.name.toLowerCase();
    if (low === nameLow || low.startsWith(nameLow + " ") || low.startsWith(nameLow + "\n")) {
      return { id: it.id, name: it.name, rest: raw.slice(it.name.length).trim() };
    }
  }
  return null;
}

/** 本轮可能相关的 Skill（只提示，不改变工具目录）。 */
export function triggerMatches(text: unknown, limit = 3): Array<[string, string, number]> {
  const explicit = parseSkillCommand(text);
  if (explicit) return [[explicit.id, explicit.name, 100]];
  const low = String(text ?? "").toLowerCase();
  if (!low.trim()) return [];
  const qTokens = new Set(textmatchTokens(low, 64));
  const out: Array<[number, string, string]> = [];
  for (const it of allSkills()) {
    let score = 0;
    const name = it.name.toLowerCase();
    if (name && low.includes(name)) score += 6;
    for (const kw of it.keywords) {
      const k = kw.toLowerCase();
      if (k.length >= 2 && low.includes(k)) score += 3;
    }
    const nameHits = [...new Set(textmatchTokens(it.name, 16))].filter((t) => qTokens.has(t));
    score += Math.min(6, nameHits.length * 2);
    if (score >= 3) out.push([score, it.id, it.name]);
  }
  out.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0));
  return out.slice(0, limit).map(([score, sid, name]) => [sid, name, score]);
}
export function triggerHint(text: unknown, limit = 2): string {
  const explicit = parseSkillCommand(text);
  if (explicit) {
    return `【用户明确要求使用 Skill：${explicit.name}（id: ${explicit.id}）】`
      + `必须先调用 skill_read(id="${explicit.id}") 读取完整步骤，再严格按步骤回答，不要凭描述猜测。`
      + (explicit.rest ? `用户补充说明：${explicit.rest}` : "用户没有额外说明，请围绕当前对话的目标与上下文执行。");
  }
  const hits = triggerMatches(text, limit);
  if (!hits.length) return "";
  const names = hits.map(([sid, name]) => `${name}（id: ${sid}）`).join("、");
  return `【本轮可能相关的 Skill】${names}。如果确实对口，先调用 skill_read 读取完整步骤再回答；`
    + "不相关就忽略这一行。";
}
// ---------------- 使用统计 ----------------
function loadStats(): Dict {
  const data = readJson<unknown>(statsPath(), {});
  return isDict(data) ? { ...data } : {};
}
function saveStats(data: Dict): void {
  mkdirSync(skillsDir(), { recursive: true });
  writeJson(statsPath(), data, null, false);
}
function recordUse(sid: unknown): void {
  const key = safeId(sid);
  if (!key) return;
  const data = loadStats();
  const row = isDict(data[key]) ? { ...(data[key] as Dict) } : {};
  row["count"] = Math.trunc(Number(row["count"] ?? 0) || 0) + 1;
  row["last"] = Date.now() / 1000;
  data[key] = row;
  try {
    saveStats(data);
  } catch (e) {
    console.log(`[Skill] 统计写入失败：${(e as Error).message}`);
  }
}
export function stats(): Dict {
  return loadStats();
}
// ---------------- 写入（设置面板用） ----------------
export function saveSkill(sid: unknown, text: unknown): string {
  const s = safeId(sid);
  if (!s) return "❌ Skill id 不合法（不能为空，不能含 \\ / : * ? \" < > |）";
  const path = join(SKILLS_DIR, s, FILE_NAME);
  try {
    mkdirSync(resolve(path, ".."), { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, String(text ?? "").replace(/\s+$/, "") + "\n", "utf8");
    renameSync(tmp, path);
  } catch (e) {
    return `❌ 保存失败：${(e as Error).message}`;
  }
  return "";
}
export function deleteSkill(sid: unknown): string {
  const s = safeId(sid);
  const it = s ? getSkill(s) : null;
  if (!it) return "❌ 没有这个 Skill";
  const folder = it.folder;
  if (resolve(folder, "..") !== resolve(SKILLS_DIR)) return "❌ 拒绝删除：路径不在 skills 目录下";
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch (e) {
    return `❌ 删除失败：${(e as Error).message}`;
  }
  const cfg = loadConfig() as Dict;
  const removed = (Array.isArray(cfg["skills_deleted"]) ? cfg["skills_deleted"] : []).map(String).filter((x) => x !== s);
  removed.push(s);
  cfg["skills_deleted"] = removed;
  try {
    saveConfig(cfg);
  } catch {
    /* ignore */
  }
  return "";
}
export function setSkillEnabled(sid: unknown, on: unknown): string {
  const s = safeId(sid);
  if (!s) return "❌ Skill id 不合法";
  const cfg = loadConfig() as Dict;
  const off = (Array.isArray(cfg["skills_disabled"]) ? cfg["skills_disabled"] : []).map(String).filter((x) => x !== s);
  if (!on) off.push(s);
  cfg["skills_disabled"] = off;
  try {
    saveConfig(cfg);
  } catch {
    /* ignore */
  }
  return "";
}
export function template(name = "新 Skill"): string {
  return "---\n"
    + `name: ${name}\n`
    + "description: 当用户……时使用（写触发条件，不要写步骤总结）\n"
    + "keywords: 关键词1, 关键词2\n"
    + "when_not: 不适用场景1, 不适用场景2\n"
    + "---\n\n"
    + `# ${name}\n\n`
    + "## 何时用\n\n- \n\n"
    + "## 不适用\n\n- \n\n"
    + "## 核心步骤\n\n1. \n\n"
    + "## 输出格式\n\n- \n\n"
    + "## 失败处理\n\n- 缺少什么信息 / 哪一步失败时，怎么退出或降级\n\n"
    + "## 常见错误\n\n- \n";
}
/** skill_read 的参考文件名参数：schema 里叫 file；模型偶尔按其它工具习惯传 path / filename，一并兼容。 */
export function skillReadFileArg(args: Dict): string {
  const v = args["file"] ?? args["path"] ?? args["filename"];
  return String(v ?? "").trim();
}
function safeAssetRel(rel: unknown): string {
  const s = String(rel ?? "").trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!s || s.length > 240 || s.startsWith("/") || /^[A-Za-z]:/.test(s)) return "";
  const parts = s.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return "";
  if (!ASSET_DIRS.includes(parts[0])) return "";
  return parts.join("/");
}
/** 列出 Skill 目录下可复制的离线资产（相对 Skill 目录的路径）。 */
export function skillAssetFiles(sid: unknown): string[] {
  const it = getSkill(sid);
  if (!it) return [];
  const out: string[] = [];
  const walkDir = (rel: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(join(it.folder, rel)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const child = rel + "/" + name;
      let isDir = false;
      try {
        isDir = statSync(join(it.folder, child)).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walkDir(child);
      else if (out.length < 400) out.push(child);
    }
  };
  for (const sub of ASSET_DIRS) {
    if (existsSync(join(it.folder, sub))) walkDir(sub);
  }
  return out;
}
/** 把 Skill 附带的字体 / JS 库 / 模板复制到沙箱内指定相对路径。 */
export function copySkillAsset(sidIn: unknown, fileIn: unknown, root: unknown, destIn: unknown,): string {
  const it = getSkill(sidIn);
  if (!it) return `❌ 没有这个 Skill：${String(sidIn ?? "")}`;
  const rel = safeAssetRel(fileIn);
  if (!rel) {
    return `❌ 资产路径不合法：${String(fileIn ?? "")}（只能从 `
      + `${ASSET_DIRS.map((d) => d + "/").join("、")} 下复制）`;
  }
  const src = join(it.folder, rel);
  let isFile = false;
  try {
    isFile = existsSync(src) && statSync(src).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    const all = skillAssetFiles(it.id);
    const hint = all.slice(0, 12).join("、") + (all.length > 12 ? ` 等共 ${all.length} 个` : "");
    return `❌ Skill ${it.name} 没有这个资产：${rel}。${hint ? "可用例如：" + hint : ""}`;
  }
  const rootStr = String(root ?? "").trim();
  if (!rootStr) return "❌ 需要沙箱根目录才能复制资产。";
  const dest = String(destIn ?? "").trim().replace(/\\/g, "/");
  if (!dest || dest.startsWith("/") || /^[A-Za-z]:/.test(dest) || dest.split("/").some((p) => p === "..")) {
    return "❌ dest 必须是沙箱内相对路径（不能是绝对路径，也不能包含 ..）。";
  }
  const rootAbs = resolve(rootStr);
  const dstAbs = resolve(rootAbs, dest);
  if (dstAbs !== rootAbs && !dstAbs.startsWith(rootAbs + sep)) {
    return `❌ dest 越出沙箱：${dest}`;
  }
  try {
    mkdirSync(dirname(dstAbs), { recursive: true });
    copyFileSync(src, dstAbs);
    return `已复制 Skill 资产：${rel} → ${dest}（${statSync(dstAbs).size} 字节）。`;
  } catch (e) {
    return `❌ 复制失败：${(e as Error).message}`;
  }
}
/** skill.read 工具实现。 */
export function runSkillRead(args: Dict): string {
  const name = String(args["name"] ?? args["id"] ?? "").trim();
  const names = (): string => allSkills().map((x) => x.name).join("、") || "（无）";
  if (!name) return `❌ 缺少 name。可用：${names()}`;
  const it = getSkill(name);
  if (!it) return `❌ 没有这个 Skill：${name}。可用：${names()}`;
  if (!skillEnabled(it.id)) return `❌ Skill 已停用：${it.name}`;
  const file = skillReadFileArg(args);
  if (file) {
    const text = readReference(it.id, file);
    if (!text) {
      const files = it.files.map((f) => f.name).join("、") || "（这个 Skill 没有参考文件）";
      const assets = skillAssetFiles(it.id);
      const assetHint = assets.length
        ? `；资产（用 skill_asset 复制）：${assets.slice(0, 8).join("、")}${assets.length > 8 ? "…" : ""}`
        : "";
      return `❌ 没有这个参考文件：${file}。可用：${files}${assetHint}`;
    }
    recordUse(it.id);
    return `【Skill：${it.name}】\n【参考文件：${file}】\n${text}`;
  }
  recordUse(it.id);
  return `【Skill：${it.name}】\n${body(it.id)}`;
}
// ---------------- 参考文件写入 / 删除 ----------------
/** 写入（覆盖）一个参考文件；返回空串表示成功。 */
export function saveReference(sid: unknown, name: unknown, text: unknown): string {
  const it = getSkill(sid);
  if (!it) return "❌ 没有这个 Skill";
  const fname = safeRefName(name);
  if (!fname) return "❌ 参考文件名不合法（只能是 references/ 下的 .md / .txt）";
  const content = String(text ?? "");
  if (Buffer.byteLength(content, "utf8") > MAX_REF_BYTES) {
    return `❌ 参考文件超过 ${Math.trunc(MAX_REF_BYTES / 1024)} KB`;
  }
  const path = join(it.folder, REF_DIR, fname);
  try {
    mkdirSync(resolve(path, ".."), { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, content.replace(/\s+$/, "") + "\n", "utf8");
    renameSync(tmp, path);
  } catch (e) {
    return `❌ 保存失败：${(e as Error).message}`;
  }
  return "";
}
/** 删除一个参考文件；返回空串表示成功。 */
export function deleteReference(sid: unknown, name: unknown): string {
  const it = getSkill(sid);
  const fname = safeRefName(name);
  if (!it || !fname) return "❌ 参考文件名不合法";
  const hit = it.files.find((f) => f.name.toLowerCase() === fname.toLowerCase());
  if (!hit) return "❌ 没有这个参考文件";
  try {
    unlinkSync(join(it.folder, REF_DIR, hit.name));
  } catch (e) {
    return `❌ 删除失败：${(e as Error).message}`;
  }
  return "";
}
// ---------------- 作者校验（lint） ----------------
const WORKFLOW_RE = /步骤|流程|第一步|然后|最后|先.{0,12}再/;
const TRIGGER_RE = /use when|当|如果|遇到|需要|要求|提到|涉及/i;
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** 检查一份 SKILL.md，返回 [{level, field, message}]；至少一条 ok。 */
export function lintText(text: unknown, sid = ""): Array<Dict> {
  const out: Array<Dict> = [];
  const add = (level: string, field: string, message: string): void => {
    out.push({ level, field, message });
  };
  const raw = String(text ?? "").replace(/^\uFEFF/, "");
  const { meta, body: bodyText } = parse(raw);
  if (!Object.keys(meta).length) add("error", "frontmatter", "缺少 frontmatter：文件开头要用 --- 包住 name / description");
  const name = String(meta["name"] ?? "").trim();
  const desc = String(meta["description"] ?? "").trim();
  if (!name) {
    add("error", "name", "缺少 name");
  } else if (name.length > 40) {
    add("warn", "name", "name 超过 40 字，列表里会被截断");
  }
  if (!desc) {
    add("error", "description", "缺少 description：模型靠它判断什么时候该展开");
  } else {
    if (desc.length > 160) {
      add("warn", "description",
        `description 有 ${desc.length} 字，建议 ≤160 字（每个 Skill 每轮都占提示词）`);
    }
    if (WORKFLOW_RE.test(desc)) add("warn", "description", "description 只写「何时用」，不要总结流程：模型会照描述走捷径、不读正文");
    if (!TRIGGER_RE.test(desc)) add("info", "description", "建议写成「当…时使用」，把触发条件写清楚");
  }
  if (!bodyText) {
    add("warn", "body", "正文为空");
  } else {
    if (bodyText.length > BODY_LIMIT) {
      add("warn", "body",
        `正文 ${bodyText.length} 字，超过 ${BODY_LIMIT} 字；长内容请拆到 references/`);
    }
    const hasSection = (title: string): boolean =>
      new RegExp(`^##\\s*${escapeRe(title)}\\s*$`, "m").test(bodyText);
    if (!hasSection("何时用")) add("warn", "body", "建议保留「## 何时用」：写清触发条件与不触发条件");
    if (!hasSection("核心步骤")) add("warn", "body", "建议保留「## 核心步骤」：写成可执行的分步指令");
    if (!(hasSection("输出格式") || hasSection("规则"))) add("info", "body", "建议补「## 输出格式」或「## 规则」：写清交付形态");
    if (!hasSection("不适用")) add("info", "body", "建议补「## 不适用」：写清什么时候不要用这个 Skill");
    if (!hasSection("失败处理")) add("info", "body", "建议补「## 失败处理」：写清失败 / 缺信息时怎么退出");
    if (!hasSection("常见错误")) add("info", "body", "建议补「## 常见错误」：写清最容易犯的错");
  }
  if (!asList(meta["when_not"]).length) add("info", "when_not", "建议补 when_not：用逗号列出不该触发这个 Skill 的场景");
  if (!asList(meta["keywords"]).length) add("info", "keywords", "建议补 keywords：用于每轮触发提示与搜索");
  if (sid && !safeId(sid)) add("error", "id", "id 不合法：不能含 \\ / : * ? \" < > |，长度不超过 40");
  if (!out.some((x) => ["error", "warn", "info"].includes(String(x["level"])))) add("ok", "all", "检查通过");
  return out;
}
export function lintSkill(sid: unknown): Array<Dict> {
  const it = getSkill(sid);
  if (!it) return [{ level: "error", field: "id", message: "没有这个 Skill" }];
  return lintText(it.text, it.id);
}
// ---------------- 导入 / 导出 ----------------
function slug(name: unknown): string {
  const s = String(name ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "skill";
}
/** 给「新建」分配一个不撞车的 id：base、base-2、base-3… */
export function uniqueId(base: unknown): string {
  const s = (safeId(base) || "skill").slice(0, 40);
  if (!existsSync(join(SKILLS_DIR, s))) return s;
  for (let n = 2; n <= 999; n += 1) {
    const suffix = `-${n}`;
    const cand = s.slice(0, 40 - suffix.length) + suffix;
    if (!existsSync(join(SKILLS_DIR, cand))) return cand;
  }
  return s;
}
/** 把一个 Skill 打成 zip（SKILL.md + references/）。 */
export function exportSkillZip(sid: unknown): Uint8Array {
  const it = getSkill(sid);
  if (!it) throw new Error("没有这个 Skill");
  const files: Record<string, Uint8Array> = {};
  files[FILE_NAME] = new Uint8Array(readFileSync(it.path));
  for (const f of it.files) {
    files[`${REF_DIR}/${f.name}`] = new Uint8Array(
      readFileSync(join(it.folder, REF_DIR, f.name)),);
  }
  return zipSync(files, { level: 6 });
}
function validateBundle(names: string[], sizes: number[]): string {
  let hasMain = false;
  let total = 0;
  for (let i = 0; i < names.length; i += 1) {
    const rel = names[i].replace(/\\/g, "/").replace(/^[./]+/, "");
    if (rel === FILE_NAME) hasMain = true;
    else if (rel.startsWith(REF_DIR + "/") && safeRefName(rel)) {
      /* 允许 */
    } else {
      return `❌ 只允许 SKILL.md 与 references/ 下的 .md / .txt：${rel}`;
    }
    if (sizes[i] > MAX_REF_BYTES) return `❌ 文件过大：${rel}`;
    total += sizes[i];
  }
  if (!hasMain) return "❌ 缺少 SKILL.md";
  if (total > MAX_ZIP_BYTES) return `❌ 内容超过 ${Math.trunc(MAX_ZIP_BYTES / 1024)} KB`;
  return "";
}
function writeBundle(sid: string, mainText: string, refs: Record<string, string>): string {
  const err = saveSkill(sid, mainText);
  if (err) return err;
  for (const [name, text] of Object.entries(refs)) {
    const e = saveReference(sid, name, text);
    if (e) return e;
  }
  return "";
}
function decodeUtf8(data: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}
/** 导入一个 zip，返回 [新 id, 错误]；id 自动去重，不覆盖已有 Skill。 */
export function importSkillZip(data: Uint8Array, idHint = ""): [string, string] {
  if (!data || !data.length) return ["", "❌ 没有收到文件内容"];
  if (data.length > MAX_ZIP_BYTES * 2) return ["", "❌ 压缩包过大"];
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(data) as Record<string, Uint8Array>;
  } catch {
    return ["", "❌ 不是有效的 zip 文件"];
  }
  let infos: Array<{ rel: string; data: Uint8Array }> = [];
  for (const [name, buf] of Object.entries(unzipped)) {
    if (name.endsWith("/")) continue;
    const rel = name.replace(/\\/g, "/");
    if (rel.startsWith("/") || rel.split("/").includes("..")) {
      return ["", `❌ 压缩包里有非法路径：${rel}`];
    }
    infos.push({ rel, data: buf });
  }
  // 兼容「整个技能目录被打包」的 zip：所有条目共用同一个顶层目录时先剥掉它
  const tops = new Set(infos.filter((x) => x.rel.includes("/")).map((x) => x.rel.split("/", 1)[0]),);
  if (tops.size === 1) {
    const top = [...tops][0];
    if (infos.every((x) => x.rel.startsWith(top + "/")) && infos.some((x) => x.rel === top + "/" + FILE_NAME)) {
      infos = infos.map((x) => ({ rel: x.rel.slice(top.length + 1), data: x.data }));
    }
  }
  const err = validateBundle(infos.map((x) => x.rel), infos.map((x) => x.data.length));
  if (err) return ["", err];
  let mainText = "";
  const refs: Record<string, string> = {};
  for (const info of infos) {
    const text = decodeUtf8(info.data);
    if (text === null) return ["", `❌ 只能导入 UTF-8 文本：${info.rel}`];
    if (info.rel === FILE_NAME) mainText = text;
    else refs[info.rel.split("/").slice(1).join("/")] = text;
  }
  const { meta } = parse(mainText);
  if (!meta["name"] || !meta["description"]) return ["", "❌ SKILL.md 缺少 name / description"];
  const hint = String(idHint || "").replace(/\.zip$/i, "");
  const sid = uniqueId(slug(hint || String(meta["name"] || "")));
  const werr = writeBundle(sid, mainText, refs);
  if (werr) return ["", werr];
  return [sid, ""];
}
/** 从本地文件夹导入一个 Skill；只读 SKILL.md 与 references/。 */
export function importSkillFolder(pathIn: unknown): [string, string] {
  let folder = "";
  try {
    folder = resolve(String(pathIn ?? "").trim().replace(/^['"]+|['"]+$/g, ""));
  } catch {
    folder = "";
  }
  const mainPath = join(folder || ".", FILE_NAME);
  if (!folder || !existsSync(mainPath)) {
    return ["", `❌ 文件夹里没有 SKILL.md：${folder}`];
  }
  let mainText = "";
  try {
    mainText = readFileSync(mainPath, "utf8");
  } catch (e) {
    return ["", `❌ 读取失败：${(e as Error).message}`];
  }
  const { meta } = parse(mainText);
  if (!meta["name"] || !meta["description"]) return ["", "❌ SKILL.md 缺少 name / description"];
  const refs: Record<string, string> = {};
  const refDir = join(folder, REF_DIR);
  if (existsSync(refDir)) {
    for (const name of readdirSync(refDir).sort()) {
      const full = join(refDir, name);
      if (!(safeRefName(name) && statSync(full).isFile())) continue;
      try {
        refs[name] = readFileSync(full, "utf8");
      } catch (e) {
        return ["", `❌ 参考文件读取失败 ${name}：${(e as Error).message}`];
      }
    }
  }
  const sid = uniqueId(slug(meta["name"]));
  const err = writeBundle(sid, mainText, refs);
  if (err) return ["", err];
  return [sid, ""];
}

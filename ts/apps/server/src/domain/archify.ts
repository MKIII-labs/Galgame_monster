/**
 * Archify 集成（对齐 app/archify.py）：把结构化图描述渲染成「可验证」的交互式 HTML。
 *
 * `vendor/archify` 是上游 skill 的原样拷贝（v3.2.0，Apache-2.0 / MIT 双许可）。
 * 本模块只做三件事，不重写渲染器：
 *
 * - `schemaText`：按图型返回 schema + 官方示例（模型不需要访问 vendor 目录）；
 * - `finalize`：写候选文件，调用 `node bin/archify.mjs finalize`，
 *   依次过 validate → 原子写入 → 严格 provenance 检查 → 真实浏览器检查；
 * - `doctor`：环境自检（Node 版本、全部图型、浏览器）。
 *
 * 依赖视觉模型的部分（上游的布局评审提示）只在回执里透传，本模块不调用模型。
 * 升级方式：替换 `vendor/archify` 并更新 `.archify-vendor.json`，本模块不用改。
 */
import {
  mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { DATA_DIR, ROOT } from "@gm/shared";
import { edgePath } from "./webprobe.ts";
import { runProcess } from "./processRunner.ts";

export type Dict = Record<string, unknown>;

// ROOT 可能被 GM_ROOT 改到测试 / 打包目录；vendor 不在那里时回落到代码所在仓库根，
// 与 Python 版按文件位置推导 ROOT 的行为一致。
const MODULE_ROOT = resolve(import.meta.dir, "../../../../..");
const PRIMARY_SKILL_DIR = resolve(ROOT, "vendor", "archify");
export const SKILL_DIR = isFile(resolve(PRIMARY_SKILL_DIR, "bin", "archify.mjs"))
  ? PRIMARY_SKILL_DIR
  : resolve(MODULE_ROOT, "vendor", "archify");
export const BIN = resolve(SKILL_DIR, "bin", "archify.mjs");
export const PACKAGE = resolve(SKILL_DIR, "package.json");

export const DIAGRAM_TYPES = [
  "architecture", "workflow", "sequence", "dataflow", "lifecycle",
  "erd", "tree", "class", "timeline", "waterfall", "explainer",
] as const;
export const MARKDOWN_TYPES = new Set(["explainer"]); // 其余图型都用 JSON 候选

export const MAX_CANDIDATE = 4 * 1024 * 1024; // 候选文件上限
export const MAX_SCHEMA_CHARS = 26000; // schema + 示例回灌上限
export const MAX_EXAMPLE_CHARS = 12000;
export const DEFAULT_TIMEOUT = 180;
export const MAX_TIMEOUT = 600;
export const GATE_ORDER = ["validate", "deliver", "check", "browser-check"] as const;

// Viewer 的按钮 / 图例 / 提示等界面文案由 meta.locale 决定（vendor/archify/locales）。
// 上游默认 en；这里统一补 zh-CN，候选里显式写了 locale 的保持原样。
export const DEFAULT_LOCALE = "zh-CN";

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 读文本；cap>0 时截断并标注。 */
export function readText(path: string, cap = 0): string {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  if (cap && text.length > cap) text = text.slice(0, cap) + "\n…（已截断）";
  return text;
}

export function version(): string {
  try {
    const data = JSON.parse(readFileSync(PACKAGE, "utf8")) as Dict;
    return String(data["version"] ?? "");
  } catch {
    return "";
  }
}

/** 近似 shutil.which：按 PATH / PATHEXT 找可执行文件。 */
function which(cmd: string): string {
  const raw = process.env["PATH"] ?? "";
  const dirs = raw.split(process.platform === "win32" ? ";" : ":");
  const exts = process.platform === "win32"
    ? (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      for (const candidate of [join(dir, cmd + ext), join(dir, cmd + ext.toLowerCase())]) {
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return "";
}

export function nodePath(): string {
  return which("node");
}

/** 返回 [ok, 原因]。缺 Node / 缺 vendor 时给出能直接照做的提示。 */
export function available(): [boolean, string] {
  if (!isFile(BIN)) {
    return [false, "没有找到 vendor/archify：把上游 skill 解压到 "
      + "vendor/archify（保留 bin/、schemas/、renderers/、LICENSE）。"];
  }
  if (!nodePath()) {
    return [false, "没有找到 Node.js（Archify 需要 node >= 18）；装好 Node 后重试。"];
  }
  return [true, ""];
}

const ENV_KEEP = [
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL",
];

/** 只带 Node 运行必需的环境变量，不把 API Key 等敏感项传给子进程。 */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_KEEP) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  env["ARCHIFY_UPDATE_CHECK_DISABLED"] = "1"; // 离线确定性：不做联网更新检查
  try {
    const edge = edgePath();
    if (edge && !env["ARCHIFY_CHROME"]) env["ARCHIFY_CHROME"] = edge;
  } catch {
    /* 浏览器探测失败不影响运行 */
  }
  return env;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 跑一次 CLI（异步）：渲染可能持续几十秒，不能阻塞事件循环。 */
export async function runAsync(
  args: string[], cwd: string, timeout: number,
): Promise<RunResult> {
  const node = nodePath();
  if (!node) return { code: null, stdout: "", stderr: "没有找到 Node.js（需要 >= 18）" };
  const res = await runProcess(node, [BIN, ...args], {
    cwd,
    env: childEnv(),
    timeoutMs: Math.max(1, timeout) * 1000,
    maxBytes: 32 * 1024 * 1024,
  });
  if (res.error) {
    return {
      code: null,
      stdout: res.stdout.toString("utf8"),
      stderr: res.error === "ENOENT"
        ? "无法启动 node：找不到 Node.js"
        : res.timedOut ? `Archify 超时（${timeout} 秒）` : `无法启动 node：${res.error}`,
    };
  }
  return {
    code: res.code,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
  };
}

/** CLI 的 --json 会打印一行 JSON；失败时可能混有其它输出。 */
export function jsonReceipt(text: unknown): Dict | null {
  const raw = String(text ?? "");
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("{")) continue;
    try {
      const obj: unknown = JSON.parse(line);
      if (isDict(obj) && obj["command"]) return obj;
    } catch {
      /* 不是完整 JSON，继续找 */
    }
  }
  const i = raw.indexOf("{");
  const j = raw.lastIndexOf("}");
  if (0 <= i && i < j) {
    try {
      const obj: unknown = JSON.parse(raw.slice(i, j + 1));
      if (isDict(obj) && obj["command"]) return obj;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * 给候选补上 `meta.locale`，让 Viewer 的按钮 / 图例 / 提示走中文目录。
 *
 * 模型只负责图的内容，不该每次都被要求记得写 locale；候选里已经有显式
 * locale 的保持原样。返回是否改动过文件。
 */
export function applyLocale(path: string, locale = DEFAULT_LOCALE): boolean {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  const head = raw.replace(/^\s+/, "");
  if (head.startsWith("{") || head.startsWith("[")) {
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      return false; // 交给 validate 报具体语法错误
    }
    if (!isDict(obj)) return false;
    let meta = obj["meta"];
    if (!isDict(meta)) {
      meta = {};
      obj["meta"] = meta;
    }
    if (String((meta as Dict)["locale"] ?? "").trim()) return false;
    (meta as Dict)["locale"] = locale;
    try {
      writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
    } catch {
      return false;
    }
    return true;
  }

  // explainer 的 Markdown 候选：@meta 是「键=值」指令，可以和其他参数写在同一行
  const m = /^(@meta\b[^\n]*)$/m.exec(raw);
  let text: string;
  if (m && m.index !== undefined) {
    if (/\blocale\s*=/.test(m[1]!)) return false;
    const at = m.index;
    text = raw.slice(0, at) + (m[1]!.replace(/\s+$/, "") + " locale=" + locale)
      + raw.slice(at + m[1]!.length);
  } else {
    // 有标题插在标题下一行，没有标题就放最前面；@meta 本身是独立指令行
    const lines = raw.split("\n");
    const at = lines.length && (lines[0] ?? "").startsWith("# ") ? 1 : 0;
    lines.splice(at, 0, "@meta locale=" + locale);
    text = lines.join("\n");
  }
  try {
    writeFileSync(path, text, "utf8");
  } catch {
    return false;
  }
  return true;
}

/** 返回某图型的 schema + 一份官方示例，供模型照形状写候选。 */
export function schemaText(kind: unknown, withExample = true): string {
  const k = String(kind ?? "").trim().toLowerCase();
  if (!(DIAGRAM_TYPES as readonly string[]).includes(k)) {
    return `❌ 不支持的图型：${k || "空"}（可用：${DIAGRAM_TYPES.join("、")}）`;
  }
  let budget = MAX_SCHEMA_CHARS;
  const parts: string[] = [];
  for (const name of ["common.schema.json", `${k}.schema.json`]) {
    const body = readText(resolve(SKILL_DIR, "schemas", name), budget);
    if (!body) return `❌ vendor/archify 缺少 schema：${name}`;
    parts.push(`### ${name}\n${body}`);
    budget -= body.length;
  }
  const head = [`【Archify schema】${k} · v${version() || "?"}`];
  head.push("图内文字（标题 / 节点 / 分组 / 说明）默认用中文；只有用户明确要求其他语言时才改。"
    + "示例里的英文文案只用于理解结构，不要照抄。");
  head.push(`meta.locale 可以省略：工具会自动补 ${DEFAULT_LOCALE}，Viewer 的按钮 / 图例随之汉化。`);
  if (MARKDOWN_TYPES.has(k)) head.push("候选是 Markdown（.archify.md），不是 JSON。");
  else head.push("候选是 JSON；示例只学形状，节点与事实要来自当前任务。");
  const out = [...head, ...parts];
  if (withExample && budget > 1000) {
    // 官方示例按文件名排序，取第一份放得下的
    const examplesDir = resolve(SKILL_DIR, "examples");
    let names: string[] = [];
    try {
      names = readdirSync(examplesDir);
    } catch {
      names = [];
    }
    for (const name of names.filter((n) => n.endsWith(`.${k}.json`)).sort()) {
      const body = readText(join(examplesDir, name), Math.min(budget, MAX_EXAMPLE_CHARS));
      if (!body) continue;
      out.push(`### 示例 ${name}\n${body}`);
      break;
    }
  }
  return out.join("\n\n");
}

function fmtBytes(n: unknown): string {
  let v = Number(n ?? 0);
  if (!Number.isFinite(v)) v = 0;
  return v < 1024 ? `${v.toFixed(0)} B` : `${(v / 1024.0).toFixed(1)} KB`;
}

function diagnosticsText(rep: Dict): string {
  const rows: string[] = [];
  const diags = Array.isArray(rep["diagnostics"]) ? rep["diagnostics"] as unknown[] : [];
  for (const d of diags.slice(0, 6)) {
    if (!isDict(d)) {
      rows.push(String(d).slice(0, 300));
      continue;
    }
    const code = String(d["code"] ?? "").trim();
    const msg = String(d["message"] ?? "").trim();
    const fixes = (Array.isArray(d["supportedFixes"]) ? d["supportedFixes"] as unknown[] : [])
      .map(String).slice(0, 2);
    let line = (code ? code + "：" : "") + msg.slice(0, 400);
    if (fixes.length) line += "\n  修复：" + fixes.map((f) => f.slice(0, 200)).join("；");
    rows.push(line);
  }
  return rows.slice(0, 6).join("\n");
}

/** 把 finalize 回执压成模型能读的文本 + 验收指标。 */
export function reportText(rep: unknown, outputPath: string, stderr = ""): string {
  const r = isDict(rep) ? rep : {};
  const ok = Boolean(r["ok"]);
  const gates = isDict(r["gates"]) ? r["gates"] : {};
  const passed = GATE_ORDER.filter((k) => gates[k] === "pass").length;
  const artifact = isDict(r["artifact"]) ? r["artifact"] : {};
  const duration = r["durationMs"];
  const lines = [`【Archify】${String(r["type"] ?? "?")} · ${ok ? "通过" : "未通过"}`];
  lines.push("门槛：" + GATE_ORDER.map((k) => {
    const v = gates[k];
    return `${k} ${v === "pass" ? "✓" : (v === "not-run" ? "—" : "✗")}`;
  }).join(" · "));
  if (ok) {
    lines.push(`产物：${String(artifact["path"] || outputPath)} · ${fmtBytes(artifact["bytes"])} · 用时 ${String(duration)} ms`);
    lines.push("自包含 HTML，可直接在浏览器打开；预览时用独立窗口 / iframe（含交互脚本）。");
  } else {
    lines.push(`失败阶段：${String(r["failedStage"] ?? "?")}`);
    const diag = diagnosticsText(r);
    if (diag) lines.push("诊断：\n" + diag);
    const nxt = r["nextAction"];
    if (isDict(nxt) && nxt["constraint"]) {
      lines.push("修复约束：" + String(nxt["constraint"]).slice(0, 300));
    }
    const tail = String(stderr ?? "").trim();
    if (tail && !diag) lines.push("stderr：\n" + tail.slice(-1200));
    else if (tail && diag.includes("internal/unclassified")) {
      // 渲染器内部崩溃时上游不回结构化原因，stderr 是唯一线索
      lines.push("stderr：\n" + tail.slice(-800));
    }
  }
  const rec = r["visualReviewRecommendation"];
  if (ok && isDict(rec) && rec["hints"]) {
    const hints = (Array.isArray(rec["hints"]) ? rec["hints"] as unknown[] : [])
      .map(String).slice(0, 2).join("；");
    lines.push("布局提示：" + hints.slice(0, 400));
  }
  const upd = r["update"];
  if (isDict(upd) && upd["noticeRequired"] && upd["noticeText"]) {
    lines.push("更新提示：" + String(upd["noticeText"]).slice(0, 300));
  }
  const metrics = {
    ok: ok ? 1 : 0,
    gates_passed: passed,
    artifact_bytes: Math.trunc(Number(artifact["bytes"] ?? 0) || 0),
    duration_ms: Math.trunc(Number(duration ?? 0) || 0),
  };
  lines.push("__ARCHIFY_METRICS__ " + JSON.stringify(metrics));
  return lines.join("\n");
}

/** 跑一次完整 finalize；返回 (给模型看的文本, 回执 dict)。 */
export async function finalize(
  kind: unknown, candidatePath: string, outputPath: string, sandbox: string,
  quality = "showcase", repoRoot = "", timeout = DEFAULT_TIMEOUT,
): Promise<[string, Dict]> {
  const [ok, why] = available();
  if (!ok) return ["❌ " + why, {}];
  const k = String(kind ?? "").trim().toLowerCase();
  if (!(DIAGRAM_TYPES as readonly string[]).includes(k)) {
    return [`❌ 不支持的图型：${k || "空"}（可用：${DIAGRAM_TYPES.join("、")}）`, {}];
  }
  if (!isFile(candidatePath)) return [`❌ 候选文件不存在：${candidatePath}`, {}];
  let size = 0;
  try {
    size = statSync(candidatePath).size;
  } catch (e) {
    return [`❌ 读候选文件失败：${(e as Error).message}`, {}];
  }
  if (size > MAX_CANDIDATE) {
    return [`❌ 候选文件太大（${(size / 1048576.0).toFixed(1)} MB），上限 ${MAX_CANDIDATE >> 20} MB。`, {}];
  }
  // 汉化 Viewer：候选没写 meta.locale 时补 zh-CN；写失败也不阻断出图
  try {
    applyLocale(candidatePath);
  } catch {
    /* ignore */
  }
  const q = String(quality ?? "").trim().toLowerCase() === "standard" ? "standard" : "showcase";
  let t = Math.trunc(Number(timeout) || DEFAULT_TIMEOUT);
  if (!Number.isFinite(t)) t = DEFAULT_TIMEOUT;
  t = Math.max(10, Math.min(MAX_TIMEOUT, t));
  const args = ["finalize", k, candidatePath, outputPath, "--json", "--quality", q];
  if (repoRoot) args.push("--repo-root", repoRoot);

  let rep: Dict | null = null;
  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await runAsync(args, sandbox, t);
    lastErr = res.stderr;
    rep = jsonReceipt(res.stdout);
    if (rep === null) {
      const tail = (res.stdout || res.stderr || "").trim().slice(-1500);
      return [`❌ Archify 没有返回 JSON 回执（exit=${String(res.code)}）。\n${tail}`, {}];
    }
    if (rep["ok"]) break;
    // 渲染器偶发内部崩溃（机器忙 / 浏览器进程残留时出现过）：只重试这一类
    const codes = (Array.isArray(rep["diagnostics"]) ? rep["diagnostics"] as unknown[] : [])
      .filter(isDict).map((d) => String(d["code"] ?? ""));
    if (attempt === 0 && codes.includes("internal/unclassified")) {
      await new Promise((r) => setTimeout(r, 600));
      continue;
    }
    break;
  }
  return [reportText(rep, outputPath, lastErr), rep ?? {}];
}

export async function doctor(): Promise<string> {
  const [ok, why] = available();
  if (!ok) return "❌ " + why;
  const res = await runAsync(["doctor"], SKILL_DIR, 120);
  const body = (res.stdout || res.stderr || "").trim();
  return body ? body.slice(-3000) : `❌ doctor 没有输出（exit=${String(res.code)}）`;
}

function stampNow(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 没给 output 时的默认位置：沙箱内 .archify/<type>-<时间>/<type>.html。 */
export function defaultOutput(kind: unknown, sandbox: string): string {
  const stamp = stampNow();
  const safe = String(kind || "diagram").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 30);
  return join(sandbox, ".archify", `${safe}-${stamp}`, `${safe}.html`);
}

function safeSid(sid: unknown): string {
  return String(sid || "anon").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60) || "anon";
}

/**
 * 非 Agent 模式的落盘目录：data/archify/<sid>/。
 *
 * 没开 Agent / 没选沙箱时也能画图：候选、产物、CLI 的工作目录都放这里，
 * 不进用户的沙箱，也不需要写入审批。
 */
export function workspaceRoot(sid: unknown): string {
  const safe = safeSid(sid);
  const root = resolve(DATA_DIR, "archify", safe);
  mkdirSync(root, { recursive: true });
  return root;
}

// 产物在对话里用 iframe 内嵌：iframe 不能跨文档量高度，注入一段脚本
// 把自身 scrollHeight postMessage 给父窗口，前端据此调高度。
export const HEIGHT_JS = Buffer.from(`<script>
(function () {
  if (window.parent === window) return;
  function send() {
    try {
      var d = document.documentElement, b = document.body;
      var h = Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0);
      parent.postMessage({ __gmDiagram: 1, height: h }, '*');
    } catch (e) {}
  }
  window.addEventListener('load', send);
  setTimeout(send, 400);
  setTimeout(send, 1500);
  if (window.ResizeObserver && document.body) {
    new ResizeObserver(send).observe(document.body);
  }
})();
</script>`, "utf8");

/** 读一份产物 HTML（只允许 data/archify/<sid>/ 内），并注入高度上报脚本。 */
export function readForView(sid: unknown, rel: unknown): Buffer | null {
  const safe = safeSid(sid);
  const root = resolve(DATA_DIR, "archify", safe);
  const p = resolve(root, String(rel ?? "").replace(/\//g, sep));
  if (!p.startsWith(root + sep) || !isFile(p)) return null;
  let raw: Buffer;
  try {
    raw = readFileSync(p);
  } catch {
    return null;
  }
  const idx = raw.lastIndexOf("</body>");
  if (idx >= 0) return Buffer.concat([raw.subarray(0, idx), HEIGHT_JS, raw.subarray(idx)]);
  return Buffer.concat([raw, HEIGHT_JS]);
}

/** 对话里内嵌用的地址（不带 X-Auth-Token，靠随机会话 id 当凭证，仅本机可访问）。 */
export function viewUrl(sid: unknown, rel: unknown): string {
  const safe = safeSid(sid);
  const slug = String(rel ?? "").replace(/\\/g, "/")
    .split("/").map((s) => encodeURIComponent(s)).join("/");
  return `/archify/${safe}/${slug}`;
}

/** 把模型内联给的候选写到沙箱内，返回候选文件绝对路径。 */
export function prepareInline(kind: unknown, text: unknown, sandbox: string): string {
  const stamp = stampNow();
  const safe = String(kind || "diagram").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 30);
  const folder = join(sandbox, ".archify", `${safe}-${stamp}`);
  mkdirSync(folder, { recursive: true });
  const ext = MARKDOWN_TYPES.has(String(kind ?? "").trim().toLowerCase()) ? ".archify.md" : ".json";
  const path = join(folder, "candidate" + ext);
  writeFileSync(path, String(text ?? ""), "utf8");
  return path;
}

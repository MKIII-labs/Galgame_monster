/**
 * 研究台账：把「来源 / 缺口 / 结论」从上下文搬到磁盘（对齐 app/research.py）。
 *
 * 为什么需要它
 * ------------
 * 1. 主循环会把较早的工具结果压成 100 字占位，只保留最近 2 条 ——
 *    多轮检索的证据第二轮就看不见了，等于白搜；
 * 2. 没有「还缺什么」的账本，模型缺少继续检索的硬信号，容易一轮就收尾；
 * 3. 每次 web_search 的编号都从 [1] 开始，跨调用冲突，引用无法核验。
 *
 * 设计
 * ----
 * - 每个会话一份 data/research/<sid>.json，跨轮、跨重启保留；
 * - 主上下文只放「未解决缺口 + 最近来源」的短摘要（contextBlock），
 *   详细内容留在磁盘，需要时由模型用 research_note / web_search 再取；
 * - 模型通过 research_note 工具显式登记缺口与结论；
 *   web_search 的结果由主循环自动登记来源（编号全局递增、按 URL 去重）。
 *
 * 参数为 0 一律表示「不限 / 关闭」，与项目其它配置保持一致。
 * 单线程运行，无需 Python 版里的 threading.Lock；每次写操作仍立刻落盘。
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR, readJson, writeJson } from "@gm/shared";
import { clipText } from "./textclip.ts";

type Dict = Record<string, unknown>;

export const MAX_SOURCES = 200; // 来源「详情」保留条数（编号索引不设上限，旧 [n] 始终可解析）
export const MAX_GAPS = 80;
export const MAX_CLAIMS = 80;

/** 去重时忽略的跟踪参数：同一页带不同 utm / 广告参数只登记一次。 */
const TRACKING_PARAMS = new Set([
  "fbclid", "gclid", "dclid", "msclkid", "yclid", "spm", "scm", "mc_cid", "mc_eid",
  "igshid", "ref", "ref_src", "zlfid", "_ga", "_gl", "ved", "ei", "usg",
]);

/**
 * 来源去重用的规范化 URL：小写 host、去 fragment、去跟踪参数、参数排序、去尾部斜杠。
 * 解析失败时原样返回（宁可不去重，也不要丢掉来源）。
 */
export function canonicalUrl(raw: unknown): string {
  const s = str(raw).trim();
  if (!s) return "";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return s;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return s;
  u.protocol = u.protocol.toLowerCase();
  u.hostname = u.hostname.toLowerCase();
  u.hash = "";
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams) {
    const low = k.toLowerCase();
    if (low.startsWith("utm_") || low.startsWith("_omin") || TRACKING_PARAMS.has(low)) continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const qs = new URLSearchParams(pairs).toString();
  u.search = qs ? "?" + qs : "";
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  return u.toString();
}

// 任务是不是「复刻 / 还原 / 从零实现」类：这类任务的知识缺口在外部，必须先研究。
const RESEARCH_RE = /还原|复刻|复现|重制|重建|从零(?:实现|写|做|搭)|仿照|仿制|照搬|一模一样|复刻版|clone|replicate|reimplement/i;

const CITE_RE = /\[(\d{1,3})\]/g;
// 只审计「有辨识度」的数字：千分位 / 小数 / 3 位以上整数；
// 单字数字太容易误报（序号、列表、年份片段），不纳入。
const NUM_RE = /(?<![\w.])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\d{3,})(?:\s*(?:%|％))?/g;
const CLAIM_SPLIT_RE = /(?<=[。！？!?；;])\s*|\n+/;
const IDENT_RE = /`([^`]{2,40})`/g;

export interface Evidence {
  quote: string;
  line_start: number;
  line_end: number;
}

export interface Source {
  n: number;
  url: string;
  title: string;
  site: string;
  snippet: string;
  published_at: string;
  evidence: Evidence[];
  query: string;
}

export interface Gap {
  id: string;
  q: string;
  open: boolean;
}

export interface Claim {
  id: string;
  text: string;
  sources: number[];
}

export interface UnsupportedClaim {
  n: number;
  claim: string;
  missing: string[];
}

export interface AuditResult {
  bad: number[];
  unsupported: UnsupportedClaim[];
}

export interface ClaimEvidence {
  i: number;
  n: number;
  claim: string;
  evidence: string;
}

export interface Stats {
  searches: number;
  sources: number;
  gaps: number;
  claims: number;
}

function isDict(v: unknown): v is Dict {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v === null || v === undefined ? [] : [v];
}

/** 对齐 Python int()：数字截断、整数字符串可转，其余回落默认值。 */
function toInt(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === "") return fallback;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : fallback;
  if (typeof v === "boolean") return v ? 1 : 0;
  const s = String(v).trim();
  if (!/^[+-]?\d+$/.test(s)) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

/** 用户这次要做的，是不是「照着某个已有系统重建」类任务。 */
export function isResearchTask(text: unknown): boolean {
  return RESEARCH_RE.test(str(text));
}

function safeSid(sid: unknown): string {
  return str(sid).replace(/[^A-Za-z0-9_-]/g, "") || "default";
}

/** 单个会话的研究台账。所有写操作都会立刻落盘（文件很小）。 */
export class Ledger {
  readonly sid: string;
  /**
   * 来源详情（最近 MAX_SOURCES 条）：给上下文摘要 / 引用审计用。
   * 旧的详情会被淘汰，但编号索引永久保留，旧的 [n] 依然能解析。
   */
  sources: Source[] = [];
  /** 全部来源的编号索引：canonical URL → n。 */
  index: Record<string, number> = {};
  /** 下一个可用编号：详情淘汰后编号不回退、不复用。 */
  nextN = 1;
  gaps: Gap[] = []; // [{id, q, open}]
  claims: Claim[] = []; // [{id, text, sources:[n]}]
  searches = 0; // web_search 调用次数
  /** 测试 / 多实例时覆盖数据目录；不传则用 @gm/shared 的 DATA_DIR。 */
  private readonly dataDir?: string;

  constructor(sid: unknown, dataDir?: string) {
    this.sid = safeSid(sid);
    this.dataDir = dataDir;
    this.load();
  }

  // ------------------------------------------------------------ 存储

  private path(): string {
    return join(this.dataDir ?? DATA_DIR, "research", this.sid + ".json");
  }

  private load(): void {
    const d = readJson<Dict>(this.path(), {});
    if (!isDict(d)) return;
    const copy = (v: unknown): Dict[] =>
      (Array.isArray(v) ? v.filter(isDict) : []).map((x) => ({ ...x }));
    this.sources = copy(d["sources"]) as unknown as Source[];
    this.gaps = copy(d["gaps"]) as unknown as Gap[];
    this.claims = copy(d["claims"]) as unknown as Claim[];
    this.searches = Math.max(0, toInt(d["searches"]));

    this.index = {};
    const rawIndex = isDict(d["index"]) ? d["index"] : {};
    for (const [key, value] of Object.entries(rawIndex)) {
      const n = toInt(value);
      if (n > 0) this.index[key] = n;
    }
    // 旧文件没有 index：从已有的 sources 重建（保持原有编号，含旧的重复链接；
    // canonical 去重只作用于此后新登记的来源，避免旧引用编号被合并掉）
    for (const s of this.sources) {
      const key = str(s.url).trim();
      if (!key) continue;
      const n = toInt(s.n);
      if (n > 0 && this.index[key] === undefined) this.index[key] = n;
    }
    // 详情超过上限（旧文件 / 手工改过）只留最近的一批
    if (this.sources.length > MAX_SOURCES) this.sources = this.sources.slice(-MAX_SOURCES);

    this.nextN = Math.max(1, toInt(d["nextN"]));
    for (const s of this.sources) this.nextN = Math.max(this.nextN, toInt(s.n) + 1);
    for (const n of Object.values(this.index)) this.nextN = Math.max(this.nextN, n + 1);
  }

  private save(): void {
    try {
      const p = this.path();
      mkdirSync(dirname(p), { recursive: true });
      writeJson(p, {
        sources: this.sources,
        index: this.index,
        nextN: this.nextN,
        gaps: this.gaps,
        claims: this.claims,
        searches: this.searches,
      });
    } catch {
      /* 台账写失败不影响主流程 */
    }
  }

  // ------------------------------------------------------------ 写入

  /**
   * 登记一批检索结果，返回 [(编号, 结果)]；同一 URL 只登记一次。
   *
   * 返回的是**全部**命中（含之前登记过的），这样同一批结果里的编号始终全局一致；
   * 重复 URL 复用旧编号，不会再从 1 开始。台账满额（详情达上限）后仍会给新
   * 来源分配编号并返回条目，只是旧详情按插入顺序淘汰——不再静默丢结果。
   */
  addSources(hits: unknown, query = ""): Array<[number, unknown]> {
    const out: Array<[number, unknown]> = [];
    for (const raw of asList(hits)) {
      const it = isDict(raw) ? raw : {};
      const rawUrl = str(it["url"]).trim();
      if (!rawUrl) continue;
      const key = canonicalUrl(rawUrl);
      if (!key) continue;
      let n = this.index[key];
      if (n === undefined) {
        n = this.nextN;
        this.nextN += 1;
        this.index[key] = n;
        const ev: Evidence[] = [];
        for (const x of asList(it["evidence"]).slice(0, 4)) {
          if (!isDict(x)) continue;
          const quote = str(x["quote"]).trim();
          if (!quote) continue;
          ev.push({
            quote: quote.slice(0, 600),
            line_start: toInt(x["line_start"]),
            line_end: toInt(x["line_end"]),
          });
        }
        this.sources.push({
          n,
          url: rawUrl,
          title: str(it["title"]),
          site: str(it["site"]),
          snippet: str(it["snippet"]).slice(0, 300),
          published_at: str(it["published_at"]).slice(0, 40),
          evidence: ev,
          query: str(query).slice(0, 120),
        });
        if (this.sources.length > MAX_SOURCES) {
          this.sources = this.sources.slice(-MAX_SOURCES);
        }
      }
      out.push([n, raw]);
    }
    if (out.length) this.searches += 1;
    this.save();
    return out;
  }

  addGaps(items: unknown): string[] {
    const added: string[] = [];
    for (const raw of asList(items)) {
      const q = str(raw).trim();
      if (!q || this.gaps.length >= MAX_GAPS) continue;
      if (this.gaps.some((g) => g.q === q)) continue;
      const gid = "g" + (this.gaps.length + 1);
      this.gaps.push({ id: gid, q: q.slice(0, 300), open: true });
      added.push(gid);
    }
    if (added.length) this.save();
    return added;
  }

  closeGaps(ids: unknown): string[] {
    const done: string[] = [];
    const want = new Set(asList(ids).map((x) => str(x).trim()).filter(Boolean));
    for (const g of this.gaps) {
      if (want.has(g.id) && g.open !== false) {
        g.open = false;
        done.push(g.id);
      }
    }
    if (done.length) this.save();
    return done;
  }

  addClaims(items: unknown): string[] {
    const added: string[] = [];
    for (const c of asList(items)) {
      let text: string;
      let srcs: unknown;
      if (isDict(c)) {
        text = str(c["text"]).trim();
        srcs = c["sources"] ?? [];
      } else {
        text = str(c).trim();
        srcs = [];
      }
      if (!text || this.claims.length >= MAX_CLAIMS) continue;
      const nums: number[] = [];
      for (const s of Array.isArray(srcs) ? srcs : [srcs]) {
        const n = toInt(s, Number.NaN);
        if (Number.isFinite(n)) nums.push(n);
      }
      const cid = "c" + (this.claims.length + 1);
      this.claims.push({ id: cid, text: text.slice(0, 400), sources: nums.slice(0, 8) });
      added.push(cid);
    }
    if (added.length) this.save();
    return added;
  }

  clear(): void {
    this.sources = [];
    this.index = {};
    this.nextN = 1;
    this.gaps = [];
    this.claims = [];
    this.searches = 0;
    this.save();
  }

  // ------------------------------------------------------------ 读取

  openGaps(): Gap[] {
    return this.gaps.filter((g) => g.open !== false);
  }

  stats(): Stats {
    return {
      searches: this.searches,
      // 来源总数按编号索引算：详情被淘汰的旧来源仍然算「已登记」
      sources: Object.keys(this.index).length,
      gaps: this.openGaps().length,
      claims: this.claims.length,
    };
  }

  /** 正文里引用了不存在的来源编号 → 返回这些编号（升序）。 */
  badCitations(text: unknown): number[] {
    if (!Object.keys(this.index).length) return [];
    const have = new Set(Object.values(this.index));
    const bad = new Set<number>();
    for (const m of str(text).matchAll(CITE_RE)) {
      const n = toInt(m[1]);
      if (n >= 1 && !have.has(n)) bad.add(n);
    }
    return [...bad].sort((a, b) => a - b);
  }

  private evidenceByN(): Map<number, string> {
    const out = new Map<number, string>();
    for (const s of this.sources) {
      const quotes: string[] = [];
      for (const e of s.evidence ?? []) {
        if (e && e.quote) quotes.push(str(e.quote));
      }
      out.set(toInt(s.n), quotes.join("\n"));
    }
    return out;
  }

  /**
   * 校验正文里的引用：编号是否存在 + 数字是否真的出现在被引来源原文里。
   *
   * 返回 {bad: [不存在的编号], unsupported: [{n, claim, missing}]}。
   * 只审计有辨识度的数字（小数 / 千分位 / 3 位以上整数），减少误报；
   * 来源没有存逐字证据时跳过数字审计（snippet 太短，容易误报）。
   */
  auditCitations(text: unknown): AuditResult {
    const body = str(text);
    const bad = this.badCitations(body);
    if (!this.sources.length) return { bad, unsupported: [] };
    const evByN = this.evidenceByN();
    const unsupported: UnsupportedClaim[] = [];
    for (const raw of body.split(CLAIM_SPLIT_RE)) {
      const claim = raw.trim();
      if (!claim) continue;
      const cited: number[] = [];
      for (const m of claim.matchAll(CITE_RE)) {
        const n = toInt(m[1]);
        if (evByN.has(n)) cited.push(n);
      }
      if (!cited.length) continue;
      const srcText = cited.map((n) => evByN.get(n) ?? "").join("\n");
      if (!srcText.trim()) continue;
      const normSrc = srcText.replace(/,/g, "");
      const missing: string[] = [];
      for (const m of claim.matchAll(NUM_RE)) {
        const val = (m[1] ?? "").replace(/,/g, "");
        if (!val || normSrc.includes(val)) continue;
        missing.push(m[0].trim());
      }
      // 反引号里的标识符 / 代码（`pip install x`、`v1.2.3`）也要求出现在原文里
      for (const m of claim.matchAll(IDENT_RE)) {
        const term = (m[1] ?? "").trim();
        if (!term || !/[A-Za-z0-9]/.test(term)) continue;
        if (!srcText.includes(term)) missing.push("`" + term + "`");
      }
      if (missing.length) {
        unsupported.push({
          n: cited[0],
          claim: claim.slice(0, 200),
          missing: [...new Set(missing)].slice(0, 4),
        });
      }
    }
    return { bad, unsupported: unsupported.slice(0, 5) };
  }

  /** 给 NLI 校验用的 claim + 引用证据对；只取有引用且有逐字证据的句子。 */
  claimEvidence(text: unknown, limit: unknown = 5): ClaimEvidence[] {
    const evByN = this.evidenceByN();
    const out: ClaimEvidence[] = [];
    const cap = Math.max(1, toInt(limit, 5) || 5);
    for (const raw of str(text).split(CLAIM_SPLIT_RE)) {
      const claim = raw.trim();
      if (!claim) continue;
      const cited = [...claim.matchAll(CITE_RE)]
        .map((m) => toInt(m[1]))
        .filter((n) => evByN.has(n));
      if (!cited.length) continue;
      const ev = evByN.get(cited[0]) ?? "";
      if (!ev.trim()) continue;
      out.push({ i: out.length + 1, n: cited[0], claim: claim.slice(0, 300), evidence: ev.slice(0, 800) });
      if (out.length >= cap) break;
    }
    return out;
  }

  /** 给系统提示的短摘要；没有内容时返回空串（不污染上下文）。 */
  contextBlock(maxSources = 6, maxGaps = 6): string {
    if (!Object.keys(this.index).length && !this.gaps.length) return "";
    const st = this.stats();
    const lines = [
      "## 研究台账（跨轮保留，不随工具结果被裁掉）",
      `已检索 ${st.searches} 次 · 来源 ${st.sources} 条 · 未解决缺口 ${st.gaps} 条`,
    ];
    const gaps = this.openGaps().slice(0, maxGaps);
    if (gaps.length) lines.push("未解决缺口：" + gaps.map((g) => `${g.id} ${g.q}`).join("；"));
    const recent = this.sources.slice(-maxSources);
    if (recent.length) {
      lines.push("最近来源：");
      for (const s of recent) {
        const snip = clipText(str(s.snippet).trim().split(/\s+/).filter(Boolean).join(" "), 80);
        const site = s.site ? " —— " + str(s.site) : "";
        lines.push(
          `[${toInt(s.n)}] ${str(s.title) || "(无标题)"}${site} —— ${str(s.url)}`
          + (snip ? "\n    摘要：" + snip : ""),
        );
      }
    }
    lines.push("缺口补上后用 research_note(action=\"gap_done\") 关掉；引用只能写台账里已有的编号。");
    return lines.join("\n");
  }

  summary(): string {
    const st = this.stats();
    return `研究台账：检索 ${st.searches} 次 · 来源 ${st.sources} 条 · 未解决缺口 ${st.gaps} 条 · 结论 ${st.claims} 条`;
  }
}

const CACHE = new Map<string, Ledger>();

/** 取（或创建）某会话的台账；同一进程内复用同一个对象。 */
export function get(sid: unknown): Ledger {
  const key = safeSid(sid);
  let obj = CACHE.get(key);
  if (!obj) {
    obj = new Ledger(key);
    CACHE.set(key, obj);
  }
  return obj;
}

/** 清空某个会话的研究台账：新任务 / 清空会话时调用，避免旧来源冒充本轮检索。 */
export function clearLedger(sid: unknown): void {
  try {
    get(sid).clear(); // 走缓存对象，避免同进程里旧台账还在内存里
  } catch {
    /* ignore */
  }
}

function pickList(a: unknown, b: unknown): unknown {
  if (Array.isArray(a) ? a.length > 0 : Boolean(a)) return a;
  if (Array.isArray(b) ? b.length > 0 : Boolean(b)) return b;
  return [];
}

function fmtIds(v: unknown): string {
  const list = asList(v);
  return list.length ? list.map((x) => str(x)).join("、") : "[]";
}

/** 处理 research_note 工具调用，返回 [ok, 给模型看的文本]。 */
export function note(args: unknown, sid: unknown): [boolean, string] {
  const a = isDict(args) ? args : {};
  const action = str(a["action"]).trim().toLowerCase();
  const ledger = get(sid);
  if (action === "" || action === "status") {
    const block = ledger.contextBlock();
    return [true, block || "研究台账还是空的：先用 web_search 检索，或登记缺口。"];
  }
  if (action === "gap_add") {
    const ids = ledger.addGaps(pickList(a["gaps"], a["items"]));
    if (!ids.length) return [false, "没有新增缺口（内容为空或已存在）。"];
    return [true, `已登记缺口：${ids.join("、")}\n${ledger.summary()}`];
  }
  if (action === "gap_done") {
    const done = ledger.closeGaps(a["ids"] ?? []);
    if (!done.length) return [false, `没有匹配的未解决缺口：${fmtIds(a["ids"])}`];
    return [true, `已关闭缺口：${done.join("、")}\n${ledger.summary()}`];
  }
  if (action === "claim_add") {
    const ids = ledger.addClaims(pickList(a["claims"], a["items"]));
    if (!ids.length) return [false, "没有新增结论（内容为空）。"];
    return [true, `已登记结论：${ids.join("、")}\n${ledger.summary()}`];
  }
  if (action === "clear") {
    ledger.clear();
    return [true, "研究台账已清空。"];
  }
  return [false, `未知 action：${action || "（空）"}（可用 gap_add / gap_done / claim_add / status / clear）`];
}

/**
 * 研究台账 / 仓库结构图 / 网页探针的纯函数单测。
 *
 * 只覆盖不依赖模型、不开浏览器、不发网络请求的部分：
 * - research：来源编号 / 去重 / 缺口 / 结论 / 引用核验 / 上下文摘要；
 * - repomap：Python 正则提取与 JS/TS 三类正则；
 * - webprobe：视口参数校验、file:/// URI、探针注入与结果解析、报告格式化。
 *
 * 文件名排在 core.test.ts 之后：core 在模块加载时设置 GM_DATA_DIR。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-ts-util-research-"));
const repoDir = mkdtempSync(join(tmpdir(), "gm-ts-util-repomap-"));
process.env.GM_DATA_DIR = dataDir;

afterAll(() => {
  for (const dir of [dataDir, repoDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const research = await import("../../apps/server/src/domain/research.ts");
const repomap = await import("../../apps/server/src/domain/repomap.ts");
const webprobe = await import("../../apps/server/src/domain/webprobe.ts");

// ---------------------------------------------------------------- research

test("research：isResearchTask 命中复刻 / 还原类任务", () => {
  expect(research.isResearchTask("照着这个网站复刻一个")).toBe(true);
  expect(research.isResearchTask("Replicate the existing UI")).toBe(true);
  expect(research.isResearchTask("写个贪吃蛇小游戏")).toBe(false);
  expect(research.isResearchTask(null)).toBe(false);
});

test("research：来源按 URL 去重、编号全局递增并落盘", () => {
  const ledger = new research.Ledger("src", repoDir);
  const hits = [
    { url: "https://a.test/1", title: "A", site: "a.test", snippet: "摘要甲" },
    { url: " https://a.test/1 ", title: "重复" },
    { url: "   ", title: "无 URL" },
    {
      url: "https://b.test/2", title: "B",
      evidence: [{ quote: "  产量 1,200 吨 ", line_start: "3", line_end: 4 }],
    },
  ];
  const got = ledger.addSources(hits, "首次检索");
  expect(got.map(([n]) => n)).toEqual([1, 1, 2]); // 无 URL 的记录不登记
  expect(ledger.stats()).toMatchObject({ searches: 1, sources: 2 });
  expect(ledger.sources[1].evidence).toEqual([
    { quote: "产量 1,200 吨", line_start: 3, line_end: 4 },
  ]);
  expect(ledger.sources[1].query).toBe("首次检索");

  // 重启（新实例）后仍然读得回来
  const again = new research.Ledger("src", repoDir);
  expect(again.stats()).toMatchObject({ searches: 1, sources: 2 });
  expect(again.sources[1].title).toBe("B");

  // 新 URL 继续 +1，不会从 1 重排
  expect(again.addSources([{ url: "https://c.test/3" }]).map(([n]) => n)).toEqual([3]);
  expect(again.stats().searches).toBe(2);
  expect(again.sources.map((s) => s.n)).toEqual([1, 2, 3]);
});

test("research：详情满 200 条后仍返回条目，编号继续递增且不复用", () => {
  const ledger = new research.Ledger("full", repoDir);
  const batch = Array.from({ length: 205 }, (_, i) => ({
    url: `https://full.test/p${i + 1}`, title: `P${i + 1}`,
  }));
  const got = ledger.addSources(batch);
  expect(got.length).toBe(205);                          // 不再静默丢结果
  expect(got.map(([n]) => n)).toEqual(batch.map((_, i) => i + 1));
  expect(ledger.sources.length).toBe(200);               // 详情只留最近 200 条
  expect(ledger.stats().sources).toBe(205);              // 编号索引仍记全部
  expect(ledger.sources[0].n).toBe(6);                   // 最旧 5 条详情被淘汰

  // 详情已淘汰的旧 URL 仍复用原编号
  expect(ledger.addSources([{ url: "https://full.test/p1" }]).map(([n]) => n)).toEqual([1]);
  // 新 URL 继续递增
  expect(ledger.addSources([{ url: "https://full.test/new" }]).map(([n]) => n)).toEqual([206]);
  // 引用核验按索引判断：旧编号仍合法
  expect(ledger.badCitations("见 [1] [206]，另见 [999]")).toEqual([999]);

  // 重启后编号从 207 继续，不会回到 1
  const again = new research.Ledger("full", repoDir);
  expect(again.addSources([{ url: "https://full.test/new2" }]).map(([n]) => n)).toEqual([207]);
  expect(again.stats().sources).toBe(207);
});

test("research：canonicalUrl 去跟踪参数后去重", () => {
  expect(research.canonicalUrl("https://Shop.test/item/?utm_source=x&fbclid=1#buy"))
    .toBe("https://shop.test/item");
  const ledger = new research.Ledger("canon", repoDir);
  const got = ledger.addSources([
    { url: "https://Shop.test/item/?utm_source=x&color=red#buy" },
    { url: "https://shop.test/item?color=red" },
    { url: "https://shop.test/item?color=blue" },
  ]);
  expect(got.map(([n]) => n)).toEqual([1, 1, 2]);
});

test("research：缺口与结论去重、关闭后不再计入未解决", () => {
  const ledger = new research.Ledger("meta", repoDir);
  expect(ledger.addGaps(["缺口甲", "缺口甲", "  ", "缺口乙"])).toEqual(["g1", "g2"]);
  expect(ledger.closeGaps(["g1", "g9"])).toEqual(["g1"]);
  expect(ledger.openGaps().map((g) => g.id)).toEqual(["g2"]);

  expect(ledger.addClaims([
    { text: "结论一", sources: [1, "2", "x", 3] },
    "结论二",
    { text: "   " },
  ])).toEqual(["c1", "c2"]);
  expect(ledger.claims[0].sources).toEqual([1, 2, 3]);
  expect(ledger.summary()).toBe("研究台账：检索 0 次 · 来源 0 条 · 未解决缺口 1 条 · 结论 2 条");
});

test("research：引用编号核验 + 数字 / 标识符证据审计", () => {
  const ledger = new research.Ledger("cite", repoDir);
  ledger.addSources([
    { url: "https://a.test/1", title: "A" },
    {
      url: "https://b.test/2", title: "B",
      evidence: [{ quote: "产量 1,200 吨", line_start: 1, line_end: 1 }],
    },
  ]);

  expect(ledger.badCitations("见 [2]，另见 [9]")).toEqual([9]);
  expect(ledger.badCitations("没有引用")).toEqual([]);

  const audit = ledger.auditCitations("产量 1,200 吨 [2]，同比 42.5% [2]。");
  expect(audit.bad).toEqual([]);
  expect(audit.unsupported).toHaveLength(1);
  expect(audit.unsupported[0].n).toBe(2);
  expect(audit.unsupported[0].missing).toContain("42.5%");
  expect(audit.unsupported[0].missing).not.toContain("1,200");

  const ident = ledger.auditCitations("先执行 `npm install` 再继续 [2]。");
  expect(ident.unsupported[0].missing).toContain("`npm install`");

  const pairs = ledger.claimEvidence("产量 1,200 吨 [2]。");
  expect(pairs).toHaveLength(1);
  expect(pairs[0]).toMatchObject({ i: 1, n: 2 });
  expect(pairs[0].evidence).toContain("产量 1,200 吨");
});

test("research：contextBlock 摘要与空台账 / 损坏文件回退", () => {
  const ledger = new research.Ledger("ctx", repoDir);
  expect(ledger.contextBlock()).toBe("");

  ledger.addSources([
    { url: "https://a.test/1", title: "A", site: "a.test", snippet: "第一行\n第二行" },
    { url: "https://b.test/2", title: "" },
  ]);
  ledger.addGaps(["还缺版本号"]);
  const block = ledger.contextBlock();
  expect(block).toContain("## 研究台账");
  expect(block).toContain("已检索 1 次 · 来源 2 条 · 未解决缺口 1 条");
  expect(block).toContain("未解决缺口：g1 还缺版本号");
  expect(block).toContain("[2] (无标题) —— https://b.test/2");
  expect(block).toContain("摘要：第一行 第二行");

  mkdirSync(join(repoDir, "research"), { recursive: true });
  writeFileSync(join(repoDir, "research", "broken.json"), "{not json", "utf8");
  expect(new research.Ledger("broken", repoDir).stats()).toEqual({
    searches: 0, sources: 0, gaps: 0, claims: 0,
  });
});

// ---------------------------------------------------------------- repomap

test("repomap：Python 顶层 def / class 与类内方法（正则 + 缩进近似）", () => {
  const pyPath = join(repoDir, "sample.py");
  const py = [
    "import os",
    "",
    "def top(a, b=1, *args, k, **kw):",
    "    return a",
    "",
    "class Widget(Base):",
    '    """doc"""',
    "    def __init__(self, name: str, *rest):",
    "        self.name = name",
    "    def run(self, cls, timeout=3):",
    "        return timeout",
    "    class Inner:",
    "        def hidden(self):",
    "            pass",
    "",
    "async def later(x):",
    "    pass",
  ].join("\n");
  writeFileSync(pyPath, py, "utf8");

  const syms = repomap.symbolsOf(pyPath);
  expect(syms.map((s) => [s.line, s.kind, s.name])).toEqual([
    [3, "def", "top(a, b, *args, k, **kw)"],
    [6, "class", "Widget"],
    [8, "  def", "__init__(name, *rest)"],
    [10, "  def", "run(timeout)"],
    [16, "def", "later(x)"],
  ]);
  // 未迁移 ast，精度下降 → 统一标 low
  expect(syms.every((s) => s.confidence === "low")).toBe(true);
});

test("repomap：JS / TS 三类正则（function / 箭头函数赋值 / class）", () => {
  const tsPath = join(repoDir, "sample.ts");
  writeFileSync(tsPath, [
    "export function foo(a: number) {}",
    "export const bar = (x) => x;",
    "export class Baz {}",
    "const shadowed = async (y) => y;",
  ].join("\n"), "utf8");

  const syms = repomap.symbolsOf(tsPath);
  expect(syms.map((s) => [s.line, s.kind, s.name])).toEqual([
    [1, "function", "foo"],
    [2, "function", "bar"],
    [3, "class", "Baz"],
    [4, "function", "shadowed"],
  ]);
  expect(syms.some((s) => s.confidence !== undefined)).toBe(false);
  expect(repomap.outline(tsPath)).toContain("    1  function foo");
});

test("repomap：非代码文件不产生符号，大纲返回空串", () => {
  const txtPath = join(repoDir, "note.txt");
  writeFileSync(txtPath, "hello", "utf8");
  expect(repomap.symbolsOf(txtPath)).toEqual([]);
  expect(repomap.outline(txtPath)).toBe("");
  expect(repomap.outline(join(repoDir, "missing.py"))).toBe("");
});

test("repomap：超大目录有界扫描，不会同步遍历全部文件", () => {
  const huge = mkdtempSync(join(tmpdir(), "gm-ts-util-repomap-huge-"));
  try {
    writeFileSync(join(huge, "root.js"), "function rootFn() {}\n", "utf8");
    const bigDir = join(huge, "huge");
    mkdirSync(bigDir);
    for (let i = 0; i < 2050; i += 1) {
      writeFileSync(join(bigDir, `f${String(i).padStart(5, "0")}.js`), `function f${i}() {}\n`, "utf8");
    }
    const t0 = Date.now();
    const out = repomap.build(huge);
    expect(Date.now() - t0).toBeLessThan(10000);
    expect(out.split("\n")[0]).toContain("仅扫描了前 2000 个代码文件");
    expect(out).toContain("root.js");
  } finally {
    try {
      rmSync(huge, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------- webprobe

test("webprobe：视口参数校验与夹取", () => {
  expect(webprobe.parseViewport("1280x800")).toEqual([1280, 800]);
  expect(webprobe.parseViewport("1280,800")).toEqual([1280, 800]);
  expect(webprobe.parseViewport("1000，700")).toEqual([1000, 700]);
  expect(webprobe.parseViewport("100x100")).toEqual([320, 240]);
  expect(webprobe.parseViewport("9999*9999")).toEqual([2560, 1600]);
  expect(webprobe.parseViewport(null)).toEqual([1280, 800]);
  expect(webprobe.parseViewport("bad")).toEqual([1280, 800]);
});

test("webprobe：目录转 file:/// URI（转义空格与反斜杠）", () => {
  const dir = join(tmpdir(), "probe dir");
  const uri = webprobe.dirUri(dir);
  expect(uri.startsWith("file:///")).toBe(true);
  expect(uri).toContain("probe%20dir");
  expect(uri).not.toContain("\\");
});

test("webprobe：探针注入到 head / body 末尾", () => {
  const dir = join(tmpdir(), "probe");
  const html = "<html><head><title>x</title></head><body><p>hi</p></body></html>";
  const out = webprobe.injectProbe(html, dir);
  expect(out).toContain(`<base href="${webprobe.dirUri(dir)}/">`);
  expect(out).toContain('<meta charset="utf-8">');
  expect(out).toContain("__galProbe");
  expect(out.indexOf("__galProbe")).toBeLessThan(out.indexOf("</head>"));
  expect(out.lastIndexOf("</script>")).toBeLessThan(out.lastIndexOf("</body>"));

  const withMeta = webprobe.injectProbe(
    '<html><head><meta charset="gbk"></head><body></body></html>', dir,
  );
  expect(withMeta.match(/charset/gi) ?? []).toHaveLength(1);

  const noHead = webprobe.injectProbe("<body>x</body>", dir);
  expect(noHead.startsWith("<head>")).toBe(true);
  expect(noHead.lastIndexOf("</script>")).toBeLessThan(noHead.lastIndexOf("</body>"));
});

test("webprobe：探针结果解析取最后一个 pre 并反转义", () => {
  expect(webprobe.extractProbe('<pre id="__probe">{"a":1}</pre>')).toEqual({ a: 1 });
  expect(webprobe.extractProbe('<pre id="__probe">{"a":"&lt;x&gt;"}</pre>')).toEqual({ a: "<x>" });
  expect(webprobe.extractProbe(
    '<pre id="__probe">{"a":1}</pre><pre id="__probe">{"a":2}</pre>',
  )).toEqual({ a: 2 });
  expect(webprobe.extractProbe('<pre id="__probe">{bad</pre>')).toBeNull();
  expect(webprobe.extractProbe("")).toBeNull();
});

test("webprobe：formatReport 汇总日志 / 问题 / 元素上限", () => {
  const report = webprobe.formatReport({
    counts: { elements: 10, scrollHeight: 900 },
    logs: ["error: boom"],
    issues: [{ k: "溢出首屏", v: ["div#a 右/下 1300/900"] }],
  }, "page.html", [1280, 800]);
  expect(report).toContain("【渲染自检】page.html · 视口 1280×800 · DOM 10 节点 · 文档高 900px");
  expect(report).toContain("运行时 / 控制台（1 条，最多列 10）：");
  expect(report).toContain("  - error: boom");
  expect(report).toContain("溢出首屏（1）：");
  expect(report).toContain("提示：");

  const clean = webprobe.formatReport({}, "a.html", [1280, 800]);
  expect(clean).toContain("运行时错误：无");
  expect(clean).toContain("布局：未发现溢出 / 遮挡 / 字号 / 对比度 / 点击区问题");
});

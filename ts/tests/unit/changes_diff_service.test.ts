/**
 * Phase 1B DiffService 黄金样本（≥30 组）：
 * hunk / word-level / ignoreWhitespace / ignoreEol / 编码 / 二进制 / 大小分级 / 缓存。
 */
import { expect, test } from "bun:test";
import iconv from "iconv-lite";
import {
  analyzeBuffers, buildDocumentFromBuffers, buildTextDocument, diffCacheClear, diffCacheGet,
  diffCacheSet, diffCacheStats, languageOf, legacyDiff, wordSegments,
  HUNK_MAX_BYTES, HUNK_MAX_LINES, MONACO_MAX_BYTES, type DiffDocument, type DiffOptions,
} from "../../apps/server/src/domain/changes/diffService.ts";

function doc(oldText: string, newText: string, options: DiffOptions = {}): DiffDocument {
  return buildTextDocument({ oldText, newText, path: options.path ?? "f.txt", options });
}

/** 黄金样本表：每条独立断言，覆盖编码/EOL/二进制/超大/增删改/空白/上下文。 */
const GOLDEN: Array<{ name: string; run: () => void }> = [
  {
    name: "01 完全相同文本",
    run: () => {
      const d = doc("a\nb\n", "a\nb\n");
      expect(d.render_mode).toBe("monaco-diff");
      expect(d.hunks).toEqual([]);
      expect(d.stats).toEqual({ adds: 0, dels: 0, old_total: 3, new_total: 3 });
      expect(d.warnings).toEqual([]);
      expect(d.old_text).toBe("a\nb\n");
    },
  },
  {
    name: "02 单行修改",
    run: () => {
      const d = doc("line1\nline2\nline3\n", "line1\nLINE2\nline3\n");
      expect(d.hunks.length).toBe(1);
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(1);
      expect(d.hunks[0].old_kinds).toContain("del");
      expect(d.hunks[0].new_kinds).toContain("ins");
      expect(d.hunks[0].word_diff?.length).toBe(1);
      const w = d.hunks[0].word_diff![0];
      expect(w.old_segments.map((s) => s.text).join("")).toBe("line2");
      expect(w.new_segments.map((s) => s.text).join("")).toBe("LINE2");
      expect(w.old_segments.some((s) => s.kind === "del")).toBe(true);
      expect(w.new_segments.some((s) => s.kind === "add")).toBe(true);
    },
  },
  {
    name: "03 纯新增行",
    run: () => {
      const d = doc("a\nb\n", "a\nb\nc\nd\n");
      expect(d.stats.adds).toBe(2);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "04 纯删除行",
    run: () => {
      const d = doc("a\nb\nc\nd\n", "a\nd\n");
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(2);
    },
  },
  {
    name: "05 空→文本（新建）",
    run: () => {
      const d = doc("", "hello\nworld\n");
      expect(d.stats.adds).toBe(3);
      expect(d.stats.dels).toBe(0);
      expect(d.stats.old_total).toBe(0);
    },
  },
  {
    name: "06 文本→空（删除）",
    run: () => {
      const d = doc("hello\nworld\n", "");
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(3);
      expect(d.stats.new_total).toBe(0);
    },
  },
  {
    name: "07 双方为空",
    run: () => {
      const d = doc("", "");
      expect(d.hunks).toEqual([]);
      expect(d.stats).toEqual({ adds: 0, dels: 0, old_total: 0, new_total: 0 });
    },
  },
  {
    name: "08 远距离两处改动分成两块",
    run: () => {
      const oldLines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
      const newLines = [...oldLines];
      newLines[1] = "L2";
      newLines[18] = "L19";
      const d = doc(oldLines.join("\n") + "\n", newLines.join("\n") + "\n", { context: 1 });
      expect(d.hunks.length).toBe(2);
      expect(d.gap_after).toBeGreaterThan(0);
    },
  },
  {
    name: "09 context=0 只给改动行",
    run: () => {
      const d = doc("a\nb\nc\nd\ne\n", "a\nb\nC\nd\ne\n", { context: 0 });
      expect(d.hunks.length).toBe(1);
      expect(d.hunks[0].old).toEqual(["c"]);
      expect(d.hunks[0].new).toEqual(["C"]);
      expect(d.hunks[0].old_start).toBe(3);
    },
  },
  {
    name: "10 expandContext 扩大上下文",
    run: () => {
      const narrow = doc("a\nb\nc\nd\ne\n", "a\nb\nC\nd\ne\n", { context: 0 });
      const wide = doc("a\nb\nc\nd\ne\n", "a\nb\nC\nd\ne\n", { context: 0, expandContext: 2 });
      expect(wide.hunks[0].old.length).toBeGreaterThan(narrow.hunks[0].old.length);
      expect(wide.hunks[0].old).toContain("a");
      expect(wide.hunks[0].old).toContain("d");
      expect(wide.hunks[0].old_start).toBe(1);
    },
  },
  {
    name: "11 context+expand 上限钳制",
    run: () => {
      const d = doc("a\nb\n", "a\nB\n", { context: 400, expandContext: 500 });
      expect(d.hunks.length).toBe(1);
      expect(d.hunks[0].old.length).toBeLessThanOrEqual(500 + 2);
    },
  },
  {
    name: "12 仅 CRLF→LF 变化（默认提示）",
    run: () => {
      const d = doc("a\r\nb\r\n", "a\nb\n");
      expect(d.eol_changed).toBe(true);
      expect(d.stats).toEqual({ adds: 0, dels: 0, old_total: 3, new_total: 3 });
      expect(d.hunks).toEqual([]);
      expect(d.warnings.some((w) => w.includes("仅行尾"))).toBe(true);
    },
  },
  {
    name: "13 仅行尾变化且 ignoreEol",
    run: () => {
      const d = doc("a\r\nb\r\n", "a\nb\n", { ignoreEol: true });
      expect(d.eol_changed).toBe(true);
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(0);
      expect(d.warnings.some((w) => w.includes("已忽略"))).toBe(true);
    },
  },
  {
    name: "14 行尾+内容同时变化",
    run: () => {
      const d = doc("a\r\nb\r\n", "a\nB\n");
      expect(d.eol_changed).toBeUndefined();
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(1);
    },
  },
  {
    name: "15 空白变化默认保留差异",
    run: () => {
      const d = doc("code  here\n", "code here\n");
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(1);
    },
  },
  {
    name: "16 ignoreWhitespace 忽略行内空白",
    run: () => {
      const d = doc("code  here\n", "code here\n", { ignoreWhitespace: true });
      expect(d.hunks).toEqual([]);
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "17 ignoreWhitespace 忽略行首尾空白",
    run: () => {
      const d = doc("  a\n\tb\t\n", "a\n b\n", { ignoreWhitespace: true });
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "18 制表符与空格等价（忽略空白时）",
    run: () => {
      const d = doc("a\tb\n", "a   b\n", { ignoreWhitespace: true });
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "19 BOM 文本解码且无差异",
    run: () => {
      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      const oldBuf = Buffer.concat([bom, Buffer.from("hi\n", "utf8")]);
      const newBuf = Buffer.concat([bom, Buffer.from("hi\n", "utf8")]);
      const d = buildDocumentFromBuffers(oldBuf, newBuf, { path: "a.txt" });
      expect(d.binary).toBe(false);
      expect(d.encoding).toBe("utf-8-sig");
      expect(d.old_text).toBe("hi\n");
      expect(d.stats.adds).toBe(0);
    },
  },
  {
    name: "20 GB18030 编码识别与 diff",
    run: () => {
      const oldBuf = Buffer.from(iconv.encode("中文\n", "gb18030"));
      const newBuf = Buffer.from(iconv.encode("中文\n改动\n", "gb18030"));
      const d = buildDocumentFromBuffers(oldBuf, newBuf, { path: "gb.txt" });
      expect(d.binary).toBe(false);
      expect(d.encoding).toBe("gb18030");
      expect(d.old_text).toBe("中文\n");
      expect(d.new_text).toBe("中文\n改动\n");
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "21 含 NUL 判为二进制",
    run: () => {
      const d = buildDocumentFromBuffers(Buffer.from([0, 1, 2, 3]), Buffer.from([0, 1, 2, 4]));
      expect(d.binary).toBe(true);
      expect(d.render_mode).toBe("binary");
      expect(d.hunks).toEqual([]);
      expect(d.warnings.some((w) => w.includes("二进制"))).toBe(true);
      expect(d.old_sha.length).toBe(40);
      expect(d.new_sha.length).toBe(40);
    },
  },
  {
    name: "22 无法解码判为二进制",
    run: () => {
      const d = buildDocumentFromBuffers(Buffer.from([0xff, 0xfe, 0xfd, 0x80]), Buffer.from("ok\n"));
      expect(d.binary).toBe(true);
      expect(d.render_mode).toBe("binary");
    },
  },
  {
    name: "23 旧二进制 + 新文本",
    run: () => {
      const d = buildDocumentFromBuffers(Buffer.from([0x00, 0x01]), Buffer.from("text\n"));
      expect(d.binary).toBe(true);
      expect(d.new_sha.length).toBe(40);
    },
  },
  {
    name: "24 旧为空 + 新文本（新增文件）",
    run: () => {
      const d = buildDocumentFromBuffers(null, Buffer.from("new\n", "utf8"));
      expect(d.binary).toBe(false);
      expect(d.old_text).toBe("");
      expect(d.new_text).toBe("new\n");
      expect(d.stats.adds).toBe(2);
    },
  },
  {
    name: "25 旧文本 + 新为空（删除文件）",
    run: () => {
      const d = buildDocumentFromBuffers(Buffer.from("old\n", "utf8"), null);
      expect(d.stats.dels).toBe(2);
      expect(d.new_text).toBe("");
    },
  },
  {
    name: "26 超过 1MB 降级 hunks 模式",
    run: () => {
      const base = Array.from({ length: 1200 }, (_, i) => `line-${i}-` + "x".repeat(1000));
      const next = [...base];
      next[600] = "CHANGED";
      const oldText = base.join("\n") + "\n";
      const newText = next.join("\n") + "\n";
      expect(Buffer.byteLength(oldText)).toBeGreaterThan(MONACO_MAX_BYTES);
      const d = doc(oldText, newText);
      expect(d.render_mode).toBe("hunks");
      expect(d.old_text).toBeUndefined();
      expect(d.new_text).toBeUndefined();
      expect(d.hunks.length).toBeGreaterThan(0);
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(1);
      expect(d.warnings.some((w) => w.includes("变更块"))).toBe(true);
    },
  },
  {
    name: "27 超过 5MB 降级 summary 模式",
    run: () => {
      const block = ("y".repeat(1023) + "\n").repeat(5200);
      expect(Buffer.byteLength(block)).toBeGreaterThan(HUNK_MAX_BYTES);
      const changed = ("z".repeat(1023) + "\n") + ("y".repeat(1023) + "\n").repeat(5199);
      const d = doc(block, changed);
      expect(d.render_mode).toBe("summary");
      expect(d.truncated).toBe(true);
      expect(d.approximate_stats).toBe(true);
      expect(d.hunks).toEqual([]);
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(1);
      expect(d.warnings.some((w) => w.includes("统计摘要"))).toBe(true);
    },
  },
  {
    name: "28 超过 40000 行降级 summary 模式",
    run: () => {
      const oldText = "a\n".repeat(40001);
      const newText = oldText + "b\n";
      expect(oldText.split("\n").length).toBeGreaterThan(HUNK_MAX_LINES);
      const d = doc(oldText, newText);
      expect(d.render_mode).toBe("summary");
      expect(d.truncated).toBe(true);
      expect(d.hunks).toEqual([]);
    },
  },
  {
    name: "29 statOnly 只返回统计",
    run: () => {
      const d = doc("a\nb\n", "a\nB\nc\n", { statOnly: true });
      expect(d.hunks).toEqual([]);
      expect(d.old_text).toBeUndefined();
      expect(d.stats.adds).toBe(2);
      expect(d.stats.dels).toBe(1);
    },
  },
  {
    name: "30 wordDiff=false 关闭词级",
    run: () => {
      const d = doc("hello world\n", "hello there\n", { wordDiff: false });
      expect(d.hunks.length).toBe(1);
      expect(d.hunks[0].word_diff).toBeUndefined();
    },
  },
  {
    name: "31 wordDiff 默认开启",
    run: () => {
      const d = doc("hello world\n", "hello there\n");
      expect(d.hunks[0].word_diff?.length).toBe(1);
    },
  },
  {
    name: "32 语言判定",
    run: () => {
      expect(languageOf("src/app.ts")).toBe("typescript");
      expect(languageOf("README.md")).toBe("markdown");
      expect(languageOf("a.unknown")).toBe("plaintext");
      expect(languageOf("noext")).toBe("plaintext");
      const d = doc("a\n", "b\n", { path: "x.py" });
      expect(d.language).toBe("python");
    },
  },
  {
    name: "33 末尾新增换行",
    run: () => {
      const d = doc("a\n", "a\nb\n");
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "34 末尾删除换行",
    run: () => {
      const d = doc("a\nb\n", "a\n");
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(1);
    },
  },
  {
    name: "35 中文改动词级片段",
    run: () => {
      const d = doc("今天天气很好\n", "今天天气不错\n");
      const w = d.hunks[0].word_diff![0];
      expect(w.old_segments.map((s) => s.text).join("")).toBe("今天天气很好");
      expect(w.new_segments.map((s) => s.text).join("")).toBe("今天天气不错");
      expect(w.new_segments.some((s) => s.kind === "add")).toBe(true);
    },
  },
  {
    name: "36 单独新增行无旧行配对",
    run: () => {
      const d = doc("a\n", "a\nb\n");
      const pair = d.hunks[0].word_diff?.[0];
      expect(pair).toBeDefined();
      expect(pair!.old_line).toBe(0);
      expect(pair!.old_segments).toEqual([]);
      expect(pair!.new_segments.map((s) => s.text).join("")).toBe("b");
    },
  },
  {
    name: "37 单独删除行无新行配对",
    run: () => {
      const d = doc("a\nb\n", "a\n");
      const pair = d.hunks[0].word_diff?.[0];
      expect(pair).toBeDefined();
      expect(pair!.new_line).toBe(0);
      expect(pair!.old_segments.map((s) => s.text).join("")).toBe("b");
    },
  },
  {
    name: "38 CR 单独作为行尾",
    run: () => {
      const d = doc("a\rb\r", "a\nb\n");
      expect(d.eol_changed).toBe(true);
      expect(d.stats.adds).toBe(0);
      expect(d.stats.dels).toBe(0);
    },
  },
  {
    name: "39 全角/emoji 文本差异",
    run: () => {
      const d = doc("（一）😂\n", "（二）😂\n");
      expect(d.stats.adds).toBe(1);
      expect(d.stats.dels).toBe(1);
    },
  },
  {
    name: "40 大文件超 8MB 缓冲直接 summary",
    run: () => {
      const big = Buffer.alloc(8 * 1024 * 1024 + 16, 0x61);
      const d = buildDocumentFromBuffers(big, Buffer.from("small"));
      expect(d.render_mode).toBe("summary");
      expect(d.truncated).toBe(true);
      expect(d.warnings.some((w) => w.includes("8MB"))).toBe(true);
    },
  },
  {
    name: "41 超 8MB 且二进制直接 binary",
    run: () => {
      const big = Buffer.alloc(8 * 1024 * 1024 + 16, 0x00);
      const d = buildDocumentFromBuffers(big, Buffer.from("x"));
      expect(d.render_mode).toBe("binary");
      expect(d.binary).toBe(true);
    },
  },
  {
    name: "42 长行词汇表退化不卡顿",
    run: () => {
      const a = Array.from({ length: 400 }, (_, i) => `t${i}`).join(" ");
      const b = Array.from({ length: 400 }, (_, i) => `u${i}`).join(" ");
      const w = wordSegments(a, b);
      expect(w.old_segments.length).toBe(1);
      expect(w.old_segments[0].kind).toBe("del");
      expect(w.new_segments[0].kind).toBe("add");
    },
  },
];

for (const g of GOLDEN) test(`DiffService 黄金样本 ${g.name}`, g.run);

test("DiffService: wordSegments 基础边界", () => {
  expect(wordSegments("same", "same")).toEqual({
    old_segments: [{ kind: "eq", text: "same" }],
    new_segments: [{ kind: "eq", text: "same" }],
  });
  const empty = wordSegments("", "added");
  expect(empty.old_segments).toEqual([]);
  expect(empty.new_segments).toEqual([{ kind: "add", text: "added" }]);
  const removed = wordSegments("gone", "");
  expect(removed.old_segments).toEqual([{ kind: "del", text: "gone" }]);
  expect(removed.new_segments).toEqual([]);
  const cjk = wordSegments("你好世界", "你好地球");
  expect(cjk.old_segments.map((s) => s.text).join("")).toBe("你好世界");
  expect(cjk.new_segments.map((s) => s.text).join("")).toBe("你好地球");
});

test("DiffService: legacyDiff 保持旧口径", () => {
  const oldText = "a\nb\nc\n";
  const next = "a\nB\nc\n";
  const d = legacyDiff(oldText, next, 3, false);
  expect(d.adds).toBe(1);
  expect(d.dels).toBe(1);
  expect(d.hunks.length).toBe(1);
  expect(d.old_total).toBe(4);
  const s = legacyDiff(oldText, next, 3, true);
  expect(s.hunks).toEqual([]);
  expect(s.adds).toBe(1);
});

test("DiffService: analyzeBuffers 文本/二进制/超大截断", () => {
  const t = analyzeBuffers(Buffer.from("a\nb\n"), Buffer.from("a\nB\nc\n"));
  expect(t.binary).toBe(false);
  expect(t.encoding).toBe("utf-8");
  expect(t.adds).toBe(2);
  expect(t.dels).toBe(1);
  expect(t.truncated).toBe(false);

  const b = analyzeBuffers(Buffer.from([0, 1]), Buffer.from("x"));
  expect(b.binary).toBe(true);

  const gb = analyzeBuffers(Buffer.from(iconv.encode("旧\n", "gb18030")), Buffer.from(iconv.encode("新\n", "gb18030")));
  expect(gb.encoding).toBe("gb18030");

  const big = analyzeBuffers(Buffer.alloc(2 * 1024 * 1024 + 8, 0x61), Buffer.from("s"));
  expect(big.truncated).toBe(true);
  expect(big.binary).toBe(false);
});

test("DiffService: LRU 缓存 set/get/过期/前缀清理", () => {
  diffCacheClear();
  expect(diffCacheStats()).toEqual({ entries: 0, bytes: 0 });
  const d1 = doc("a\n", "b\n");
  const d2 = doc("x\n", "y\n");
  diffCacheSet("chg:1:f1", d1, '"e1"');
  diffCacheSet("chg:1:f2", d2, '"e2"');
  expect(diffCacheStats().entries).toBe(2);
  expect(diffCacheGet("chg:1:f1")?.etag).toBe('"e1"');
  // 覆盖同 key 不重复累计
  diffCacheSet("chg:1:f1", d1, '"e1b"');
  expect(diffCacheStats().entries).toBe(2);
  expect(diffCacheGet("chg:1:f1")?.etag).toBe('"e1b"');
  diffCacheClear("chg:1:");
  expect(diffCacheStats().entries).toBe(0);
  expect(diffCacheStats().bytes).toBe(0);
  diffCacheSet("chg:2:f1", d1, '"e3"');
  diffCacheClear();
  expect(diffCacheStats().entries).toBe(0);
});

test("DiffService: LRU 超过 64 条淘汰最旧", () => {
  diffCacheClear();
  for (let i = 0; i < 70; i += 1) {
    diffCacheSet(`k:${i}`, doc(`a${i}\n`, `b${i}\n`), `"e${i}"`);
  }
  expect(diffCacheStats().entries).toBeLessThanOrEqual(64);
  expect(diffCacheGet("k:0")).toBeNull();
  expect(diffCacheGet("k:69")).not.toBeNull();
  diffCacheClear();
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyEdits,
  buildProtectedSpans,
  extractModelPayload,
  hasSensitiveText,
  loadGlossary,
  planDeterministicEdits,
  redactSecrets,
  retrieveGlossary,
  validateModelEdits,
  type GlossaryEntry,
  type SpeechEdit,
} from "../../apps/server/src/domain/speechPolish.ts";

function entry(term: string, extra: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    term,
    aliases: [],
    type: "project_term",
    locked: false,
    weight: 1,
    source: "manual",
    ...extra,
  };
}

describe("buildProtectedSpans", () => {
  test("识别 URL/邮箱/代码/数字/引号", () => {
    const raw = "把 https://example.com/a?b=1 和 main.py 发给 test@example.com，订单 20260815，\"别改我\"";
    const spans = buildProtectedSpans(raw);
    const texts = spans.map((s) => s.text);
    expect(texts).toContain("https://example.com/a?b=1");
    expect(texts).toContain("main.py");
    expect(texts).toContain("test@example.com");
    expect(texts).toContain("20260815");
    expect(texts).toContain("\"别改我\"");
    for (const s of spans) {
      expect(raw.slice(s.start, s.end)).toBe(s.text);
    }
  });

  test("锁定词条被保护", () => {
    const raw = "因为之前的流失模型准确率不够高";
    const spans = buildProtectedSpans(raw, [entry("流式模型", { aliases: ["流失模型"], locked: true })]);
    expect(spans.some((s) => s.kind === "glossary_locked" && s.text === "流失模型")).toBe(true);
  });
});

describe("planDeterministicEdits", () => {
  test("中文数字/日期/金额 ITN 数值守恒", () => {
    const raw = "这个项目一共花了三万七千五百块钱，预计十二月二十一号上线。";
    const edits = planDeterministicEdits(raw);
    const corrected = applyEdits(raw, edits);
    expect(corrected).toBe("这个项目一共花了37500块钱，预计12月21号上线。");
    expect(edits.every((e) => e.source === "deterministic")).toBe(true);
  });

  test("时间与百分比规整，且不误改歧义词", () => {
    const raw = "上午十点半开会，增长百分之三十，稍微停一下，有一点累";
    const corrected = applyEdits(raw, planDeterministicEdits(raw));
    expect(corrected).toBe("上午10点半开会，增长30%，稍微停一下，有一点累");
  });

  test("词典显式别名可确定性替换", () => {
    const raw = "因为之前的流失模型准确率不够高";
    const glossary = [entry("流式模型", { aliases: ["流失模型"] })];
    const edits = planDeterministicEdits(raw, glossary);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.evidence).toContain("glossary-alias:流式模型");
    expect(applyEdits(raw, edits)).toBe("因为之前的流式模型准确率不够高");
  });

  test("清理零宽字符与多空格", () => {
    const raw = "你好\u200B   世界";
    const corrected = applyEdits(raw, planDeterministicEdits(raw));
    expect(corrected).toBe("你好 世界");
  });
});

describe("retrieveGlossary", () => {
  test("精确命中与模糊相似命中并受 limit 限制", () => {
    const entries = [
      entry("流式模型"),
      entry("Electron", { aliases: ["电子"] }),
      entry("完全无关的词"),
    ];
    const raw = "因为之前的流失模型准确率不够高，Electron 主进程";
    const hits = retrieveGlossary(raw, entries, 30);
    const electron = hits.find((h) => h.entry.term === "Electron");
    const liushi = hits.find((h) => h.entry.term === "流式模型");
    expect(electron?.exact).toBe(true);
    expect(liushi).toBeDefined();
    expect(liushi?.exact).toBe(false);
    expect(hits[0]?.entry.term).toBe("Electron");
    expect(retrieveGlossary(raw, entries, 1)).toHaveLength(1);
  });
});

describe("loadGlossary", () => {
  test("缺失/损坏/正常文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "gm-glossary-"));
    try {
      const missing = loadGlossary(join(dir, "missing.json"));
      expect(missing.entries).toEqual([]);
      expect(missing.warnings).toEqual([]);

      const badPath = join(dir, "bad.json");
      writeFileSync(badPath, "{bad", "utf8");
      const bad = loadGlossary(badPath);
      expect(bad.entries).toEqual([]);
      expect(bad.warnings).toContain("glossary_read_failed");

      const okPath = join(dir, "ok.json");
      writeFileSync(okPath, JSON.stringify({
        entries: [{ term: "流式模型", aliases: ["流失模型"], locked: true }],
      }), "utf8");
      const ok = loadGlossary(okPath);
      expect(ok.entries).toHaveLength(1);
      expect(ok.entries[0]?.term).toBe("流式模型");
      expect(ok.entries[0]?.locked).toBe(true);
      expect(ok.entries[0]?.aliases).toEqual(["流失模型"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("extractModelPayload", () => {
  test("纯 JSON、代码块包裹、带说明文字", () => {
    const payload = { edits: [], overall_confidence: 0.9 };
    expect(extractModelPayload(JSON.stringify(payload))?.edits).toEqual([]);
    expect(extractModelPayload("```json\n" + JSON.stringify(payload) + "\n```")?.edits).toEqual([]);
    expect(extractModelPayload("结果如下：" + JSON.stringify(payload) + " 完")?.edits).toEqual([]);
    expect(extractModelPayload("普通文本")).toBeNull();
    expect(extractModelPayload(JSON.stringify({ corrected: "x" }))).toBeNull();
  });
});

describe("validateModelEdits", () => {
  const raw = "把 main.js 更新一下，因为之前的流失模型准确率不够高";
  const protectedSpans = buildProtectedSpans(raw);

  test("拒绝保护片段、数字、重写、错误偏移，接受合法编辑", () => {
    const start = raw.indexOf("流失模型");
    const codeStart = raw.indexOf("main.js");
    const result = validateModelEdits(raw, [
      {
        start, end: start + 4, from: "流失模型", to: "流式模型",
        type: "term", confidence: 0.92, reason: "词典", evidence: "glossary:流式模型",
      },
      {
        start: codeStart, end: codeStart + 7, from: "main.js", to: "app.js",
        type: "term", confidence: 0.99, reason: "改代码", evidence: "model",
      },
      {
        start, end: start + 4, from: "流失模型", to: "流式模型",
        type: "rewrite", confidence: 0.99, reason: "重写", evidence: "model",
      },
      {
        start: 0, end: 1, from: "错", to: "对",
        type: "term", confidence: 0.9, reason: "错位", evidence: "model",
      },
    ], "standard", protectedSpans, [], [entry("流式模型")]);
    expect(result.edits).toHaveLength(1);
    expect(result.edits[0]?.to).toBe("流式模型");
    expect(result.edits[0]?.source).toBe("llm");
    expect(result.warnings.some((w) => w.includes("protected_span"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("type_"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("from_mismatch"))).toBe(true);

    const unsupported = validateModelEdits(raw, [{
      start, end: start + 4, from: "流失模型", to: "识别模型",
      type: "term", confidence: 0.92, reason: "猜词", evidence: "glossary:流式模型",
    }], "standard", protectedSpans, [], [entry("流式模型")]);
    expect(unsupported.edits).toHaveLength(0);
    expect(unsupported.warnings.some((w) => w.includes("no_glossary_support"))).toBe(true);
  });

  test("数字编辑与改动比例限制", () => {
    const numericRaw = "订单号是20260815";
    const numeric = validateModelEdits(numericRaw, [{
      start: 4, end: 12, from: "20260815", to: "20260816",
      type: "format", confidence: 0.99, reason: "数字", evidence: "model",
    }], "standard", buildProtectedSpans(numericRaw));
    expect(numeric.edits).toHaveLength(0);

    const longRaw = "甲乙丙丁戊己庚辛壬癸";
    const ratio = validateModelEdits(longRaw, [{
      start: 0, end: 10, from: longRaw, to: "完全不同的十个字",
      type: "grammar", confidence: 0.9, reason: "整句", evidence: "model",
    }], "standard", buildProtectedSpans(longRaw));
    expect(ratio.edits).toHaveLength(0);
    expect(ratio.warnings.some((w) => w.includes("change_ratio"))).toBe(true);
  });

  test("插入标点允许，但插入到保护片段内部被拒", () => {
    const raw2 = "把 main.js 更新一下";
    const spans = buildProtectedSpans(raw2);
    const end = raw2.length;
    const ok = validateModelEdits(raw2, [{
      start: end, end, from: "", to: "。", type: "punct", confidence: 0.95, reason: "句号", evidence: "model",
    }], "standard", spans);
    expect(ok.edits).toHaveLength(1);
    expect(applyEdits(raw2, ok.edits)).toBe("把 main.js 更新一下。");

    const inside = raw2.indexOf("main.js") + 2;
    const bad = validateModelEdits(raw2, [{
      start: inside, end: inside, from: "", to: " ", type: "format", confidence: 0.95, reason: "空格", evidence: "model",
    }], "standard", spans);
    expect(bad.edits).toHaveLength(0);
  });
});

describe("applyEdits / redaction", () => {
  test("多编辑按偏移降序应用不互相破坏", () => {
    const raw = "因为之前的流失模型准确率不够高";
    const edits: SpeechEdit[] = [
      { start: 5, end: 9, from: "流失模型", to: "流式模型", type: "term", confidence: 0.9, evidence: "glossary", reason: "", source: "llm" },
      { start: raw.length, end: raw.length, from: "", to: "。", type: "punct", confidence: 0.9, evidence: "model", reason: "", source: "llm" },
    ];
    expect(applyEdits(raw, edits)).toBe("因为之前的流式模型准确率不够高。");
  });

  test("敏感文本检测与脱敏", () => {
    const secret = "我的 key 是 sk-1234567890abcdefghij";
    expect(hasSensitiveText(secret)).toBe(true);
    expect(redactSecrets(secret)).not.toContain("sk-1234567890abcdefghij");
    expect(redactSecrets(secret)).toContain("[REDACTED]");
    expect(hasSensitiveText("字段名是 access_token")).toBe(false);
  });
});

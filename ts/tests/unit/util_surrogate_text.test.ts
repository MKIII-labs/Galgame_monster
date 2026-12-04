import { describe, expect, test } from "bun:test";
import { clipText, stripLoneSurrogates } from "../../apps/server/src/domain/textclip.ts";
import { upstreamJson } from "../../apps/server/src/domain/llm/providers.ts";

const EMOJI = "\u{1F4C1}";      // 📁，UTF-16 是两个码元：\uD83D\uDCC1

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      const p = s.charCodeAt(i - 1);
      if (!(p >= 0xd800 && p <= 0xdbff)) return true;
    }
  }
  return false;
}

describe("clipText / stripLoneSurrogates", () => {
  test("截断点落在 emoji 中间时整颗丢掉，不留下高位代理", () => {
    // 79 个字符后紧跟 📁，cut=80 正好落在代理对中间
    const text = "x".repeat(79) + EMOJI + "后续内容";
    const out = clipText(text, 80, "…");
    expect(hasLoneSurrogate(out)).toBe(false);
    expect(out.endsWith("…")).toBe(true);
    expect(out).toBe("x".repeat(79) + "…");
  });

  test("普通截断与未超长时行为不变", () => {
    expect(clipText("abcdef", 3)).toBe("abc");
    expect(clipText("abc", 10)).toBe("abc");
    expect(clipText("", 0, "…")).toBe("");
    expect(clipText(`a${EMOJI}b`, 4)).toBe(`a${EMOJI}b`);
    expect(clipText(`a${EMOJI}b`, 3)).toBe(`a${EMOJI}`);
    expect(clipText(`a${EMOJI}b`, 2)).toBe("a");
  });

  test("合法代理对保留，落单的替换成 U+FFFD", () => {
    expect(stripLoneSurrogates(`a${EMOJI}b`)).toBe(`a${EMOJI}b`);
    expect(stripLoneSurrogates("a\uD83D\nb")).toBe("a\uFFFD\nb");
    expect(stripLoneSurrogates("a\uDCC1b")).toBe("a\uFFFDb");
  });

  test("upstreamJson 序列化后不再包含落单代理项", () => {
    const body = { messages: [{ role: "user", content: "x".repeat(79) + "\uD83D…\n下一行" }] };
    const json = upstreamJson(body);
    expect(hasLoneSurrogate(json)).toBe(false);
    expect(json).not.toContain("\\ud83d");
    expect(JSON.parse(json).messages[0].content).toContain("\uFFFD");
  });
});

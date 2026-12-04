/**
 * 诊断包脱敏：凭证、Bearer、JSON 字段与 Windows 用户名都要替换。
 */
import { expect, test } from "bun:test";
import { redact } from "../../apps/server/src/domain/diagnostics.ts";

test("脱敏常见凭证与用户目录", () => {
  const raw = [
    "key=sk-abcdefgh12345678",
    "Authorization: Bearer abcdefghijk",
    '"api_key": "supersecret123"',
    "token=abcdef123456",
    "path=C:\\Users\\alice\\project\\data",
  ].join("\n");
  const out = redact(raw);
  expect(out).not.toContain("sk-abcdefgh12345678");
  expect(out).not.toContain("Bearer abcdefghijk");
  expect(out).not.toContain("supersecret123");
  expect(out).not.toContain("abcdef123456");
  expect(out).toContain("C:\\Users\\***\\project");
  expect(out).toContain("***");
});

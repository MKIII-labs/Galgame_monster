/**
 * 旧事件备份：扫描 events.1.jsonl 并归档到 event_prune_backup。
 * 只操作临时目录，不碰真实 data/。
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moveEventBackups, scanEventBackups } from "../../apps/server/src/domain/eventPrune.ts";

const BASELINE = '{"ts":0,"seq":0,"type":"session/baseline","session":{"id":"s1","messages":[]}}\n';

describe("旧事件备份归档", () => {
  test("扫描只认 events.1.jsonl；主文件以基线开头时归档后原文件消失、备份保留", () => {
    const root = mkdtempSync(join(tmpdir(), "gm-evback-"));
    try {
      for (const [sid, body] of [["s1", "abcde"], ["s2", "1234567"]] as const) {
        mkdirSync(join(root, sid), { recursive: true });
        writeFileSync(join(root, sid, "events.1.jsonl"), body);
        // 主事件文件以基线开头才不依赖旧轮转文件；也不能被当成旧备份
        writeFileSync(join(root, sid, "events.jsonl"), BASELINE);
      }
      const rows = scanEventBackups(root);
      expect(rows.length).toBe(2);
      expect(rows.reduce((n, r) => n + r.bytes, 0)).toBe(12);

      const backup = join(root, "_backup");
      const [moved, bytes] = moveEventBackups(rows, backup);
      expect(moved).toBe(2);
      expect(bytes).toBe(12);
      expect(existsSync(join(root, "s1", "events.1.jsonl"))).toBe(false);
      expect(existsSync(join(backup, "s1.events.1.jsonl"))).toBe(true);
      expect(existsSync(join(root, "s1", "events.jsonl"))).toBe(true);
      expect(scanEventBackups(root).length).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("主事件文件没有基线时不归档旧轮转文件（否则 rebuild 丢掉历史前缀）", () => {
    const root = mkdtempSync(join(tmpdir(), "gm-evback-"));
    try {
      mkdirSync(join(root, "s1"), { recursive: true });
      writeFileSync(join(root, "s1", "events.1.jsonl"), "old-events");
      writeFileSync(join(root, "s1", "events.jsonl"), '{"ts":1,"seq":1,"type":"message/append","index":0,"message":{"role":"user","content":"hi"}}\n');
      mkdirSync(join(root, "s2"), { recursive: true });
      writeFileSync(join(root, "s2", "events.1.jsonl"), "old-events-2");
      // 没有主文件同样不能归档
      const rows = scanEventBackups(root);
      expect(rows.length).toBe(2);
      const [moved, bytes] = moveEventBackups(rows, join(root, "_backup"));
      expect(moved).toBe(0);
      expect(bytes).toBe(0);
      expect(existsSync(join(root, "s1", "events.1.jsonl"))).toBe(true);
      expect(existsSync(join(root, "s2", "events.1.jsonl"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

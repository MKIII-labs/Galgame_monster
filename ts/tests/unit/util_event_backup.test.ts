/**
 * 旧事件备份：扫描 events.1.jsonl 并归档到 event_prune_backup。
 * 只操作临时目录，不碰真实 data/。
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moveEventBackups, scanEventBackups } from "../../apps/server/src/domain/eventPrune.ts";

describe("旧事件备份归档", () => {
  test("扫描只认 events.1.jsonl，归档后原文件消失、备份保留", () => {
    const root = mkdtempSync(join(tmpdir(), "gm-evback-"));
    try {
      for (const [sid, body] of [["s1", "abcde"], ["s2", "1234567"]] as const) {
        mkdirSync(join(root, sid), { recursive: true });
        writeFileSync(join(root, sid, "events.1.jsonl"), body);
        // 主事件文件不能被当成旧备份
        writeFileSync(join(root, sid, "events.jsonl"), "main");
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
});

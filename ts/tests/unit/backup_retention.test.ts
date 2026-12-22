import { describe, expect, test } from "bun:test";
import { backupKindFromName, planBackupRetention } from "../../apps/server/src/domain/backupRetention.ts";
import type { BackupFileInfo } from "../../apps/server/src/domain/backupRetention.ts";

const DAY = 86400000;
const base = new Date(2026, 11, 22, 12, 0, 0).getTime();

function f(name: string, mtimeMs: number, size = 100): BackupFileInfo {
  return { name, size, mtimeMs };
}

describe("backup retention", () => {
  test("kind by filename", () => {
    expect(backupKindFromName("auto-backup-20261222-120000.zip")).toBe("auto");
    expect(backupKindFromName("galgame-backup-20261222-120000.zip")).toBe("manual");
    expect(backupKindFromName("pre-restore-20261222-120000.zip")).toBe("pre-restore");
    expect(backupKindFromName("pre-upgrade-20261222-120000.zip")).toBe("pre-upgrade");
    expect(backupKindFromName("random.zip")).toBe("other");
    expect(backupKindFromName("auto-backup-20261222-120000.zip.tmp")).toBe("other");
  });

  test("GFS buckets + protected files", () => {
    const files: BackupFileInfo[] = [
      f("auto-backup-1.zip", base),
      f("auto-backup-2.zip", base - 3600000),
      f("auto-backup-3.zip", base - DAY),
      f("auto-backup-4.zip", base - 3 * DAY),
      f("auto-backup-5.zip", base - 10 * DAY),
      f("auto-backup-6.zip", base - 40 * DAY),
      f("galgame-backup-manual.zip", base - 100 * DAY, 50),
      f("pre-restore-1.zip", base, 10),
      f("pre-restore-2.zip", base - 3600000, 10),
      f("pre-restore-3.zip", base - 7200000, 10),
      f("pre-restore-4.zip", base - 10800000, 10),
      f("pre-upgrade-1.zip", base, 10),
      f("pre-upgrade-2.zip", base - 3600000, 10),
      f("pre-upgrade-3.zip", base - 7200000, 10),
    ];
    const plan = planBackupRetention(files, {
      keepRecent: 2, keepDaily: 3, keepWeekly: 2, keepPreRestore: 2, maxBytes: 10 * 1024 * 1024,
    });
    const kept = new Set(plan.keep);
    expect(kept.has("auto-backup-1.zip")).toBe(true);
    expect(kept.has("auto-backup-2.zip")).toBe(true);
    expect(kept.has("auto-backup-3.zip")).toBe(true);
    expect(kept.has("auto-backup-4.zip")).toBe(true);
    expect(kept.has("auto-backup-5.zip")).toBe(false);
    expect(kept.has("auto-backup-6.zip")).toBe(false);
    expect(kept.has("galgame-backup-manual.zip")).toBe(true);
    expect(kept.has("pre-restore-1.zip")).toBe(true);
    expect(kept.has("pre-restore-2.zip")).toBe(true);
    expect(kept.has("pre-restore-3.zip")).toBe(false);
    expect(kept.has("pre-restore-4.zip")).toBe(false);
    expect(kept.has("pre-upgrade-1.zip")).toBe(true);
    expect(kept.has("pre-upgrade-2.zip")).toBe(true);
    expect(kept.has("pre-upgrade-3.zip")).toBe(false);
    expect(plan.delete.length).toBe(5);
    expect(plan.capReached).toBe(false);
  });

  test("capacity cap trims non-protected autos, never protected", () => {
    const files: BackupFileInfo[] = [
      f("auto-backup-1.zip", base),
      f("auto-backup-2.zip", base - 3600000),
      f("auto-backup-3.zip", base - DAY),
      f("auto-backup-4.zip", base - 3 * DAY),
      f("galgame-backup-manual.zip", base - 100 * DAY, 50),
      f("pre-restore-1.zip", base, 10),
      f("pre-restore-2.zip", base - 3600000, 10),
      f("pre-upgrade-1.zip", base, 10),
    ];
    const plan = planBackupRetention(files, {
      keepRecent: 4, keepDaily: 4, keepWeekly: 4, keepPreRestore: 2, maxBytes: 350,
    });
    const kept = new Set(plan.keep);
    // 初始保留 490，超 350；从最旧的非保护 auto（4 → 3）裁剪到 290
    expect(plan.capReached).toBe(false);
    expect(kept.has("auto-backup-4.zip")).toBe(false);
    expect(kept.has("auto-backup-3.zip")).toBe(false);
    expect(kept.has("auto-backup-2.zip")).toBe(true);
    expect(kept.has("auto-backup-1.zip")).toBe(true);
    expect(kept.has("galgame-backup-manual.zip")).toBe(true);
    expect(kept.has("pre-restore-1.zip")).toBe(true);
    expect(kept.has("pre-restore-2.zip")).toBe(true);
    expect(plan.bytesAfter).toBe(280);

    const tight = planBackupRetention(files, {
      keepRecent: 4, keepDaily: 4, keepWeekly: 4, keepPreRestore: 2, maxBytes: 100,
    });
    expect(tight.capReached).toBe(true);
    const keptTight = new Set(tight.keep);
    expect(keptTight.has("auto-backup-1.zip")).toBe(true);
    expect(keptTight.has("galgame-backup-manual.zip")).toBe(true);
    expect(keptTight.has("pre-restore-1.zip")).toBe(true);
    expect(keptTight.has("auto-backup-2.zip")).toBe(false);
  });
});

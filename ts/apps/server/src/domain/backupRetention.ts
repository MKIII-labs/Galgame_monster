/**
 * 本地备份保留策略（纯函数，不触碰磁盘，便于单测）。
 *
 * 只自动清理 auto-backup-*：最近 N 份 + 每日/每周桶；手动备份、恢复前/升级前安全备份
 * 与最新一份自动备份受保护；容量上限只裁剪非保护自动备份。
 */
export type LocalBackupKind = "auto" | "manual" | "pre-restore" | "pre-upgrade" | "other";

export interface BackupFileInfo {
  name: string;
  size: number;
  mtimeMs: number;
}

export interface RetentionSettings {
  keepRecent: number;
  keepDaily: number;
  keepWeekly: number;
  keepPreRestore: number;
  maxBytes: number;
}

export interface RetentionPlan {
  keep: string[];
  delete: string[];
  capReached: boolean;
  bytesBefore: number;
  bytesAfter: number;
}

export function backupKindFromName(name: string): LocalBackupKind {
  const n = String(name || "").toLowerCase();
  if (!n.endsWith(".zip")) return "other";
  if (n.startsWith("auto-backup-")) return "auto";
  if (n.startsWith("galgame-backup-")) return "manual";
  if (n.startsWith("pre-restore-")) return "pre-restore";
  if (n.startsWith("pre-upgrade-")) return "pre-upgrade";
  return "other";
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
function dateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function weekKey(ms: number): string {
  const d = new Date(ms);
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (date.getDay() + 6) % 7;          // 周一=0
  date.setDate(date.getDate() - day + 3);       // 本周周四
  const first = new Date(date.getFullYear(), 0, 4);
  const fday = (first.getDay() + 6) % 7;
  first.setDate(first.getDate() - fday + 3);
  const week = 1 + Math.round((date.getTime() - first.getTime()) / (7 * 86400000));
  return `${date.getFullYear()}-W${pad(week)}`;
}
function byNewest(a: BackupFileInfo, b: BackupFileInfo): number {
  return (b.mtimeMs - a.mtimeMs) || (b.name < a.name ? -1 : b.name > a.name ? 1 : 0);
}

export function planBackupRetention(files: BackupFileInfo[], settings: RetentionSettings): RetentionPlan {
  const all = files.slice();
  const autos = all.filter((f) => backupKindFromName(f.name) === "auto").sort(byNewest);
  const preRestore = all.filter((f) => backupKindFromName(f.name) === "pre-restore").sort(byNewest);
  const preUpgrade = all.filter((f) => backupKindFromName(f.name) === "pre-upgrade").sort(byNewest);
  const keepRecent = Math.max(0, Math.trunc(settings.keepRecent));
  const keepDaily = Math.max(0, Math.trunc(settings.keepDaily));
  const keepWeekly = Math.max(0, Math.trunc(settings.keepWeekly));
  const keepPreRestore = Math.max(0, Math.trunc(settings.keepPreRestore));
  const maxBytes = Math.max(0, Number(settings.maxBytes) || 0);

  const keep = new Set<string>();
  const protectedNames = new Set<string>();
  // 保护项：所有手动/未知备份、最新一份 auto、最近 N 份 pre-restore、最近 2 份 pre-upgrade
  for (const f of all) {
    const kind = backupKindFromName(f.name);
    if (kind === "manual" || kind === "other") { keep.add(f.name); protectedNames.add(f.name); }
  }
  if (autos.length) {
    keep.add(autos[0].name);
    protectedNames.add(autos[0].name);
  }
  for (const f of preRestore.slice(0, keepPreRestore)) {
    keep.add(f.name);
    protectedNames.add(f.name);
  }
  for (const f of preUpgrade.slice(0, 2)) {
    keep.add(f.name);
    protectedNames.add(f.name);
  }
  // 最近 N 份 auto
  for (const f of autos.slice(0, keepRecent)) keep.add(f.name);
  // 每日桶：最近 keepDaily 个日期各留最新一份
  const seenDays = new Set<string>();
  for (const f of autos) {
    const key = dateKey(f.mtimeMs);
    if (seenDays.has(key)) continue;
    if (seenDays.size >= keepDaily) continue;
    seenDays.add(key);
    keep.add(f.name);
  }
  // 每周桶：最近 keepWeekly 个周各留最新一份
  const seenWeeks = new Set<string>();
  for (const f of autos) {
    const key = weekKey(f.mtimeMs);
    if (seenWeeks.has(key)) continue;
    if (seenWeeks.size >= keepWeekly) continue;
    seenWeeks.add(key);
    keep.add(f.name);
  }
  const deleted = new Set<string>();
  for (const f of all) if (!keep.has(f.name)) deleted.add(f.name);

  let bytesBefore = all.reduce((s, f) => s + f.size, 0);
  let bytesAfter = all.reduce((s, f) => (deleted.has(f.name) ? s : s + f.size), 0);
  // 容量上限：只继续裁剪「非保护」的 auto（从最旧开始）
  if (maxBytes > 0 && bytesAfter > maxBytes) {
    const trimmable = autos.filter((f) => !deleted.has(f.name) && !protectedNames.has(f.name)).reverse();
    for (const f of trimmable) {
      if (bytesAfter <= maxBytes) break;
      deleted.add(f.name);
      keep.delete(f.name);
      bytesAfter -= f.size;
    }
  }
  const capReached = maxBytes > 0 && bytesAfter > maxBytes;
  // keep 输出仅包含实际存在的文件（保持稳定顺序：原输入顺序）
  const keepList = all.filter((f) => !deleted.has(f.name)).map((f) => f.name);
  const deleteList = all.filter((f) => deleted.has(f.name)).map((f) => f.name);
  return { keep: keepList, delete: deleteList, capReached, bytesBefore, bytesAfter };
}

/**
 * 使用时长持久化（独立进程运行，避免影响单元测试的全局数据目录）：
 * - 心跳增量、分类切换、重复序号、暂停截止；
 * - 超过 60 秒的空档不计时；
 * - 关闭 SQLite 再打开，累计时长仍在。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/activity-persistence.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-activity-store-"));
process.env.GM_DATA_DIR = dataDir;

const dbMod = await import("../../apps/server/src/domain/db.ts");
const dbFile = join(dataDir, "assistant.db");
dbMod.configureDatabase(dbFile);
const act = await import("../../apps/server/src/domain/activity.ts");

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  const base = Date.now() - 120_000;
  const session = "store-main";

  const p1 = act.recordActivity({ session, state: "active", category: "chat", ts: base, seq: 1 });
  check("首次心跳只建基线", p1.counted === 0, String(p1.counted));

  const p2 = act.recordActivity({
    session, state: "active", category: "chat", ts: base + 10_000, seq: 2,
  });
  check("10 秒心跳累加", Math.abs(p2.counted - 10) < 0.05, String(p2.counted));

  const p3 = act.recordActivity({
    session, state: "active", category: "code", ts: base + 20_000, seq: 3,
  });
  check("切换分类时前一段仍记到原分类", Math.abs(p3.counted - 10) < 0.05, String(p3.counted));

  const dup = act.recordActivity({
    session, state: "active", category: "code", ts: base + 25_000, seq: 3,
  });
  check("重复序号不重复计时", dup.counted === 0, String(dup.counted));

  const stopped = act.recordActivity({
    session, state: "hidden", category: "code", ts: base + 28_000,
    stop_at: base + 25_000, seq: 4,
  });
  check("暂停按 stop_at 截止", Math.abs(stopped.counted - 5) < 0.05, String(stopped.counted));

  const resumed = act.recordActivity({
    session, state: "active", category: "code", ts: base + 30_000, seq: 5,
  });
  check("重新激活第一拍只建基线", resumed.counted === 0, String(resumed.counted));

  const again = act.recordActivity({
    session, state: "active", category: "code", ts: base + 40_000, seq: 6,
  });
  check("重新激活后继续累加", Math.abs(again.counted - 10) < 0.05, String(again.counted));

  const gapBase = Date.now() - 180_000;
  const gapSession = "store-gap";
  act.recordActivity({
    session: gapSession, state: "active", category: "chat", ts: gapBase, seq: 1,
  });
  const gap = act.recordActivity({
    session: gapSession, state: "active", category: "chat", ts: gapBase + 90_000, seq: 2,
  });
  check("超过 60 秒的空档不计时", gap.counted === 0, String(gap.counted));

  const stats = act.activityStats("all");
  check("累计约 35 秒", Math.abs(stats.totals.all - 35) < 0.1, String(stats.totals.all));
  const byKey = Object.fromEntries(stats.categories.map((row) => [row.key, row.seconds]));
  check("对话分类约 20 秒", Math.abs((byKey.chat ?? 0) - 20) < 0.1, JSON.stringify(byKey));
  check("写代码分类约 15 秒", Math.abs((byKey.code ?? 0) - 15) < 0.1, JSON.stringify(byKey));

  // 关闭连接再打开：模拟应用退出后重新启动。
  dbMod.closeCurrent();
  dbMod.configureDatabase(dbFile);
  const reopened = act.activityStats("all");
  check("重开后累计时长仍在", Math.abs(reopened.totals.all - 35) < 0.1,
    String(reopened.totals.all));
}

try {
  await main();
} finally {
  try {
    dbMod.closeCurrent();
  } catch {
    /* ignore */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上 SQLite 句柄偶尔未释放，残留临时目录不影响结果 */
  }
}

if (failures.length) {
  for (const failure of failures) console.error("FAIL " + failure);
  console.log(`0 pass / ${failures.length} fail`);
  process.exit(1);
}
console.log("11 pass / 0 fail");

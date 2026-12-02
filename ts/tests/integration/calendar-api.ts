/**
 * 日程接口验证（TS 单侧）：/api/calendar/events 的 CRUD / 重复展开 / 单次改动 / ICS。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/calendar-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "calendar-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-calendar-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ chat_context_limit: 128000 }), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}/api/calendar/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function fmt(ts: unknown): string {
  const d = new Date(Number(ts) * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const weekdayNames = ["一", "二", "三", "四", "五", "六", "日"];
  console.log(`   (2030-01-07 是周${weekdayNames[(new Date(2030, 0, 7).getDay() + 6) % 7]})`);

  const empty = await post(base, { op: "range", start_at: "2030-01-01 00:00", end_at: "2030-01-02 00:00" });
  check("初始为空", empty["ok"] === true && ((empty["events"] as unknown[]) ?? []).length === 0,
    JSON.stringify(empty));

  // ---- 创建 / 读取 ----
  const made = await post(base, {
    op: "create", title: "体检", start_at: "2030-01-01 10:00", end_at: "2030-01-01 11:00",
    location: "医院", notes: "空腹",
  });
  const ev = (made["event"] ?? {}) as Dict;
  const eid = String(ev["id"] ?? "");
  check("创建日程", made["ok"] === true && eid.startsWith("e_")
    && fmt(ev["start_at"]) === "2030-01-01 10:00" && fmt(ev["end_at"]) === "2030-01-01 11:00"
    && ev["status"] === "active" && ev["source"] === "calendar"
    && JSON.stringify(ev["_conflicts"]) === "[]", JSON.stringify(ev));

  const got = await post(base, { op: "get", id: eid });
  check("读取日程", got["ok"] === true && (got["event"] as Dict)?.["title"] === "体检",
    JSON.stringify(got));
  const miss = await post(base, { op: "get", id: "e_nope" });
  check("读取不存在", miss["ok"] === false && miss["error"] === "找不到日程", JSON.stringify(miss));

  const range = await post(base, {
    op: "range", start_at: "2030-01-01 00:00", end_at: "2030-01-02 00:00",
  });
  const items = (range["events"] as Dict[]) ?? [];
  check("区间展开", items.length === 1 && items[0]?.["id"] === eid
    && fmt(items[0]?.["occurrence_at"]) === "2030-01-01 10:00"
    && fmt(items[0]?.["occurrence_end"]) === "2030-01-01 11:00", JSON.stringify(items));

  const clash = await post(base, {
    op: "create", title: "撞车", start_at: "2030-01-01 10:30", end_at: "2030-01-01 11:30",
  });
  const conflicts = ((clash["event"] as Dict)?.["_conflicts"] as Dict[]) ?? [];
  check("冲突检测", clash["ok"] === true && conflicts.length === 1
    && conflicts[0]?.["id"] === eid, JSON.stringify(conflicts));

  const noTitle = await post(base, { op: "create", title: "  ", start_at: "2030-01-03 10:00" });
  check("标题为空 400", noTitle["__status"] === 400
    && noTitle["error"] === "标题不能为空", JSON.stringify(noTitle));
  const badTime = await post(base, { op: "create", title: "x", start_at: "明天" });
  check("时间无法识别 400", badTime["__status"] === 400
    && badTime["error"] === "开始时间无法识别", JSON.stringify(badTime));
  const badEnd = await post(base, {
    op: "create", title: "x", start_at: "2030-01-03 10:00", end_at: "2030-01-03 09:00",
  });
  check("结束早于开始 400", badEnd["__status"] === 400
    && badEnd["error"] === "结束时间必须晚于开始时间", JSON.stringify(badEnd));

  // ---- 更新 ----
  const upd = await post(base, { op: "update", id: eid, title: "体检（改）", location: "新医院" });
  check("更新日程", upd["ok"] === true
    && (upd["event"] as Dict)?.["title"] === "体检（改）"
    && (upd["event"] as Dict)?.["location"] === "新医院", JSON.stringify(upd));
  const updMiss = await post(base, { op: "update", id: "e_nope", title: "x" });
  check("更新不存在 404", updMiss["__status"] === 404, JSON.stringify(updMiss));
  const updNoId = await post(base, { op: "update", title: "x" });
  check("更新缺 id 400", updNoId["__status"] === 400, JSON.stringify(updNoId));

  // ---- 重复 + 单次改动 ----
  const rec = await post(base, {
    op: "create", title: "站会", start_at: "2030-01-07 09:00",
    end_at: "2030-01-07 10:00", rrule: "FREQ=WEEKLY;BYDAY=MO,WE",
  });
  const rid = String((rec["event"] as Dict)?.["id"] ?? "");
  const span = await post(base, {
    op: "range", start_at: "2030-01-07 00:00", end_at: "2030-01-21 00:00",
  });
  const recOcc = ((span["events"] as Dict[]) ?? []).filter((x) => x["id"] === rid)
    .map((x) => fmt(x["occurrence_at"]));
  check("每周重复展开", JSON.stringify(recOcc) === JSON.stringify([
    "2030-01-07 09:00", "2030-01-09 09:00", "2030-01-14 09:00", "2030-01-16 09:00",
  ]), JSON.stringify(recOcc));

  const wed = ((span["events"] as Dict[]) ?? [])
    .find((x) => x["id"] === rid && fmt(x["occurrence_at"]) === "2030-01-09 09:00") ?? {};
  const delOcc = await post(base, {
    op: "delete", id: rid, scope: "one", occurrence_at: wed["occurrence_at"],
  });
  check("删除单次", delOcc["ok"] === true, JSON.stringify(delOcc));
  const span2 = await post(base, {
    op: "range", start_at: "2030-01-07 00:00", end_at: "2030-01-21 00:00",
  });
  const recOcc2 = ((span2["events"] as Dict[]) ?? []).filter((x) => x["id"] === rid);
  check("单次已排除", recOcc2.length === 3, JSON.stringify(recOcc2.map((x) => fmt(x["occurrence_at"]))));

  const mon14 = recOcc2.find((x) => fmt(x["occurrence_at"]) === "2030-01-14 09:00") ?? {};
  const moved = await post(base, {
    op: "move_occurrence", id: rid, occurrence_at: mon14["occurrence_at"],
    start_at: "2030-01-15 15:00", end_at: "2030-01-15 16:00",
  });
  check("移动单次", moved["ok"] === true
    && String((moved["event"] as Dict)?.["rrule"]) === ""
    && fmt((moved["event"] as Dict)?.["start_at"]) === "2030-01-15 15:00",
    JSON.stringify(moved));
  const span3 = await post(base, {
    op: "range", start_at: "2030-01-14 00:00", end_at: "2030-01-17 00:00",
  });
  const after = (span3["events"] as Dict[]) ?? [];
  check("移动后区间", after.length === 2
    && after.some((x) => x["id"] === rid && fmt(x["occurrence_at"]) === "2030-01-16 09:00")
    && after.some((x) => fmt(x["occurrence_at"]) === "2030-01-15 15:00"),
    JSON.stringify(after.map((x) => [x["id"], fmt(x["occurrence_at"])])));

  // ---- ICS ----
  const ics = await post(base, { op: "ics_export" });
  const text = String(ics["ics"] ?? "");
  check("导出 ICS", ics["ok"] === true && text.startsWith("BEGIN:VCALENDAR")
    && text.includes("RRULE:FREQ=WEEKLY;BYDAY=MO,WE")
    && text.includes("EXDATE:20300109T090000")
    && text.includes(`UID:${rid}@galgame-monster`) && text.endsWith("\r\n"),
    text.slice(0, 200));

  const importText = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "SUMMARY:导入日程",
    "DTSTART:20300102T100000", "DTEND:20300102T110000", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const imp = await post(base, { op: "ics_import", text: importText });
  check("导入 ICS", imp["ok"] === true && imp["created"] === 1
    && imp["skipped"] === 0, JSON.stringify(imp));
  const imp2 = await post(base, { op: "ics_import", text: importText });
  check("重复导入去重", imp2["created"] === 0 && imp2["skipped"] === 1, JSON.stringify(imp2));
  const impEmpty = await post(base, { op: "ics_import", text: "  " });
  check("空导入 400", impEmpty["__status"] === 400
    && impEmpty["error"] === "没有可导入的内容", JSON.stringify(impEmpty));

  // ---- 清理 ----
  await post(base, {
    op: "create", title: "过期", start_at: "2020-01-01 10:00", end_at: "2020-01-01 11:00",
  });
  const cleanupRes = await post(base, { op: "cleanup", before: "2021-01-01 00:00" });
  check("清理过期", cleanupRes["ok"] === true && Number(cleanupRes["removed"] ?? 0) >= 1,
    JSON.stringify(cleanupRes));

  const today = await post(base, { op: "today" });
  check("今日日程", today["ok"] === true && Array.isArray(today["events"]),
    JSON.stringify(today));

  const badRange = await post(base, {
    op: "range", start_at: "2030-01-02 00:00", end_at: "2030-01-01 00:00",
  });
  check("区间倒置 400", badRange["__status"] === 400
    && badRange["error"] === "结束时间必须晚于开始时间", JSON.stringify(badRange));

  const unknown = await post(base, { op: "nope" });
  check("未知操作 400", unknown["__status"] === 400, JSON.stringify(unknown));

  if (failures.length) {
    console.log("FAIL calendar-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   calendar-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});

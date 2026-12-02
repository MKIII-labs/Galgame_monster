/**
 * 研究台账满额回归（TS 单侧）：
 * 台账已有 200 条详情时，新搜索仍要返回带编号的参考资料，不能变成空壳。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/search-ledger.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-search-ledger-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "research"), { recursive: true });
mkdirSync(resolve(dataDir, "cache"), { recursive: true });
process.env.GM_DATA_DIR = dataDir;

const SID = "s_ledger_full";
const oldSources = Array.from({ length: 200 }, (_, i) => ({
  n: i + 1,
  url: `https://old.test/p${i + 1}`,
  title: `旧来源 ${i + 1}`,
  site: "old.test",
  snippet: "",
  published_at: "",
  evidence: [],
  query: "历史检索",
}));
writeFileSync(
  resolve(dataDir, "research", `${SID}.json`),
  JSON.stringify({ sources: oldSources, gaps: [], claims: [], searches: 23 }, null, 2),
  "utf8",
);

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    return Response.json({
      code: 200,
      data: {
        webPages: {
          value: [
            {
              name: "新来源 A", url: "https://new.test/a?utm_source=x",
              siteName: "new.test", summary: "A 的摘要",
            },
            {
              name: "新来源 B", url: "https://new.test/b",
              siteName: "new.test", summary: "B 的摘要",
            },
            {
              name: "新来源 A 的重复链接", url: "https://new.test/a",
              siteName: "new.test", summary: "同一页",
            },
          ],
        },
      },
    });
  },
});

const { runSearchFlow } = await import(
  "../../apps/server/src/domain/searchFlow.ts"
);
const research = await import("../../apps/server/src/domain/research.ts");

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  const cfg: Record<string, unknown> = {
    search_provider: "bocha",
    search_url: `http://127.0.0.1:${stub.port}`,
    search_api_key: "test-key",
    search_count: 3,
    search_merged_max: 12,
    search_fetch: false,
    search_cache_enabled: false,
    search_research_enabled: false,
  };
  const events: Array<Record<string, unknown>> = [];
  const r = await runSearchFlow(["台账满额测试"], {
    sid: SID,
    cfg,
    emit: (ev) => events.push(ev),
    userText: "台账满额测试",
  });

  const nums = r.items.map((it) => Number(it["n"]));
  check("搜索成功", r.ok === true, JSON.stringify(r.text.slice(0, 120)));
  check("返回 2 条命中（同页不同跟踪参数已合并）", r.items.length === 2, String(r.items.length));
  check("编号从 201 继续", nums.join(",") === "201,202", nums.join(","));
  check("正文带编号条目", r.text.includes("[201]") && r.text.includes("new.test/a"),
    r.text.slice(0, 200));
  check("正文不是空壳", r.text.includes("A 的摘要"), r.text.slice(0, 200));
  check("sources 事件非空", events.some((e) => e["type"] === "sources"
    && Array.isArray(e["items"]) && (e["items"] as unknown[]).length === 2));

  const stats = research.get(SID).stats();
  check("索引记录全部来源", stats.sources === 202, JSON.stringify(stats));
  check("详情只留 200 条", research.get(SID).sources.length === 200,
    String(research.get(SID).sources.length));

  if (failures.length) {
    console.log("FAIL search-ledger");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   search-ledger");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    stub.stop(true);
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

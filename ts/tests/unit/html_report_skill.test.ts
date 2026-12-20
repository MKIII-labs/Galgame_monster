/**
 * P0 html-report Skill：预设完整性、GM 格式校验、资产播种与 skill_asset 复制。
 */
import { expect, test } from "bun:test";
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { lintText, parse } from "../../apps/server/src/domain/skills.ts";

type Dict = Record<string, unknown>;

const REPO = resolve(import.meta.dir, "../../..");
const SKILL = resolve(REPO, "resources/presets/skills/html-report");
const SKILL_TS = resolve(REPO, "ts/apps/server/src/domain/skills.ts");

test("预设 SKILL.md 满足 GM 格式：长度 / frontmatter / lint 无 error", () => {
  const raw = readFileSync(resolve(SKILL, "SKILL.md"), "utf8");
  const { meta, body } = parse(raw);
  expect(meta["name"]).toBe("html-report");
  expect(String(meta["description"] ?? "").length).toBeGreaterThan(0);
  expect(String(meta["description"] ?? "").length).toBeLessThanOrEqual(160);
  expect(String(meta["keywords"] ?? "").length).toBeGreaterThan(0);
  expect(String(meta["when_not"] ?? "").length).toBeGreaterThan(0);
  expect(body.length).toBeLessThanOrEqual(8000);
  const issues = lintText(raw, "html-report");
  expect(issues.filter((x) => x["level"] === "error")).toEqual([]);
});

test("预设资产齐全：模板 / ECharts / Mermaid / 字体 / references", () => {
  expect(existsSync(resolve(SKILL, "assets/template/report.html"))).toBe(true);
  expect(statSync(resolve(SKILL, "assets/js/echarts.min.js")).size).toBeGreaterThan(500_000);
  expect(statSync(resolve(SKILL, "assets/js/mermaid.min.js")).size).toBeGreaterThan(1_000_000);
  const fonts = readdirSync(resolve(SKILL, "canvas-fonts")).filter((n) => n.endsWith(".ttf"));
  expect(fonts.length).toBeGreaterThanOrEqual(20);
  const refs = readdirSync(resolve(SKILL, "references"));
  for (const name of [
    "report-plan.md", "design-system.md", "charts-echarts.md",
    "diagrams-mermaid.md", "images-and-sources.md", "diagram-mermaid-flowchart.md",
  ]) {
    expect(refs.includes(name)).toBe(true);
  }
});

test("新数据目录播种 html-report 时会把资产一并复制，skill_asset 可复制且拒绝越界", () => {
  const tmp = mkdtempSync(join(tmpdir(), "gm-html-report-"));
  const dataDir = join(tmp, "data");
  const sandbox = join(tmp, "sandbox");
  try {
    const script = `
(async () => {
  const sk = await import(${JSON.stringify(pathToFileURL(SKILL_TS).href)});
  const copied = sk.seedDefaults();
  const it = sk.getSkill("html-report");
  const okCopy = sk.copySkillAsset(
    "html-report", "assets/js/echarts.min.js", ${JSON.stringify(sandbox)}, "r/_shared/js/echarts.min.js"
  );
  const badSrc = sk.copySkillAsset(
    "html-report", "../../SKILL.md", ${JSON.stringify(sandbox)}, "r/x.txt"
  );
  const badDest = sk.copySkillAsset(
    "html-report", "assets/js/echarts.min.js", ${JSON.stringify(sandbox)}, "../outside.js"
  );
  console.log(JSON.stringify({
    copied, found: Boolean(it), assets: sk.skillAssetFiles("html-report").length,
    okCopy, badSrc, badDest,
  }));
})();
`;
    const res = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, GM_ROOT: REPO, GM_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = res.stdout.toString();
    const err = res.stderr.toString();
    expect(err).toBe("");
    const last = out.trim().split(/\r?\n/).pop() || "{}";
    const got = JSON.parse(last) as Dict;
    expect(Number(got["copied"] || 0)).toBeGreaterThanOrEqual(1);
    expect(got["found"]).toBe(true);
    expect(Number(got["assets"] || 0)).toBeGreaterThan(20);
    expect(String(got["okCopy"])).toContain("已复制 Skill 资产");
    expect(String(got["badSrc"])).toContain("资产路径不合法");
    expect(String(got["badDest"])).toContain("不能包含 ..");
    expect(existsSync(join(dataDir, "skills/html-report/assets/js/echarts.min.js"))).toBe(true);
    expect(existsSync(join(sandbox, "r/_shared/js/echarts.min.js"))).toBe(true);
    expect(statSync(join(sandbox, "r/_shared/js/echarts.min.js")).size)
      .toBe(statSync(resolve(SKILL, "assets/js/echarts.min.js")).size);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

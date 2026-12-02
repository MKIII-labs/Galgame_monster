/** 内置静态发布：复制过滤、URL 可访问、停止。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "gm-deploy-"));
process.env.GM_DATA_DIR = join(root, "data");

const fail: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) fail.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  const src = join(root, "src");
  mkdirSync(join(src, "sub"), { recursive: true });
  mkdirSync(join(src, ".git"), { recursive: true });
  mkdirSync(join(src, "node_modules"), { recursive: true });
  writeFileSync(join(src, "index.html"), "<h1>hello</h1>");
  writeFileSync(join(src, "sub", "a.txt"), "AAA");
  writeFileSync(join(src, ".secret"), "hidden");
  writeFileSync(join(src, ".git", "config"), "git");
  writeFileSync(join(src, "node_modules", "x.js"), "npm");

  const { publishSite, listSites, stopSite } = await import(
    "../../apps/server/src/domain/deploy.ts"
  );
  try {
    const site = publishSite(src, "demo", 0, "src");
    check("文件数（跳过隐藏 / .git / node_modules）", Number(site["files"]) === 2, String(site["files"]));
    check("有 index", site["has_index"] === true);
    check("本机 URL", String(site["url"]).includes("127.0.0.1"), String(site["url"]));
    const running = listSites().find((s) => s["id"] === site["id"]);
    check("运行中", Boolean(running?.["running"]));

    const base = String(site["url"]);
    const idx = await fetch(base);
    check("首页 200", idx.status === 200, String(idx.status));
    check("首页内容", (await idx.text()).includes("hello"));
    const sub = await fetch(base + "sub/a.txt");
    check("子目录文件", (await sub.text()) === "AAA");
    check("隐藏文件 404", (await fetch(base + ".secret")).status === 404);
    check("node_modules 404", (await fetch(base + "node_modules/x.js")).status === 404);
    check("缺失文件 404", (await fetch(base + "missing.txt")).status === 404);

    check("停止站点", stopSite(site["id"])["ok"] === true);
  } finally {
    for (const s of listSites()) if (s["running"]) stopSite(s["id"]);
    rmSync(root, { recursive: true, force: true });
  }
  if (fail.length) {
    for (const f of fail) console.error("FAIL " + f);
    console.log(`${0} pass / ${fail.length} fail`);
    process.exit(1);
  }
  console.log("11 pass / 0 fail");
}

await main();

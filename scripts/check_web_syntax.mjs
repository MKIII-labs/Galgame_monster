#!/usr/bin/env node
// 前端自有 JS 语法检查：遍历 web/（排除 vendor）与 scripts/ 下的 .js/.mjs，
// 逐个执行 node --check，防止浏览器脚本语法错误漏到运行时。
import { readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["vendor", "node_modules", ".git"]);

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(js|mjs)$/i.test(name)) out.push(full);
  }
}

const files = [];
walk(join(ROOT, "web"), files);
walk(join(ROOT, "scripts"), files);

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (e) {
    failed += 1;
    console.error("语法错误：" + relative(ROOT, file));
    console.error(String(e.stderr || e.message || "").slice(0, 800));
  }
}
if (failed) {
  console.error(`\nWeb JS 语法检查失败：${failed}/${files.length}`);
  process.exit(1);
}
console.log(`Web JS 语法检查通过：${files.length} 个文件`);

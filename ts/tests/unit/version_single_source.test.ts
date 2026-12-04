/**
 * 版本单一源：根目录 version.json 必须与 TS / Electron 壳保持一致。
 * Python 侧（app/store.py、main.py）在 pytest 的 test_version_single_source.py 里校验。
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { APP_VERSION } from "../../packages/shared/src/paths.ts";

// 不依赖 GM_ROOT：测试进程可能被其它用例指到临时目录。
const REPO = resolve(import.meta.dir, "../../..");

test("version.json 是唯一源，TS 与 Electron 壳跟随", () => {
  const raw = JSON.parse(readFileSync(resolve(REPO, "version.json"), "utf8")) as {
    version?: string;
  };
  expect(raw.version).toBe(APP_VERSION);

  const desktop = JSON.parse(readFileSync(resolve(REPO, "desktop", "package.json"), "utf8")) as {
    version?: string;
  };
  expect(desktop.version).toBe(APP_VERSION);

  const lock = JSON.parse(
    readFileSync(resolve(REPO, "desktop", "package-lock.json"), "utf8"),
  ) as { version?: string; packages?: Record<string, { version?: string }> };
  expect(lock.version).toBe(APP_VERSION);
  expect(lock.packages?.[""]?.version).toBe(APP_VERSION);
});

/** 阅读器缓存淘汰与会话备份保留份数。 */
import { expect, test } from "bun:test";
import {
  mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pruneReaderCache, pruneSessionBackups,
} from "../../apps/server/src/domain/cachePrune.ts";

function temp(): string {
  return mkdtempSync(join(tmpdir(), "gm-cache-"));
}

test("pruneReaderCache：超龄缓存被删，exports 保留", () => {
  const root = temp();
  try {
    const doc = join(root, "reader", "doc_a");
    mkdirSync(join(doc, "crops"), { recursive: true });
    mkdirSync(join(doc, "exports"), { recursive: true });
    writeFileSync(join(doc, "ts-blocks-v1.json"), "x".repeat(100));
    writeFileSync(join(doc, "exports", "a.pdf"), "keep");
    const old = (Date.now() - 120 * 86400_000) / 1000;
    utimesSync(join(doc, "ts-blocks-v1.json"), old, old);

    const res = pruneReaderCache(root, 1024 * 1024 * 1024, 90 * 86400_000);
    expect(res["removed"]).toBe(1);
    expect(res["freed"]).toBe(100);
    // 缓存清空但还有导出文件，目录必须留着
    expect(readdirSync(doc)).toEqual(["exports"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pruneReaderCache：没超龄时按总大小淘汰最久未用的", () => {
  const root = temp();
  try {
    const oldDoc = join(root, "reader", "doc_old");
    const newDoc = join(root, "reader", "doc_new");
    mkdirSync(oldDoc, { recursive: true });
    mkdirSync(newDoc, { recursive: true });
    writeFileSync(join(oldDoc, "t_zh.json"), "x".repeat(100));
    writeFileSync(join(newDoc, "glossary_zh.json"), "x".repeat(100));
    const old = (Date.now() - 10 * 86400_000) / 1000;
    utimesSync(join(oldDoc, "t_zh.json"), old, old);

    const res = pruneReaderCache(root, 150, 90 * 86400_000);
    expect(res["removed"]).toBe(1);
    expect(res["freed"]).toBe(100);
    expect(readdirSync(join(root, "reader"))).toEqual(["doc_new"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pruneSessionBackups：每个前缀只留最近 2 份", () => {
  const root = temp();
  try {
    const names = [
      "sessions.json.bak-20260101-000000",
      "sessions.json.bak-20260102-000000",
      "sessions.json.bak-20260103-000000",
      "sessions.json.bak-20260104-000000",
      "session_store.bak-20260101-000000",
      "session_store.bak-20260102-000000",
      "session_store.bak-20260103-000000",
    ];
    for (const n of names) writeFileSync(join(root, n), "x".repeat(10));

    const res = pruneSessionBackups(root);
    expect(res["removed"]).toBe(3);
    expect(res["freed"]).toBe(30);
    expect(readdirSync(root).sort()).toEqual([
      "session_store.bak-20260102-000000",
      "session_store.bak-20260103-000000",
      "sessions.json.bak-20260103-000000",
      "sessions.json.bak-20260104-000000",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

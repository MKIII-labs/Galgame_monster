/**
 * 收尾贴底冻结（web/follow.js）：
 * 提醒卡这类非本轮内容插入后，settleChatBottom 的定时拍子不能再把
 * 刚渲染好的答案顶出视口；hold 过期后恢复正常的贴底校准。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface Follow {
  settleChatBottom: (delays?: number[]) => void;
  holdChatScroll: (ms: number) => void;
  setFollow: (f: unknown) => void;
}

function load(): Follow {
  const src = readFileSync(new URL("../../../web/follow.js", import.meta.url), "utf8");
  const win: Record<string, unknown> = { addEventListener: () => {} };
  const fn = new Function(
    "window", "document", "setTimeout", "Date",
    src + "\nreturn { settleChatBottom, holdChatScroll, setFollow: (f) => { CHAT_FOLLOW = f; } };",
  );
  return fn(win, { addEventListener: () => {} }, setTimeout, Date) as Follow;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("settleChatBottom：提醒插入后的贴底冻结", () => {
  test("冻结期内不贴底，到期后恢复", async () => {
    const f = load();
    let snaps = 0;
    f.setFollow({ isPinned: () => true, distance: () => 120, snap: () => { snaps += 1; } });
    f.holdChatScroll(60);
    f.settleChatBottom([0, 20, 40]);
    await sleep(80);
    expect(snaps).toBe(0);
    f.settleChatBottom([0]);
    await sleep(20);
    expect(snaps).toBe(1);
  });

  test("用户已上翻（未 pinned）时不贴底", async () => {
    const f = load();
    let snaps = 0;
    f.setFollow({ isPinned: () => false, distance: () => 900, snap: () => { snaps += 1; } });
    f.settleChatBottom([0, 10]);
    await sleep(40);
    expect(snaps).toBe(0);
  });
});

/**
 * 系统通知文案（web/auto.js 的 mdToPlain / notifyTitle / sessionLabel）：
 * Windows 系统通知（Electron Notification → Toast）只有纯文本通道，
 * **加粗**、###、代码围栏、[链接](url)、表格竖线都会原样露出来，
 * 必须在这里压成一句话再交给主进程。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface Helpers {
  mdToPlain: (text: unknown, max?: number) => string;
  notifyTitle: (subject: unknown, event: unknown) => string;
  sessionLabel: (sid: unknown) => string;
}

function loadAuto(state?: unknown): Helpers {
  const src = readFileSync(new URL("../../../web/auto.js", import.meta.url), "utf8");
  const win: Record<string, unknown> = { addEventListener: () => {} };
  const doc = {
    hidden: false,
    hasFocus: () => true,
    addEventListener: () => {},
    getElementById: () => null,
  };
  const fn = new Function(
    "window", "document", "state",
    src + "\nreturn { mdToPlain, notifyTitle, sessionLabel };",
  );
  return fn(win, doc, state) as Helpers;
}

describe("mdToPlain：通知正文压成纯文本", () => {
  const { mdToPlain } = loadAuto();

  test("去掉加粗、行内代码、删除线", () => {
    expect(mdToPlain("**结论**：`npm i` 已经~~跑过~~了", 60)).toBe("结论：npm i 已经跑过了");
  });

  test("标题 / 引用 / 列表标记不残留", () => {
    expect(mdToPlain("### 标题\n> 引用一行\n- 第一项\n1. 第二项", 80))
      .toBe("标题 引用一行 第一项 第二项");
  });

  test("链接只留文字，图片压成占位", () => {
    expect(mdToPlain("见[文档](https://example.com/a)与![](x.png)", 80))
      .toBe("见文档与 [图片]");
  });

  test("代码围栏整体压成 [代码]，不泄露代码内容", () => {
    const out = mdToPlain("先跑这段：\n```js\nconst a = 1;\n```\n再继续", 80);
    expect(out).toBe("先跑这段： [代码] 再继续");
  });

  test("表格只留单元格文字", () => {
    expect(mdToPlain("| 名称 | 状态 |\n|---|---|\n| 构建 | 通过 |", 80))
      .toBe("名称 状态 构建 通过");
  });

  test("snake_case 与算式不被当成强调标记", () => {
    expect(mdToPlain("改 my_file_name.js 里的 2*3*4", 60)).toBe("改 my_file_name.js 里的 2*3*4");
  });

  test("超长按句读截断并补省略号", () => {
    const long = "第一句比较长的内容需要超过十八个字符才好判断。" + "后面还有很多内容".repeat(20);
    const out = mdToPlain(long, 30);
    expect(out.startsWith("第一句")).toBe(true);
    expect(out).not.toContain("后面");
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(31);
  });

  test("HTML 标签与实体不残留", () => {
    expect(mdToPlain("<b>完成</b> &amp; 已保存&nbsp;", 40)).toBe("完成 & 已保存");
  });
});

describe("notifyTitle：对象 · 事件", () => {
  const { notifyTitle } = loadAuto();

  test("正常拼装", () => {
    expect(notifyTitle("重构通知", "输出完成")).toBe("重构通知 · 输出完成");
  });

  test("没有对象时只留事件", () => {
    expect(notifyTitle("", "完成")).toBe("完成");
    expect(notifyTitle(null, "完成")).toBe("完成");
  });

  test("对象里的 Markdown 标记先压掉", () => {
    expect(notifyTitle("**星号**会话", "完成")).toBe("星号会话 · 完成");
  });

  test("对象过长截断，事件保留", () => {
    const out = notifyTitle("很长的会话名字超过十四个字了吧", "完成");
    expect(out.endsWith(" · 完成")).toBe(true);
    expect(out).toContain("…");
  });
});

describe("sessionLabel：通知标题里的会话名", () => {
  test("取侧栏标题", () => {
    const { sessionLabel } = loadAuto({
      sessions: { sessions: [{ id: "s1", title: "重构通知" }], current: "s1" },
    });
    expect(sessionLabel("s1")).toBe("重构通知");
  });

  test("查不到时给中性称呼", () => {
    const { sessionLabel } = loadAuto({ sessions: { sessions: [], current: "s1" } });
    expect(sessionLabel("s9")).toBe("未命名会话");
  });

  test("state 未就绪也不抛异常", () => {
    const { sessionLabel } = loadAuto();
    expect(sessionLabel("s1")).toBe("未命名会话");
  });
});

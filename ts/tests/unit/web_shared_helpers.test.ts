/**
 * 前端共享层回归：common.js（鉴权/SSE/下载复制基础）、markdown.js、anno-kit.js、graph-view.js。
 * 浏览器脚本没有模块导出，这里用 vm 在同一上下文中按页面加载顺序执行后断言。
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function makeContext(extra: Record<string, unknown> = {}): Record<string, any> {
  const ctx: Record<string, any> = {
    console,
    setTimeout,
    clearTimeout,
    Response,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    ...extra,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  return ctx;
}

function loadScript(ctx: Record<string, unknown>, rel: string): void {
  const file = new URL(`../../../web/${rel}`, import.meta.url);
  vm.runInContext(readFileSync(file, "utf8"), ctx as vm.Context);
}

test("common.js：鉴权头与 SSE 解析", async () => {
  const ctx = makeContext();
  loadScript(ctx, "common.js");
  ctx.__TOKEN__ = "tok-1";
  expect(ctx.authHeaders({ "Content-Type": "application/json" }))
    .toEqual({ "Content-Type": "application/json", "X-Auth-Token": "tok-1" });
  expect(ctx.authHeaders()).toEqual({ "X-Auth-Token": "tok-1" });

  const part = ctx.sseSplit('data: {"a":1}\n\ndata: {"b":', false);
  expect(part.events).toEqual([{ a: 1 }]);
  expect(part.rest).toBe('data: {"b":');
  const rest = ctx.sseSplit(part.rest + '2}\n\n', false);
  expect(rest.events).toEqual([{ b: 2 }]);
  expect(ctx.sseSplit(": ping\r\n\r\ndata: {\"ok\":true}\r\n\r\n", false).events)
    .toEqual([{ ok: true }]);

  const enc = new TextEncoder();
  const res = new Response(new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"n":1}\n\ndata: {"n":'));
      c.enqueue(enc.encode('2}\n\n'));
      c.close();
    },
  }));
  const seen: unknown[] = [];
  await ctx.readSSE(res, (obj: unknown) => { seen.push(obj); });
  expect(seen).toEqual([{ n: 1 }, { n: 2 }]);

  const res2 = new Response(new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n'));
      c.close();
    },
  }));
  const stopped: unknown[] = [];
  await ctx.readSSE(res2, (obj: { n: number }) => {
    stopped.push(obj);
    return obj.n === 2 ? false : undefined;
  });
  expect(stopped).toEqual([{ n: 1 }, { n: 2 }]);
});

test("markdown.js：共享 Markdown 渲染（移动端复用同一份）", () => {
  const ctx = makeContext();
  loadScript(ctx, "common.js");
  loadScript(ctx, "markdown.js");
  const src = [
    "# 标题", "", "**粗体** 和 `code`", "",
    "| A | B |", "|---|---|", "| 1 | 2 |", "",
    "```js", "console.log(1)", "```", "",
    "- 项目", "", "![图](local.png)", "", "[链接](https://example.com)",
  ].join("\n");
  const html = String(ctx.safeRenderMarkdown(src));
  expect(html).toMatch(/<h1[^>]*>标题<\/h1>/);
  expect(html).toContain("<table");
  expect(html).toContain("code-block");
  expect(html).toContain("md-img-sandbox");
  expect(html).toContain("<li>");
});

test("markdown.js：加粗预算 / 中文行内代码 / 长文件链接缩短", () => {
  const ctx = makeContext();
  loadScript(ctx, "common.js");
  loadScript(ctx, "markdown.js");
  const inline = String(ctx.safeRenderMarkdown("**粗体** 和 `代码` 以及 `calc.py`"));
  expect(inline).toContain("<strong>粗体</strong>");
  expect(inline).not.toContain('<code class="inline">代码</code>');
  expect(inline).toContain('<code class="inline">calc.py</code>');
  const diluted = String(ctx.safeRenderMarkdown(
    "**一** **二** 普通文字很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多",
  ));
  expect((diluted.match(/<strong>/g) || []).length).toBe(1);
  const longLink = String(ctx.safeRenderMarkdown(
    "[D:/very/long/path/to/project/src/calculator.py](file:///D:/very/long/path/to/project/src/calculator.py#L12-L18)",
  ));
  expect(longLink).toContain("calculator.py:12-18</a>");
  expect(longLink).not.toContain(">D:/very/long");
});

test("markdown.js：过滤空标题，多余 H1 降为 H2", () => {
  const ctx = makeContext();
  loadScript(ctx, "common.js");
  loadScript(ctx, "markdown.js");
  const html = String(ctx.safeRenderMarkdown(
    "## 完成\n\n# 第一标题\n\n# 完成\n\n### 已完成\n\n# 第二标题\n\n## 小节",
  ));
  expect(html).not.toContain(">完成</h");
  expect(html).not.toContain(">已完成</h");
  expect(html).toMatch(/<h1[^>]*>第一标题<\/h1>/);
  expect(html).toMatch(/<h2[^>]*>第二标题<\/h2>/);
  expect((html.match(/<h1/g) || []).length).toBe(1);
  expect(html).toMatch(/<h2[^>]*>小节<\/h2>/);
});

test("anno-kit.js：三端批注路由适配与展示工具", async () => {
  const ctx = makeContext();
  loadScript(ctx, "common.js");
  loadScript(ctx, "markdown.js");
  const calls: Array<{ path: string; body: unknown }> = [];
  ctx.api = async (path: string, body: unknown) => {
    calls.push({ path, body });
    return { ok: true, path };
  };
  loadScript(ctx, "anno-kit.js");
  await ctx.AnnoKit.list("note", { path: "a.md" });
  await ctx.AnnoKit.save("reader", { path: "a.pdf", quote: "x" });
  await ctx.AnnoKit.remove("reader", { path: "a.pdf", id: "1" });
  await ctx.AnnoKit.save("doc", { path: "a.ts", quote: "y" });
  expect(calls.map((c) => c.path)).toEqual([
    "/api/notes/anno/list",
    "/api/reader/anno/save",
    "/api/reader/anno/delete",
    "/api/anno/save",
  ]);
  expect(ctx.AnnoKit.kindLabel({ kind: "qa" })).toBe("问答");
  expect(ctx.AnnoKit.kindLabel({ kind: "highlight" })).toBe("高亮");
  expect(ctx.AnnoKit.quoteHtml("<x>")).toBe("“&lt;x&gt;”");
  expect(String(ctx.AnnoKit.bodyHtml("**粗体**"))).toContain("<strong>");
});

test("graph-view.js：知识库与笔记图谱共享主题和语言表", () => {
  const ctx = makeContext({
    isDarkTheme: () => true,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    document: { documentElement: {} },
  });
  loadScript(ctx, "graph-view.js");
  const th = ctx.graphTheme();
  expect(th.dark).toBe(true);
  expect(th.nodeBg).toBe("#3a3f48");
  expect(ctx.graphNodeColor(null, th).background).toBe(th.nodeBg);
  expect(vm.runInContext("VIS_LOCALES.cn.close", ctx)).toBe("关闭");
  expect(vm.runInContext("VIS_LOCALES.en.close", ctx)).toBe("Close");
});

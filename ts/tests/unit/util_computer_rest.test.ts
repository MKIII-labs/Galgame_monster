/**
 * Computer Use 其余模块（policy / snapshot / cdp / browser / actions / trace /
 * shots / stop / index）的单测。
 *
 * 全部使用注入依赖：浏览器进程用假 spawner / 假 fetch，CDP 用 rpc 通道，
 * 不会启动真实浏览器，也不会操作桌面。
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CDP, CDPError } from "../../apps/server/src/domain/computer/cdp.ts";
import * as actions from "../../apps/server/src/domain/computer/actions.ts";
import * as browser from "../../apps/server/src/domain/computer/browser.ts";
import * as index from "../../apps/server/src/domain/computer/index.ts";
import * as policy from "../../apps/server/src/domain/computer/policy.ts";
import * as session from "../../apps/server/src/domain/computer/session.ts";
import * as shots from "../../apps/server/src/domain/computer/shots.ts";
import * as snapshot from "../../apps/server/src/domain/computer/snapshot.ts";
import * as stop from "../../apps/server/src/domain/computer/stop.ts";
import * as trace from "../../apps/server/src/domain/computer/trace.ts";

type Dict = Record<string, unknown>;

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  policy.setConfigProvider(null);
  policy.setOwnPortProvider(null);
  policy.clearSession();
  browser.configureBrowser(null);
  browser.resetBrowserState();
  snapshot.clearElementCache();
  index.setConfigProvider(null);
  index.resetAutoShot();
  session.reset();
  trace.reset();
  stop.clear();
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* Windows 上临时目录偶尔延迟释放 */
    }
  }
});

// ---------------------------------------------------------------- policy

test("policy：站点档位、白名单、内置禁区与会话授权", () => {
  policy.setConfigProvider(() => ({ computer_site_mode: "ask", computer_sites: [] }));
  expect(policy.check("https://example.com/a")).toEqual([
    "ask", "站点 example.com 尚未授权（设置 → Computer Use 可加入白名单）",
  ]);
  expect(policy.check("https://icbc.com.cn/", null, true)[0]).toBe("deny");
  expect(policy.check("https://foo.icbc.com.cn/")[0]).toBe("deny");
  expect(policy.check("https://user:pass@example.com/")[0]).toBe("deny");
  expect(policy.check("ftp://example.com/")[0]).toBe("deny");
  expect(policy.check("javascript:alert(1)")[0]).toBe("deny");

  policy.setConfigProvider(() => ({
    computer_site_mode: "ask",
    computer_sites: ["*.example.com"],
    computer_extra_block: "blocked.com",
  }));
  expect(policy.check("https://a.example.com/x")[0]).toBe("allow");
  expect(policy.check("https://blocked.com/x")[0]).toBe("deny");

  policy.setConfigProvider(() => ({ computer_site_mode: "ask", computer_sites: [] }));
  policy.grantSession("example.com");
  expect(policy.check("https://example.com/x")[0]).toBe("allow");
});

test("policy：auto 档位只拦可疑地址，自身端口始终拒绝", () => {
  policy.setConfigProvider(() => ({ computer_site_mode: "auto" }));
  expect(policy.check("https://example.com/")[0]).toBe("allow");
  expect(policy.check("http://example.com/")[0]).toBe("ask");
  expect(policy.check("https://10.0.0.1/")[0]).toBe("ask");
  expect(policy.check("https://localhost/")[0]).toBe("allow");

  policy.setOwnPortProvider(() => 8080);
  policy.setConfigProvider(() => ({ computer_site_mode: "allow" }));
  expect(policy.check("http://127.0.0.1:8080/x")[0]).toBe("deny");

  expect(policy.siteMode({ computer_site_mode: "ask" })).toBe("ask");
  expect(policy.siteMode({
    computer_site_mode: "ask", computer_browser_unrestricted: true,
  })).toBe("allow");
  expect(policy.siteMode({})).toBe("ask");
});

test("policy：file:// 只允许沙箱内 HTML，urlOfFile 处理盘符与空格", () => {
  const dir = tempDir("gm-policy-");
  writeFileSync(join(dir, "a.html"), "<html></html>");
  writeFileSync(join(dir, "a.txt"), "x");
  policy.setConfigProvider(() => ({ computer_site_mode: "ask" }));

  const html = policy.urlOfFile(join(dir, "a.html"));
  expect(html.startsWith("file:///")).toBe(true);
  expect(policy.check(html, dir)[0]).toBe("ask");
  expect(policy.check(policy.urlOfFile(join(dir, "a.txt")), dir)[0]).toBe("deny");
  expect(policy.check(html, "")[0]).toBe("deny");

  const spaced = policy.urlOfFile("D:\\a b\\x.html");
  expect(spaced).toContain("a%20b");
  expect(policy.hostOf("https://a.b:8443/x")).toBe("a.b");
});

// ---------------------------------------------------------------- snapshot

test("snapshot.render：元素、画布、正文与分页提示", () => {
  const data: snapshot.SnapData = {
    title: "标题",
    url: "https://example.com",
    vw: 1280,
    vh: 800,
    scrollY: 10,
    scrollMax: 100,
    count: 3,
    start: 0,
    items: [
      {
        ref: 1, tag: "button", name: "确定", type: "button",
        x: 5, y: 6, w: 10, h: 10,
      },
      {
        ref: 2, tag: "input", name: "密码", type: "password",
        pass: true, disabled: true, x: 1, y: 2, w: 3, h: 4,
      },
    ],
    canvases: [{ id: "c", w: 300, h: 200 }],
    text: "正文",
  };
  const out = snapshot.render(data, 4000);
  expect(out).toContain("# 标题 · https://example.com");
  expect(out).toContain("视口 1280×800 · 滚动 10/100 · 可交互元素 3 个");
  expect(out).toContain("[1] button 「确定」");
  expect(out).toContain("密码框，禁止读取/填写");
  expect(out).toContain("禁用");
  expect(out).toContain("[canvas#c] 300×200");
  expect(out).toContain("正文摘要：");
  expect(out).toContain("共 3 个可交互元素");
  expect(snapshot.render(data, 20)).toContain("快照过长已截断");
});

// ---------------------------------------------------------------- cdp

test("cdp：rpc 通道、事件队列与关闭", async () => {
  const c = new CDP({
    rpc: async (method, params) => ({ method, echo: params }),
  });
  expect(await c.send("Runtime.evaluate", { expression: "1" })).toEqual({
    method: "Runtime.evaluate", echo: { expression: "1" },
  });
  c.feed("Page.loadEventFired", { a: 1 });
  c.feed("Page.loadEventFired", { a: 2 });
  expect(c.events("Page.loadEventFired")).toEqual([{ a: 1 }, { a: 2 }]);
  expect(await c.takeEvent("Page.loadEventFired")).toEqual({ a: 1 });
  expect(c.events("Page.loadEventFired")).toEqual([{ a: 2 }]);
  expect(await c.takeEvent("Page.loadEventFired", 0)).toEqual({ a: 2 });
  expect(await c.takeEvent("Page.loadEventFired", 0)).toBeNull();
  c.clearEvents();
  expect(c.events("Page.loadEventFired")).toEqual([]);
  c.close();
  await expect(c.send("X")).rejects.toThrow("调试连接已断开");
});

test("cdp：rpc 抛 CDPError 原样透出，其他异常包成命令失败", async () => {
  const domainError = new CDP({ rpc: async () => { throw new CDPError("boom"); } });
  await expect(domainError.send("Page.navigate")).rejects.toThrow(/boom/);
  const network = new CDP({ rpc: async () => { throw new Error("net"); } });
  await expect(network.send("Page.navigate")).rejects.toThrow(/Page.navigate 失败：net/);
});

// ---------------------------------------------------------------- browser

function fakeFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    for (const [part, body] of Object.entries(routes)) {
      if (url.includes(part)) {
        return new Response(JSON.stringify(body), { status: 200 });
      }
    }
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
}

test("browser：端口文件复用、页面过滤与扩展模式", async () => {
  const dir = tempDir("gm-browser-");
  writeFileSync(join(dir, "port.txt"), "9333");
  browser.configureBrowser({
    configProvider: () => ({ computer_backend: "local" }),
    stateDir: dir,
    portFile: join(dir, "port.txt"),
    fetch: fakeFetch({
      "/json/version": {},
      "/json/list": [
        {
          type: "page", id: "a", url: "https://x",
          webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/a",
        },
        { type: "page", id: "b", url: "devtools://devtools" },
        { type: "page", id: "c", url: "edge://settings" },
        { type: "service_worker", id: "d", url: "https://y" },
      ],
    }),
    sleep: async () => undefined,
  });
  expect(await browser.ensure()).toBe(9333);
  const pages = await browser.pages();
  expect(pages.map((p) => p["id"])).toEqual(["a"]);

  browser.configureBrowser({ configProvider: () => ({ computer_backend: "extension" }) });
  expect(browser.useExtension()).toBe(true);
  await expect(browser.ensure()).rejects.toThrow(/扩展未连接/);
});

test("browser：找不到浏览器时给出明确错误（不真的启动）", async () => {
  const dir = tempDir("gm-browser-miss-");
  browser.configureBrowser({
    configProvider: () => ({}),
    stateDir: dir,
    portFile: join(dir, "port.txt"),
    edgePath: () => "",
    portFree: async () => true,
    fetch: fakeFetch({}),
    sleep: async () => undefined,
  });
  await expect(browser.ensure()).rejects.toThrow(/没找到 Edge/);
});

test("browser：evaluate / capturePng（含失败重试）走注入连接", async () => {
  let shots = 0;
  const rpc = async (method: string): Promise<Dict> => {
    if (method === "Page.captureScreenshot") {
      shots += 1;
      if (shots === 1) throw new CDPError("timeout");
      return { data: "RETRY" };
    }
    return { result: { value: "ok" } };
  };
  browser.configureBrowser({ connProvider: () => new CDP({ rpc }) });
  expect(await browser.evaluate("1")).toBe("ok");
  expect(await browser.capturePng()).toBe("RETRY");
  expect(shots).toBe(2);
});

test("browser：navigate 返回最终地址与标题", async () => {
  const rpc = async (method: string, params: Dict): Promise<Dict> => {
    if (method === "Runtime.evaluate") {
      const expr = String(params["expression"] ?? "");
      if (expr === "document.readyState") return { result: { value: "complete" } };
      if (expr.startsWith("JSON.stringify")) {
        return { result: { value: JSON.stringify({ u: "https://final", t: "标题" }) } };
      }
    }
    return {};
  };
  browser.configureBrowser({ connProvider: () => new CDP({ rpc }), navWaitMs: 0 });
  expect(await browser.navigate("https://start")).toEqual(["https://final", "标题"]);
});

test("browser：setViewport 走 Emulation.setDeviceMetricsOverride，clearViewport 清除", async () => {
  const calls: string[] = [];
  const rpc = async (method: string, params: Dict): Promise<Dict> => {
    calls.push(method);
    if (method === "Runtime.evaluate") {
      return { result: { value: JSON.stringify({ w: 1440, h: 900 }) } };
    }
    if (method === "Emulation.setDeviceMetricsOverride") {
      expect(params["width"]).toBe(1440);
      expect(params["height"]).toBe(900);
      expect(params["mobile"]).toBe(false);
    }
    return {};
  };
  browser.configureBrowser({ connProvider: () => new CDP({ rpc }) });
  const v = await browser.setViewport({ width: 1440, height: 900, dpr: 1 });
  expect(v).toMatchObject({ width: 1440, height: 900, actualWidth: 1440, actualHeight: 900 });
  expect(calls).toContain("Emulation.setDeviceMetricsOverride");
  expect(browser.viewportState()).toMatchObject({ width: 1440, height: 900 });
  await browser.clearViewport();
  expect(calls).toContain("Emulation.clearDeviceMetricsOverride");
  expect(browser.viewportState()).toBeNull();
});

test("browser：tabsList / tabSelect 在本地模式下工作", async () => {
  const dir = tempDir("gm-browser-tabs-");
  writeFileSync(join(dir, "port.txt"), "9333");
  browser.configureBrowser({
    configProvider: () => ({ computer_backend: "local" }),
    stateDir: dir,
    portFile: join(dir, "port.txt"),
    fetch: fakeFetch({
      "/json/version": {},
      "/json/list": [
        { type: "page", id: "a", url: "https://a", title: "A" },
        { type: "page", id: "b", url: "https://b", title: "B" },
      ],
    }),
    connProvider: () => new CDP({ rpc: async () => ({}) }),
    sleep: async () => undefined,
  });
  await browser.ensure();
  const list = await browser.tabsList();
  expect(list.map((t) => t.id)).toEqual(["a", "b"]);
  expect(list[0]?.active).toBe(true);
  const picked = await browser.tabSelect("b");
  expect(picked.id).toBe("b");
  expect((await browser.tabsList()).find((t) => t.id === "b")?.active).toBe(true);
});

test("session：同一会话串行，另一个会话在租约内被拒绝", async () => {
  let releaseA: (v: string) => void = () => undefined;
  const a = session.withBrowser("s1", () => new Promise<string>((res) => { releaseA = res; }));
  await Promise.resolve();                       // 让 s1 先拿到租约
  const b = session.withBrowser("s2", async () => "b");
  releaseA("a");
  expect(await a).toBe("a");
  await expect(b).rejects.toThrow(/另一个会话/);
  session.release("s1");
  expect(await session.withBrowser("s2", async () => "ok")).toBe("ok");
});

// ---------------------------------------------------------------- actions

const ELEMENT: snapshot.ElementInfo = {
  tag: "button", type: "button", name: "确定", pass: false, disabled: false,
  x: 5, y: 6, w: 10, h: 10, options: null,
};

const SNAP: snapshot.SnapData = {
  title: "t", url: "https://example.com", vw: 1280, vh: 800,
  scrollY: 0, scrollMax: 0, count: 1,
  items: [{
    ref: 1, tag: "button", name: "确定", type: "button", x: 5, y: 6, w: 10, h: 10,
  }],
  canvases: [], text: "",
};

/** 按表达式内容返回元素信息 / 快照数据。 */
function actionRpc(element: snapshot.ElementInfo): (method: string, params: Dict) => Promise<Dict> {
  return async (method, params) => {
    if (method === "Runtime.evaluate") {
      const expr = String(params["expression"] ?? "");
      if (expr === "location.href") return { result: { value: "https://example.com" } };
      if (expr === "innerWidth") return { result: { value: 1280 } };
      if (expr === "innerHeight") return { result: { value: 800 } };
      if (expr.includes("function (ref, clear)")) return { result: { value: true } };
      if (expr.includes("function (ref) {")) return { result: { value: element } };
      if (expr.includes("function (start, limit) {")) return { result: { value: SNAP } };
    }
    return {};
  };
}

test("actions：click / type / scroll 走真实输入事件，密码框拒绝", async () => {
  browser.configureBrowser({ connProvider: () => new CDP({ rpc: actionRpc(ELEMENT) }) });
  expect(await actions.act("click", 1)).toContain("已点击 [1]「确定」");
  expect(await actions.act("type", 1, "abc")).toContain("输入 3 个字符");
  expect(await actions.act("scroll", null, 600)).toContain("已向下滚动 600 像素");

  const secret: snapshot.ElementInfo = { ...ELEMENT, name: "密码", pass: true };
  browser.configureBrowser({ connProvider: () => new CDP({ rpc: actionRpc(secret) }) });
  expect(await actions.act("type", 1, "x")).toContain("密码框");
  expect(await actions.act("fly")).toContain("不支持的动作");

  expect(await snapshot.collect(0, 10)).toMatchObject({ count: 1 });
  expect((await snapshot.element(1))?.name).toBe("密码");
});

test("actions.classify：未知动作 deny，密码框 deny，高危词 high", () => {
  expect(actions.classify("fly", null)).toEqual(["deny", "未知动作：fly"]);
  expect(actions.classify("scroll", 1)).toEqual(["low", ""]);
  expect(actions.classify("type", 1, { ...ELEMENT, pass: true }))
    .toEqual(["deny", "密码框禁止填写"]);
  const [risk, why] = actions.classify("click", 1, { ...ELEMENT, name: "确认支付" });
  expect(risk).toBe("high");
  expect(why).toContain("提交订单 / 删除 / 支付");
  expect(actions.classify("click", 999)).toEqual(["low", ""]);
});

// ---------------------------------------------------------------- index

test("index：开关、结构不足判断与自动截图防抖", async () => {
  index.setConfigProvider(() => ({}));
  expect(index.enabled()).toBe(false);
  expect(await index.dispatch("computer_open", { url: "https://x" }))
    .toContain("Computer Use 未开启");
  expect(index.judge("computer_open", { url: "https://x" }))
    .toEqual(["deny", "Computer Use 未开启", ""]);

  expect(index.poorBrowserStructure({ count: 0 })).toBe(true);
  expect(index.poorBrowserStructure({
    count: 1, vw: 100, vh: 100, canvases: [{ w: 80, h: 80 }],
  })).toBe(true);
  expect(index.poorBrowserStructure({ count: 1, vw: 100, vh: 100, canvases: [] }))
    .toBe(false);
  expect(index.poorDesktopStructure({ count: 0 })).toBe(true);
  expect(index.poorDesktopStructure({ count: 2 })).toBe(false);

  index.setConfigProvider(() => ({ computer_auto_shot: true }));
  let calls = 0;
  const shooter = (): string => {
    calls += 1;
    return "SHOT";
  };
  expect(await index.maybeAutoShot("browser", false, shooter)).toBe("");
  expect(await index.maybeAutoShot("browser", true, shooter)).toContain("SHOT");
  expect(calls).toBe(1);
  expect(await index.maybeAutoShot("browser", true, shooter)).toBe("");
});

test("index：审批预判放行已授权站点并返回 host", async () => {
  index.setConfigProvider(() => ({
    computer_enabled: true,
    computer_browser_unrestricted: true,
  }));
  policy.setConfigProvider(() => ({ computer_site_mode: "allow" }));
  expect(index.judge("computer_open", { url: "https://example.com/x" }))
    .toEqual(["allow", "", "example.com"]);
  expect(index.judge("computer_read", { kind: "console" }))
    .toEqual(["allow", "", ""]);
  expect(index.judge("computer_resize", { width: 1440, height: 900 }))
    .toEqual(["allow", "", ""]);
  expect(index.judge("computer_tabs", { action: "list" }))
    .toEqual(["allow", "", ""]);
  expect(await index.resize({})).toContain("需要 width");
});

// ---------------------------------------------------------------- trace / shots / stop

test("trace：保留动作参数摘要与前后 URL", () => {
  trace.add("computer_act", { action: "click", ref: 1, value: "" }, "已点击", "https://a", "https://b");
  const text = trace.recent(5);
  expect(text).toContain("computer_act action=click ref=1");
  expect(text).toContain("https://b");
  expect(trace.recent(0)).toContain("computer_act");
  expect(trace.recent(1)).not.toContain("（还没有动作记录）");
});

test("shots：保存到沙箱 .gm/screenshots 并返回相对路径", () => {
  const dir = tempDir("gm-shots-");
  const b64 = Buffer.from("abc", "utf8").toString("base64");
  const rel = shots.savePng(b64, dir, "page");
  expect(rel.startsWith(".gm/screenshots/page_")).toBe(true);
  expect(existsSync(join(dir, rel))).toBe(true);
  expect(shots.savePng("", dir)).toBe("");
  expect(shots.savePng(b64, "")).toBe("");
});

test("stop：急停切换与状态文本", () => {
  expect(stop.isStopped()).toBe(false);
  expect(stop.stateText()).toBe("运行中");
  const seen: boolean[] = [];
  stop.onChange((value) => seen.push(value));
  expect(stop.toggle("测试")).toBe(true);
  expect(stop.stateText()).toContain("已急停");
  expect(seen).toEqual([true]);
  stop.clear();
  expect(stop.isStopped()).toBe(false);
});

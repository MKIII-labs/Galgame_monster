# 来源引用与真实素材

## 1. 行内引用

用上标编号链接跳到页脚来源：

```html
<sup><a href="#cite-1">[1]</a></sup>
```

同一句多个来源：

```html
<sup><a href="#cite-2">[2]</a></sup><sup><a href="#cite-3">[3]</a></sup>
```

规则：

- 从 1 连续编号。
- 显示文本就是 `[N]`；成品里不得出现原始 `[cite:N]` 标记。
- 每个行内编号必须在 Sources 里有对应条目。
- 不要编造来源、URL、编号或作者。

## 2. Sources 页脚

使用 `<ol>`，每个 `<li id="cite-N">` 含标题与可点击链接：

```html
<footer>
  <div class="sources">
    <h2>Sources</h2>
    <ol>
      <li id="cite-1">
        <span class="src-title">作者 / 机构，文档标题。一句话说明。</span>
        <a class="src-url" href="https://example.com/source" target="_blank" rel="noopener">https://example.com/source</a>
      </li>
    </ol>
  </div>
</footer>
```

- 用户上传的、没有 URL 的材料：`<span class="src-url">用户提供文档</span>`。
- 来源描述简洁：作者 / 机构、标题、一行上下文。
- 无法核实的来源宁可不写，也不编造。

必备 CSS：

```css
sup a { color: var(--accent); text-decoration: none; font-size: 0.75em; font-weight: 600; }
sup a:hover { text-decoration: underline; }
footer .sources ol { padding-left: 1.2rem; font-size: 0.85rem; color: var(--muted); }
footer .sources li { margin-bottom: 0.5rem; overflow-wrap: break-word; word-break: break-all; }
footer .sources .src-title { color: var(--ink); word-break: normal; }
footer .sources .src-url { display: block; margin-top: 0.15rem; font-size: 0.82rem; color: var(--accent); word-break: break-all; }
footer .sources a { word-break: break-all; }
```

## 3. 真实图片 / 截图 / 样张

优先用真实素材：

1. 沙箱里已有的项目截图、参考图、用户上传图片（用 `list_dir` / `search_files` 找）。
2. 用 `render_check` / `visual_check` / 截图工具对真实页面或成品页面截图，放到 `assets/`。
3. 外部检索到的真实图片需确认可用性与许可；不确定就在说明里标注。

没有 `GenerateImage` 工具，**不要伪造「生成图」或占位图**。缺少真实素材时：

- 用 ECharts / Mermaid / 内联 SVG 诚实表达数据与结构；
- 在交付说明里写清「该章节无真实截图素材」，不要用占位图冒充。

嵌入方式：

```html
<figure class="diagram">
  <img src="assets/real-screenshot-1440x900.png" alt="真实界面截图">
  <figcaption>图 3：真实界面首屏（1440×900）</figcaption>
</figure>
```

- 图片命名带尺寸：`{name}_{width}x{height}.png`。
- 不要引用绝对本地路径、`file:///` 或外链图片；全部放交付目录内用相对路径引用。
- 不要用大段 base64 塞图片（除非报告要求单文件且体积可控）。

图片布局样式：

```css
.figure-row { display: flex; gap: 1.5rem; margin: 2rem 0; }
.figure-row .diagram { flex: 1; margin: 0; }
.figure-row .diagram img { width: 100%; }
.figure-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1.5rem; margin: 2rem 0; }
.figure-grid .diagram { margin: 0; }
.figure-grid .diagram img { width: 100%; }
@media (max-width: 600px) {
  .figure-row { flex-direction: column; }
  .figure-grid { grid-template-columns: 1fr; }
}
```

## 4. 自检清单

- [ ] 每个 `[N]` 都能在 Sources 找到 `#cite-N`。
- [ ] 每个图 / 截图都有标题、编号、`alt`。
- [ ] 图片文件确实存在且能显示（用 `render_check` 看运行时资源错误 = 0）。
- [ ] 没有把计划里的视觉元素留成空占位。
- [ ] 交付说明里列出来源数量与仍需人工确认的素材。

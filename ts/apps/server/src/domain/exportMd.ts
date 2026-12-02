/**
 * 会话导出 Markdown（对齐 app/export_md.py）。
 *
 * `_md_name` / `session_markdown` 在迁移 sessions.ts 时已一并移植（mdName /
 * sessionMarkdown），这里按模块边界重新导出，避免同一份逻辑维护两套实现。
 */
export { mdName, sessionMarkdown } from "./sessions.ts";

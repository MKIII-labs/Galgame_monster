/**
 * 工具分类元数据（单一事实源）。
 *
 * schema / 提示词仍由各自的 builder 生成；这里只收敛「工具属于哪类、
 * 是否需要写前读 / 写后自检 / 格式化 / 并发预取」这些散落在 chat、approvals
 * 里的集合，避免新增工具时多处漏改。
 */

interface ToolMeta {
  /** 会修改文件内容或目录结构（走写入审批）。 */
  write?: boolean;
  /** 覆盖已有文件前要求先读过。 */
  readBeforeWrite?: boolean;
  /** 写后做语法自检。 */
  selfCheck?: boolean;
  /** 写后允许自动格式化。 */
  format?: boolean;
  /** 纯只读，允许同轮并发预取。 */
  prefetch?: boolean;
  /** 验收子代理可执行的只读工具。 */
  reviewRead?: boolean;
  /** 只读 Git 工具。 */
  gitRead?: boolean;
  /** 写 Git 历史的工具（单独审批档位）。 */
  gitWrite?: boolean;
  /** 一次性命令。 */
  run?: boolean;
  /** 持久 shell。 */
  shell?: boolean;
  /** 走扩展工具桥（runExtraTool）的写工具。 */
  extraWrite?: boolean;
}

const META: Record<string, ToolMeta> = {
  // 写入
  write_file: { write: true, readBeforeWrite: true, selfCheck: true, format: true },
  edit_file: { write: true, readBeforeWrite: true, selfCheck: true, format: true },
  multi_edit: { write: true, readBeforeWrite: true, selfCheck: true, format: true },
  apply_patch: { write: true, readBeforeWrite: true, selfCheck: true, format: true },
  notebook_edit: { write: true, readBeforeWrite: true, selfCheck: true },
  move_file: { write: true, selfCheck: true },
  make_dir: { write: true },
  copy_file: { write: true },
  delete_file: { write: true },
  download_file: { write: true },
  doc_create: { write: true, extraWrite: true },
  asset_convert: { write: true, extraWrite: true },
  asset_atlas: { write: true, extraWrite: true },
  asset_inline: { write: true, extraWrite: true },
  lsp_rename: { write: true, extraWrite: true },
  recover_file: { write: true },

  // Git
  git_status: { gitRead: true, prefetch: true },
  git_diff: { gitRead: true, prefetch: true },
  git_log: { gitRead: true, prefetch: true },
  git_commit: { gitWrite: true },
  split_commit: { gitWrite: true },

  // 命令
  run_command: { run: true },
  shell: { shell: true },

  // 只读 / 预取 / 验收
  list_dir: { prefetch: true, reviewRead: true },
  read_file: { prefetch: true, reviewRead: true },
  read_files: { prefetch: true, reviewRead: true },
  search_files: { prefetch: true, reviewRead: true },
  search_code: { prefetch: true },
  repo_map: { prefetch: true },
  code_context: { prefetch: true },
  impact: { prefetch: true },
  check_code: { prefetch: true },
  list_steps: { prefetch: true },
  find_symbol: { prefetch: true },
  render_check: { reviewRead: true },
  visual_check: { reviewRead: true },
  render_views: { reviewRead: true },
  see_image: { reviewRead: true },
  image_compare: { reviewRead: true },
  image_analyze: { reviewRead: true },
};

function pick(flag: keyof ToolMeta): Set<string> {
  return new Set(Object.entries(META).filter(([, v]) => v[flag]).map(([k]) => k));
}

export const WRITE_TOOLS = pick("write");
export const READ_BEFORE_WRITE = pick("readBeforeWrite");
export const SELF_CHECK_TOOLS = pick("selfCheck");
export const FORMAT_TOOLS = pick("format");
export const PREFETCH_READ_TOOLS = pick("prefetch");
export const REVIEW_READ_TOOLS = pick("reviewRead");
export const GIT_READ_TOOLS = pick("gitRead");
export const GIT_WRITE_TOOLS = pick("gitWrite");
export const RUN_TOOLS = pick("run");
export const SHELL_TOOLS = pick("shell");
export const EXTRA_WRITE_TOOLS = pick("extraWrite");

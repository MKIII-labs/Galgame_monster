/**
 * 共享类型：只描述当前已迁移的数据结构，随迁移推进逐步补齐。
 */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export interface MessageDoc {
  name?: string;
  size?: number;
  chars?: number;
  file?: string;
  text?: string;
  [k: string]: unknown;
}

export interface Message {
  role?: string;
  content?: unknown;
  docs?: MessageDoc[];
  doc_text?: string;
  sources?: Array<Record<string, unknown>>;
  search?: { hits?: number; [k: string]: unknown };
  blocks?: Array<Record<string, unknown>>;
  tools?: unknown[];
  qmarks?: unknown;
  [k: string]: unknown;
}

export interface Session {
  id: string;
  title?: string;
  updated_at?: number;
  messages?: Message[];
  pinned?: boolean;
  kb_ids?: string[];
  ai_write?: boolean;
  use_profile?: boolean;
  use_memory?: boolean;
  agent_enabled?: boolean;
  sandbox?: string;
  approval_mode?: string;
  scene?: string;
  memory?: {
    nodes?: Array<Record<string, unknown>>;
    edges?: Array<Record<string, unknown>>;
    [k: string]: unknown;
  };
  compress_marks?: Array<Record<string, unknown>>;
  qmarks?: Array<Record<string, unknown>>;
  summary?: string;
  summary_upto?: number;
  summary_at?: number;
  [k: string]: unknown;
}

export interface SessionsFile {
  current: string;
  sessions: Session[];
}

export interface SessionsIndex {
  current?: string;
  order?: string[];
  deleted?: string[];
  saved_at?: number;
}

export interface NoteNode {
  type: "dir" | "file";
  name: string;
  path: string;
  children?: NoteNode[];
  size?: number;
  mtime?: number;
}

export interface KbListItem {
  id: string;
  name?: string;
  [k: string]: unknown;
}

export interface KbFile {
  id: string;
  name?: string;
  nodes?: Array<Record<string, unknown>>;
  edges?: Array<Record<string, unknown>>;
  graph?: Record<string, unknown>;
  prompt?: string;
  families?: unknown[];
  layout_mode?: string;
  layout_version?: number;
  [k: string]: unknown;
}

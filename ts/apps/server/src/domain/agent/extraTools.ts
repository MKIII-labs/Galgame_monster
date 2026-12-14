/**
 * 聊天主循环的「扩展工具」桥：把已迁移但此前没有暴露给模型的工具
 * 统一补齐 function schema 与执行入口（媒体 / 视觉 / 素材 / 文档 / 部署 /
 * 联网抓取 / LSP / Git 提交 / 工作流 / 子代理 / 研究台账）。
 *
 * 参数与 app/agent/schemas.py 对齐；执行复用各 domain 模块，不在这里复制业务。
 * 写类工具返回 undo（由 chat 登记撤销），其余只返回文本。
 */
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import type { UndoOp } from "./undoStore.ts";
import { snap } from "./writeTools.ts";
import { resolvePath } from "./sandbox.ts";
import { syntaxCheck } from "./langs.ts";
import { findSymbol } from "./files.ts";
import * as media from "./toolsMedia.ts";
import { docCreate } from "./docCreate.ts";
import { tDeploySite } from "./toolsDeploy.ts";
import { startDevPreview, startPreview } from "../preview.ts";
import {
  excerpt, fetchTextFull, getSearchConf,
} from "../search.ts";
import { runSearchFlow } from "../searchFlow.ts";
import { note as researchNote } from "../research.ts";
import * as lsp from "../lsp.ts";
import * as git from "../git.ts";
import { verifyBeforeCommit } from "./commitVerify.ts";
import * as orchestrator from "../orchestrator.ts";
import type { ExploreCtx } from "../explore.ts";
import { EXTRA_WRITE_TOOLS } from "./toolMeta.ts";

export { EXTRA_WRITE_TOOLS } from "./toolMeta.ts";

type Dict = Record<string, unknown>;

export interface ExtraToolResult {
  text: string;
  undo?: UndoOp[] | null;
  /** 联网搜索真正抓过正文的页面（落库 search.pages 用）。 */
  pages?: Array<{ title: string; url: string }>;
  /** 子代理消耗的 token（explore / delegate），供用量分账。 */
  tokens?: number;
}

export interface ExtraToolContext {
  sid?: string;
  emit?: (ev: Dict) => void;
  stop?: { isSet(): boolean } | null;
  cfg?: Dict;
  /** 本轮用户原话：联网搜索的 Query Planner 输入。 */
  userText?: string;
  /** 深度检索档（缺省按 cfg.search_research_enabled）。 */
  researchMode?: boolean;
  /** 研究闸门任务的抓取条数（缺省 search_fetch_count）。 */
  fetchLimit?: number | null;
  /** 真正抓过正文的页面（由调用方落库）。 */
  onPages?: (pages: Array<{ title: string; url: string }>) => void;
  /** 工作流节点执行器（由 chat 注入，复用同一套审批与工具分发）。 */
  execNode?: ((node: Dict, wf: Dict) => Dict | null | undefined
    | Promise<Dict | null | undefined>) | null;
  /** 子代理执行上下文（sandbox / emit / stop / allowOutside 等由 chat 填好）。 */
  exploreCtx?: Partial<ExploreCtx>;
}

/** archify 只有 finalize 会写产物。 */
export function extraWritesFiles(name: string, args: unknown): boolean {
  if (EXTRA_WRITE_TOOLS.has(name)) return true;
  if (name === "archify") {
    const a = args && typeof args === "object" && !Array.isArray(args)
      ? (args as Dict) : {};
    return String(a["action"] || "finalize").trim().toLowerCase() === "finalize";
  }
  return false;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function strOf(v: unknown): string {
  return v == null ? "" : String(v);
}

function intOf(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 本次提交实际会写进 Git 历史的文件（提交前验证用，对齐 _commit_targets）。 */
function commitTargets(root: string, args: Dict): string[] {
  const raw = Array.isArray(args["paths"]) ? args["paths"] as unknown[] : [];
  const given = raw.map((p) => strOf(p)).filter(Boolean);
  if (given.length) return given;
  try {
    const st = git.status(root);
    const files = Array.isArray(st["files"]) ? st["files"] as Dict[] : [];
    const addAll = Boolean(args["all"]);
    return files
      .filter((f) => addAll || Boolean(f["staged"]))
      .map((f) => strOf(f["path"]))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function fnTool(name: string, description: string, props: Dict, required: string[]): Dict {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: props,
        additionalProperties: false,
        ...(required.length ? { required } : {}),
      },
    },
  };
}

// ---------------------------------------------------------------- schema

/** 读取类补充：这些执行入口已存在（runReadTool / chat），只缺 schema。 */
function readExtraSchemas(): Dict[] {
  return [
    fnTool("search_code",
      "按关键词 / 语义检索代码库（BM25 + 符号加权；只看沙箱内的文本文件）。"
      + "只是找文件名或纯文本片段用 search_files，先看仓库结构用 repo_map", {
        query: { type: "string", description: "关键词或自然语言描述" },
        pattern: { type: "string", description: "可选：正则表达式" },
        path: { type: "string", description: "可选：限定目录或文件" },
        limit: { type: "integer", description: "返回条数，默认 8" },
      }, ["query"]),
    fnTool("repo_map", "生成仓库结构地图（顶层定义 + 目录树摘要，省去逐个读文件）", {
      path: { type: "string", description: "可选：限定目录，默认沙箱根" },
      max_files: { type: "integer", description: "最多扫描文件数，默认 800" },
    }, []),
    fnTool("attachment_read",
      "回看本会话里用户之前发过的图片 / 文档附件（历史消息里会给出 att_xxx 编号）。"
      + "用户说「刚才那张图 / 之前那个文件」时用它，不要让用户重发。"
      + "图片会重新识图；文档返回发送时抽取的正文，可用 offset / limit 分段读。", {
        id: { type: "string", description: "附件编号（att_xxx）" },
        name: { type: "string", description: "可选：按文件名查找（id 优先）" },
        question: { type: "string", description: "可选：看图时重点看什么" },
        pages: { type: "string", description: "可选：PDF 页码，如 \"1-5\"；没有页级数据时用 offset/limit" },
        offset: { type: "integer", description: "文档正文起始字符，默认 0" },
        limit: { type: "integer", description: "文档这次读多少字，默认 6000，最大 20000" },
      }, []),
    fnTool("code_context",
      "一次拿到代码上下文包：定义 + 直接引用 + 相关测试 + 语义片段。"
      + "找实现、问「这个功能在哪」时优先用", {
        query: { type: "string", description: "自然语言描述或符号名" },
        symbol: { type: "string", description: "可选：确切的函数 / 类名" },
        path: { type: "string", description: "可选：限定目录或文件" },
      }, ["query"]),
    fnTool("impact",
      "变更影响分析：定义、调用者、其他引用与最可能需要重跑的测试", {
        target: { type: "string", description: "符号名或文件相对路径" },
        path: { type: "string", description: "可选：同名符号时限定目录" },
      }, ["target"]),
    fnTool("find_symbol",
      "按符号名找定义与引用；返回 文件:行号 + 代码行", {
        name: { type: "string", description: "函数 / 类 / 变量名" },
        path: { type: "string", description: "可选：限定目录或文件" },
      }, ["name"]),
    fnTool("list_steps",
      "列出本次会话的写操作步骤（token / 文件 / 是否已撤销）", {}, []),
    fnTool("undo_step",
      "撤销某一步写操作（token 从 list_steps 拿）", {
        token: { type: "string", description: "list_steps 给出的步骤 id" },
      }, ["token"]),
    fnTool("redo_step",
      "重做某一步被撤销的写操作（token 从 list_steps 拿）", {
        token: { type: "string", description: "list_steps 给出的步骤 id" },
      }, ["token"]),
    fnTool("recover_file",
      "从本会话的写后快照恢复丢失 / 被外部删除的文件；不传 path/token 只列出可恢复文件", {
        path: { type: "string", description: "要恢复的沙箱相对路径；目录按前缀批量匹配" },
        token: { type: "string", description: "可选：恢复某一步写操作涉及的全部文件" },
        force: { type: "boolean", description: "文件已存在且内容不同时是否覆盖" },
        dry_run: { type: "boolean", description: "只列出将要恢复的文件，不写盘" },
      }, []),
    fnTool("read_tool_result",
      "精读或搜索一条被截断 / 已落盘的工具结果（handle 来自结果里的提示）", {
        handle: { type: "string", description: "截断提示里给出的句柄" },
        start: { type: "integer", description: "起始字符（0 起），默认 0" },
        end: { type: "integer", description: "结束字符（不含），默认 +12000" },
        query: { type: "string", description: "可选：在结果里搜索的关键词" },
        mode: { type: "string", enum: ["literal", "regex"], description: "搜索方式，默认 literal" },
        ignore_case: { type: "boolean", description: "搜索时忽略大小写" },
        context: { type: "integer", description: "每条命中带几行上下文（0–5），默认 2" },
        max_hits: { type: "integer", description: "最多返回几处命中，默认 20（上限 50）" },
      }, ["handle"]),
    fnTool("check_code",
      "语法体检：对文件或整个目录跑 .py/.js/.json 检查；不做类型检查", {
        path: { type: "string", description: "文件或目录，默认沙箱根" },
      }, []),
  ];
}

/** 媒体 / 视觉 / 素材 / 架构图。 */
function mediaSchemas(): Dict[] {
  return [
    fnTool("doc_create",
      "生成 Word / Excel / PDF / PPT 文档并写入沙箱。按 path 扩展名决定格式；"
      + "docx / pdf 用 blocks，xlsx 用 sheets，pptx 每块一页。默认不覆盖已有文件", {
        path: { type: "string", description: "沙箱内 .docx / .xlsx / .pdf / .pptx" },
        title: { type: "string" },
        blocks: { type: "array", items: { type: "object" } },
        sheets: { type: "array", items: { type: "object" } },
        overwrite: { type: "boolean" },
      }, ["path"]),
    fnTool("open_preview",
      "在 IDE 预览面板打开页面：path 打开沙箱内 HTML；url 预览本机 dev server", {
        path: { type: "string", description: "沙箱内 .html / .htm（与 url 二选一）" },
        url: { type: "string", description: "本机 dev server，如 http://localhost:5173" },
      }, []),
    fnTool("deploy_site",
      "把沙箱里的静态网页发布到内置静态服务器，返回本机与局域网地址；"
      + "action=list 查看已发布站点，stop 停止某个站点", {
        action: { type: "string", enum: ["publish", "list", "stop"], description: "默认 publish" },
        path: { type: "string", description: "publish：静态站点根目录，默认 ." },
        name: { type: "string", description: "站点名（可选）" },
        port: { type: "integer", description: "指定本机端口（可选）" },
        site_id: { type: "string", description: "stop 时的站点 id 或名字" },
      }, []),
    fnTool("render_check",
      "用无头浏览器真的打开 HTML，回传运行时错误与布局问题", {
        path: { type: "string", description: "沙箱内的 .html / .htm" },
        viewport: { type: "string", description: "视口，如 1280x800，默认 1280x800" },
        screenshot: { type: "boolean", description: "true 时额外截图并描述画面" },
      }, ["path"]),
    fnTool("visual_check",
      "视觉 QA：错误 + WebGL 指标 + 帧率 + 截图 + 基线 SSIM", {
        path: { type: "string", description: "沙箱内的 .html / .htm" },
        viewport: { type: "string", description: "视口，默认 1280x720" },
        viewports: { type: "array", items: { type: "string" }, description: "最多 3 个视口" },
        screenshot: { type: "boolean", description: "是否截图，默认 true" },
        describe: { type: "boolean", description: "true 时让视觉模型描述截图" },
        baseline: { type: "string", description: "基线名；有基线时回传 SSIM" },
        save_baseline: { type: "boolean", description: "true 时保存为基线" },
      }, ["path"]),
    fnTool("render_views",
      "多视图截图：按 views 的每个视角打开同一页面并截图", {
        path: { type: "string", description: "沙箱内的 .html / .htm" },
        views: { type: "array", items: {}, description: "字符串或 {name, query}；默认 4 个标准视角" },
        viewport: { type: "string", description: "视口，默认 1280x720" },
        timeout: { type: "integer", description: "单张截图超时秒数，默认 90" },
      }, ["path"]),
    fnTool("geometry_compare",
      "多视图几何对照：按视角配对，算轮廓 IoU / SSIM / 主色 / 比例差与 0–100 分。"
      + "只有单视图的两张图时用 image_compare", {
        reference: { type: "array", items: { type: "string" } },
        candidate: { type: "array", items: { type: "string" } },
        names: { type: "array", items: { type: "string" } },
        region: { type: "array", items: { type: "number" } },
        max_side: { type: "integer", description: "默认 1024" },
        min_score: { type: "number", description: "及格分，默认 70" },
      }, ["reference", "candidate"]),
    fnTool("scene_assert",
      "场景断言：读页面暴露的 window.__VQA_SCENE_INFO__ 检查对象 / 相机 / 灯光", {
        path: { type: "string", description: "沙箱内的 .html / .htm" },
        assertions: { type: "array", items: { type: "object" } },
        viewport: { type: "string" },
        timeout: { type: "integer" },
      }, ["path", "assertions"]),
    fnTool("archify",
      "把系统 / 流程 / 计划 / 代码库画成可验证的交互式 HTML；"
      + "action=schema 取 schema，finalize 生成产物，doctor 检查环境", {
        action: { type: "string", enum: ["finalize", "schema", "doctor"], description: "默认 finalize" },
        type: { type: "string", enum: [
          "architecture", "workflow", "sequence", "dataflow", "lifecycle", "erd",
          "tree", "class", "timeline", "waterfall", "explainer",
        ] },
        candidate: { type: "string" },
        candidate_path: { type: "string" },
        output: { type: "string" },
        quality: { type: "string", enum: ["showcase", "standard"] },
        repo_root: { type: "string" },
        timeout: { type: "integer" },
        example: { type: "boolean" },
      }, ["action"]),
    fnTool("asset_scan",
      "扫描素材目录：图片尺寸/格式/哈希/重复、音频、模型、总大小；可写清单 JSON", {
        path: { type: "string", description: "沙箱内目录，默认沙箱根" },
        out: { type: "string", description: "可选：清单输出路径" },
      }, []),
    fnTool("asset_convert",
      "图片转换/缩放：png / jpeg / webp，可指定宽高与质量", {
        from: { type: "string" }, to: { type: "string" },
        format: { type: "string" },
        width: { type: "integer" }, height: { type: "integer" },
        quality: { type: "integer", description: "默认 85" },
      }, ["from", "to"]),
    fnTool("asset_atlas",
      "把多张图片打包成图集，并生成 JSON 帧映射", {
        images: { type: "array", items: { type: "string" } },
        out: { type: "string", description: "图集 PNG 路径" },
        map: { type: "string", description: "可选：JSON 映射路径" },
        max_size: { type: "integer", description: "默认 2048" },
        padding: { type: "integer", description: "默认 2" },
      }, ["images", "out"]),
    fnTool("asset_inline",
      "把素材转成 base64 data URI，写成 JSON 或 JS（window.__ASSETS__）", {
        images: { type: "array", items: { type: "string" } },
        out: { type: "string", description: "输出路径，.js 或 .json" },
        max_kb: { type: "integer" },
      }, ["images", "out"]),
    fnTool("asset_validate",
      "按素材清单检查：文件是否存在、图片尺寸是否变化、图集文件是否缺失", {
        manifest: { type: "string", description: "清单 JSON，默认 assets.json" },
      }, []),
    fnTool("mesh_inspect",
      "3D 模型体检（glTF / GLB / OBJ）：节点 / 三角面 / 包围盒 / 材质 / 贴图引用", {
        path: { type: "string", description: "沙箱内的 .gltf / .glb / .obj" },
        units: { type: "string", description: "可选：模型单位说明" },
      }, ["path"]),
    fnTool("audio_probe",
      "读一遍音频（WAV），回传响度包络 / 起音 / RT60 / 频谱 / 事件密度与四个代理分数", {
        path: { type: "string", description: "沙箱内的 WAV" },
      }, ["path"]),
    fnTool("audio_compare",
      "对比两个音频：抵消响度差后比较结构、频谱、事件密度与包络相关度", {
        a: { type: "string", description: "基准音频（改前）" },
        b: { type: "string", description: "对比音频（改后）" },
      }, ["a", "b"]),
    fnTool("see_image",
      "真的看一眼图片，回传视觉模型描述。可用 paths 一次传多张做对照", {
        path: { type: "string", description: "单张图片；未选择沙箱目录时用绝对路径" },
        paths: {
          type: "array", items: { type: "string" },
          description: "可选：多张图片；path 与 paths 至少给一个",
        },
        question: { type: "string", description: "可选：重点看什么 / 要比什么" },
        native: { type: "boolean", description: "默认 true；false 只返回文字描述" },
      }, []),
    fnTool("image_compare",
      "对照两张单视图图片，输出客观指标：IoU / 宽高比差 / SSIM / 主色差 / 总分 0–100。"
      + "多视图按视角配对请用 geometry_compare", {
        reference: { type: "string" },
        candidate: { type: "string" },
        region: { type: "array", items: { type: "number" }, description: "可选：[x, y, w, h]（0–1）" },
        max_side: { type: "integer", description: "默认 1024" },
      }, ["reference", "candidate"]),
    fnTool("image_analyze",
      "测量一张图的客观几何：背景色、前景占比、主体 bbox、主色、剖面、面板切分", {
        path: { type: "string" },
        region: { type: "array", items: { type: "number" } },
        panels: { type: "string", description: "auto / none / 2x2" },
        max_side: { type: "integer", description: "默认 1024" },
      }, ["path"]),
  ];
}

/** 联网 / 等待 / 研究台账。 */
function netSchemas(searchReady: boolean): Dict[] {
  const out: Dict[] = [];
  if (searchReady) {
    out.push(fnTool("web_search",
      "联网搜索：1–3 个关键词式检索式。结果里的 [n] 是研究台账的全局编号", {
        queries: { type: "array", items: { type: "string" } },
      }, ["queries"]));
  }
  out.push(
    fnTool("fetch_url",
      "抓取一个 http(s) 页面的可读正文；只做只读 GET，拒绝本机与内网地址", {
        url: { type: "string" },
        query: { type: "string", description: "可选：只取与它相关的段落" },
        chars: { type: "integer", description: "正文上限，默认 12000 字" },
      }, ["url"]),
    fnTool("sleep", "等待若干秒（最多 30），用于等端口 / 服务启动", {
      seconds: { type: "number" },
    }, ["seconds"]),
    fnTool("research_note",
      "研究台账：登记 / 关闭缺口与已核实结论（跨轮保留）", {
        action: { type: "string", enum: ["gap_add", "gap_done", "claim_add", "status", "clear"] },
        gaps: { type: "array", items: { type: "string" } },
        ids: { type: "array", items: { type: "string" } },
        claims: { type: "array", items: { type: "object" } },
      }, ["action"]),
  );
  return out;
}

/** LSP（pyright）与 Git 提交。 */
function codeIntelSchemas(gitCommitOn: boolean): Dict[] {
  const out = [
    fnTool("lsp_diagnostics", "用 pyright 做类型检查（不只是语法）", {
      path: { type: "string", description: "文件或目录；目录最多看 60 个 .py" },
    }, []),
    fnTool("lsp_definition", "跳到符号的定义（跨文件、认导入别名）", {
      path: { type: "string", description: "当前文件（相对路径）" },
      line: { type: "integer", description: "符号所在行，从 1 开始" },
      symbol: { type: "string", description: "该行的符号名" },
    }, ["path", "line"]),
    fnTool("lsp_references", "找符号的所有引用（认作用域）", {
      path: { type: "string" },
      line: { type: "integer" },
      symbol: { type: "string" },
    }, ["path", "line"]),
    fnTool("lsp_rename", "语义级重命名：一次改完所有文件里的定义与引用（走写入审批）", {
      path: { type: "string" },
      line: { type: "integer" },
      symbol: { type: "string" },
      new_name: { type: "string" },
    }, ["path", "line", "symbol", "new_name"]),
    fnTool("lsp_hover", "看某个符号的类型 / 签名 / 文档", {
      path: { type: "string" },
      line: { type: "integer" },
      symbol: { type: "string" },
    }, ["path", "line"]),
    fnTool("lsp_symbols", "符号浏览：文件符号树，或全项目按名字搜符号", {
      path: { type: "string" },
      query: { type: "string" },
    }, []),
    fnTool("lsp_implementation", "找接口 / 抽象方法的所有实现", {
      path: { type: "string" },
      line: { type: "integer" },
      symbol: { type: "string" },
    }, ["path", "line"]),
    fnTool("lsp_calls", "调用链：incoming = 谁调用了它，outgoing = 它调用了谁", {
      path: { type: "string" },
      line: { type: "integer" },
      symbol: { type: "string" },
      direction: {
        type: "string", enum: ["incoming", "outgoing"],
        description: "incoming（默认，调用者）| outgoing（下游）",
      },
    }, ["path", "line"]),
  ];
  if (gitCommitOn) {
    out.push(
      fnTool("git_commit",
        "提交已暂存的改动；提交信息写「为什么改」", {
          message: { type: "string" },
          paths: { type: "array", items: { type: "string" }, description: "可选：只提交这些路径" },
          all: { type: "boolean", description: "true = 先 git add -A 再提交" },
        }, ["message"]),
      fnTool("split_commit",
        "按逻辑分组提交：每组一个 commit；文件不能重复出现在多组", {
          groups: {
            type: "array", items: {
              type: "object",
              properties: {
                message: { type: "string" },
                paths: { type: "array", items: { type: "string" } },
              },
              required: ["message", "paths"],
            },
          },
        }, ["groups"]),
    );
  }
  return out;
}

/** 工作流与子代理。 */
function agentFlowSchemas(): Dict[] {
  return [
    fnTool("run_workflow",
      "执行一段可恢复的多阶段工作流：节点用 needs 组成 DAG，产物用 {{id.output}} 引用；"
      + "写文件 / 命令仍按当前审批档位", {
        workflow: { type: "object", description: "工作流定义（steps 为节点数组）" },
      }, ["workflow"]),
    fnTool("workflow_status", "查看工作流每个节点的状态与输出", {
      id: { type: "string", description: "工作流 id，形如 wf_1a2b3c4d" },
    }, ["id"]),
    fnTool("workflow_resume", "从断点继续执行工作流：已完成的节点不会重跑", {
      id: { type: "string" },
    }, ["id"]),
    fnTool("workflow_cancel", "取消工作流（进行中的节点跑完后停止）", {
      id: { type: "string" },
    }, ["id"]),
    fnTool("explore",
      "派出侦察兵并行查清问题：最多 5 个问题，子代理只回传结论与「文件:行号」", {
        goal: { type: "string", description: "这一批探索要查清什么" },
        questions: { type: "array", items: { type: "object" } },
        deliverable: { type: "string" },
        acceptance: { type: "array", items: { type: "string" } },
        allow_write: { type: "boolean", description: "允许子代理写沙箱内文件（每次写仍走审批）" },
        research: { type: "boolean", description: "外部资料调研模式" },
        verify: { type: "boolean", description: "追加反证者核对结论" },
        background: { type: "boolean", description: "后台运行，用 explore_status 取" },
      }, ["goal", "questions"]),
    fnTool("delegate",
      "把任务派给可配置的子代理团队（researcher / reviewer / critic / implementer 等）", {
        goal: { type: "string" },
        agents: { type: "array", items: { type: "object" } },
        pipeline: { type: "array", items: { type: "string" } },
        task: { type: "string" },
        deliverable: { type: "string" },
        acceptance: { type: "array", items: { type: "string" } },
        background: { type: "boolean" },
        verify: { type: "boolean" },
      }, ["agents"]),
    fnTool("explore_status", "查看后台子代理批次状态", {
      batch: { type: "string" },
    }, ["batch"]),
    fnTool("explore_result", "取后台子代理批次的完整汇总", {
      batch: { type: "string" },
    }, ["batch"]),
    fnTool("explore_cancel", "取消还在跑的后台子代理批次", {
      batch: { type: "string" },
    }, ["batch"]),
    fnTool("explore_followup", "在已探索的同一批子代理上继续追问", {
      batch: { type: "string" },
      questions: { type: "array", items: { type: "object" } },
    }, ["batch", "questions"]),
  ];
}

/** Computer Use（仅启用时下发）。 */
function computerSchemas(): Dict[] {
  return [
    fnTool("computer_open",
      "在受控浏览器打开页面；需要登录 / 点击 / 填表 / 验证真实页面时用", {
        url: { type: "string", description: "http(s) 地址" },
        target: { type: "string", description: "可选：桌面窗口编号，如 w1" },
      }, ["url"]),
    fnTool("computer_see",
      "看页面：可交互元素带编号，后续用编号操作；target=w1 时看桌面程序", {
        target: { type: "string" },
        start: { type: "integer", description: "可选：从第几个元素开始" },
        limit: { type: "integer", description: "可选：最多列多少个" },
      }, []),
    fnTool("computer_act",
      "对编号元素执行动作：click / type / press / scroll / hover；也可用 x / y 坐标", {
        action: { type: "string", enum: ["click", "type", "press", "scroll", "hover"] },
        ref: { type: "integer", description: "computer_see 给出的编号" },
        target: { type: "string", description: "桌面窗口编号，如 w1" },
        x: { type: "integer" }, y: { type: "integer" },
        value: { type: "string" },
        clear: { type: "boolean" },
      }, ["action"]),
    fnTool("computer_read",
      "读取页面 / 窗口信息：console / network / url / value / window / trace", {
        kind: { type: "string", description: "默认 console" },
        target: { type: "string" },
        ref: { type: "string" },
      }, []),
    fnTool("computer_shot",
      "截图并让视觉模型描述；判断配色 / 布局 / 画布观感时用。"
      + "页面在后台 / 被遮挡时截图可能失败，改用 computer_see", {
        target: { type: "string", description: "桌面窗口编号，如 w1；省略 = 浏览器" },
      }, []),
    fnTool("computer_windows", "列出允许操作的桌面窗口", {}, []),
    fnTool("computer_resize",
      "设置受控浏览器的视口 / 设备模拟；验证响应式或桌面布局前先调用", {
        width: { type: "integer", description: "视口宽，240–3840" },
        height: { type: "integer", description: "视口高，240–2160" },
        device_scale_factor: { type: "number", description: "设备像素比，默认 1" },
        mobile: {
          type: "boolean",
          description: "是否模拟移动端触摸；页面需有 viewport meta，否则按 980px 布局视口",
        },
        reset: { type: "boolean", description: "true = 清除覆盖，恢复窗口实际尺寸" },
      }, []),
    fnTool("computer_tabs",
      "管理受控浏览器的标签页：list / new / select / close", {
        action: { type: "string", enum: ["list", "new", "select", "close"] },
        id: { type: "string", description: "标签页 id；select / close 时可用" },
        index: { type: "integer", description: "标签页序号（从 1 开始）；select / close 时可用" },
        url: { type: "string", description: "new 时可选：新标签页地址" },
      }, ["action"]),
  ];
}

export interface ExtraSchemaOptions {
  /** 覆盖 web_search 是否下发；省略时按配置里的搜索服务商 / 密钥判断。 */
  searchReady?: boolean;
}

/** 组装扩展工具 schema；cfg 决定 web_search / git_commit 与 Computer Use 是否下发。 */
export function extraToolSchemas(cfg: Dict = {}, opts: ExtraSchemaOptions = {}): Dict[] {
  const mode = String(cfg["git_commit_mode"] ?? "off").trim().toLowerCase();
  let searchReady = opts.searchReady;
  if (searchReady === undefined) {
    try {
      const conf = getSearchConf(cfg);
      searchReady = conf.provider === "auto" || Boolean(conf.key);
    } catch {
      searchReady = false;
    }
  }
  const out = [
    ...readExtraSchemas(),
    ...mediaSchemas(),
    ...netSchemas(searchReady),
    ...codeIntelSchemas(mode !== "off"),
    ...agentFlowSchemas(),
  ];
  if (cfg["computer_enabled"] === true) out.push(...computerSchemas());
  return out;
}

// ---------------------------------------------------------------- 执行

const CHECK_EXTS = new Set([
  ".py", ".pyw", ".js", ".mjs", ".cjs", ".json",
]);

function relOf(root: string, full: string): string {
  return relative(root, full).split("\\").join("/");
}

/** check_code：文件或目录逐个跑 syntaxCheck（与写后自检同一套规则）。 */
async function checkCode(root: string, args: Dict): Promise<string> {
  const sub = strOf(args["path"]).trim();
  let base: string;
  try {
    base = sub ? resolvePath(root, sub) : resolve(root);
  } catch (e) {
    return "❌ " + (e as Error).message;
  }
  if (!existsSync(base)) return "❌ 路径不存在：" + (sub || ".");
  const targets: string[] = [];
  const MAX_FILES = 80;
  if (statSync(base).isFile()) {
    targets.push(base);
  } else {
    const walk = (dir: string): void => {
      if (targets.length >= MAX_FILES) return;
      let ents;
      try {
        ents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        if (targets.length >= MAX_FILES) return;
        if (ent.name === "node_modules" || ent.name === ".git") continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && CHECK_EXTS.has(extname(ent.name).toLowerCase())) {
          targets.push(full);
        }
      }
    };
    walk(base);
  }
  if (!targets.length) {
    return "没有可检查的文件（当前可快速校验：.py / .pyw / .js / .mjs / .cjs / .json）";
  }
  const problems: string[] = [];
  let checked = 0;
  for (const full of targets) {
    const err = await syntaxCheck(full);
    checked += 1;
    if (err) problems.push(relOf(root, full) + "：" + err);
  }
  if (!problems.length) {
    return `语法体检通过：检查了 ${checked} 个文件，没有发现语法错误。`;
  }
  return `语法体检：检查 ${checked} 个文件，${problems.length} 个有问题：\n`
    + problems.slice(0, 30).map((p) => "- " + p).join("\n");
}

function fmtLocations(items: Dict[]): string {
  if (!items.length) return "没有结果。";
  return items.slice(0, 60).map((x) => `${String(x["path"] ?? "")}:${x["line"] ?? "?"}`
    + (x["col"] ? `:${x["col"]}` : "")).join("\n");
}

function fmtDiagnostics(items: Dict[]): string {
  if (!items.length) return "没有类型错误。";
  return items.slice(0, 60).map((x) => {
    const sev = intOf(x["severity"], 8) === 8 ? "错误" : "警告";
    return `${x["line"] ?? "?"}:${intOf(x["col"]) + 1} [${sev}] ${String(x["message"] ?? "")}`;
  }).join("\n");
}

function fmtSymbols(items: Dict[]): string {
  if (!items.length) return "没有符号。";
  return items.slice(0, 200).map((x) => {
    const depth = Math.max(0, intOf(x["depth"]));
    return "  ".repeat(depth) + `${String(x["name"] ?? "?")}`
      + (x["detail"] ? `  ${String(x["detail"])}` : "")
      + (x["line"] ? `  (L${x["line"]})` : "");
  }).join("\n");
}

function fmtExploreStatus(st: Dict): string {
  if (!st["ok"]) return "❌ " + strOf(st["error"] || "找不到批次");
  const partial = Array.isArray(st["partial"]) ? st["partial"] as Dict[] : [];
  let text = `批次 ${strOf(st["batch"])}：${strOf(st["status"])}（${st["done"] ?? 0}/${st["total"] ?? 0}）`;
  if (partial.length) {
    text += "\n" + partial.slice(0, 5)
      .map((p) => `- ${strOf(p["id"])} ${strOf(p["status"])}：${strOf(p["text"]).slice(0, 200)}`)
      .join("\n");
  }
  if (st["error"]) text += "\n错误：" + strOf(st["error"]);
  return text;
}

function fmtBgResult(res: Dict, format: (r: Dict) => string): string {
  if (!res["ok"]) return "❌ " + strOf(res["error"] || "批次失败");
  return format(res);
}

/** fetch_url 的 query 过滤：命中检索词时只保留相关段落，无命中时退回截断原文。 */
export function pickQueryPassages(text: string, query: string, limit: number): string {
  const raw = String(text ?? "");
  const q = String(query ?? "").trim();
  let width = Math.trunc(Number(limit));
  if (!Number.isFinite(width) || width <= 0) width = 12000;
  if (!raw || !q) return raw.slice(0, width);
  const terms = q.toLowerCase().split(/[\s,，。;；、/|]+/).filter((t) => t.length >= 2);
  const low = raw.toLowerCase();
  if (!terms.length || !terms.some((t) => low.includes(t))) return raw.slice(0, width);
  return excerpt(raw, q, width, true) || raw.slice(0, width);
}

/** 扩展工具执行；不认识的工具返回 null（调用方继续走原路径）。 */
export async function runExtraTool(
  sandbox: unknown,
  name: string,
  argsIn: unknown,
  ctx: ExtraToolContext = {},
): Promise<ExtraToolResult | null> {
  const a = isDict(argsIn) ? argsIn : {};
  const root = strOf(sandbox);
  if (name.startsWith("lsp_") && ctx.cfg?.["lsp_enabled"] === false) {
    return { text: "❌ LSP 工具已在设置中关闭（lsp_enabled=false）。" };
  }
  if ((name === "run_workflow" || name.startsWith("workflow_"))
      && ctx.cfg?.["workflow_enabled"] === false) {
    return { text: "❌ 工作流已在设置中关闭（workflow_enabled=false）。" };
  }
  try {
    if (name === "attachment_read") {
      const { attachmentRead } = await import("./attachmentRead.ts");
      return { text: await attachmentRead(strOf(ctx.sid), a) };
    }
    if (name === "check_code") return { text: await checkCode(root, a) };
    if (name === "doc_create") return await docCreate(root, a);
    if (name === "deploy_site") return { text: await tDeploySite(root, a) };
    if (name === "open_preview") {
      const url = strOf(a["url"]).trim();
      if (url) return { text: "已打开预览：" + await startDevPreview(url) };
      const target = strOf(a["path"]).trim();
      if (!target) return { text: "❌ open_preview 需要 path 或 url" };
      return { text: "已打开预览：" + startPreview(resolvePath(root, target)) };
    }
    if (name === "web_search") {
      const queries = Array.isArray(a["queries"])
        ? (a["queries"] as unknown[]).map((q) => strOf(q)).filter(Boolean)
        : [];
      if (!queries.length) return { text: "缺少 queries：请给 1–3 个关键词式检索式。" };
      const r = await runSearchFlow(queries, {
        sid: ctx.sid,
        cfg: ctx.cfg ?? {},
        emit: ctx.emit,
        stop: ctx.stop,
        userText: ctx.userText,
        researchMode: ctx.researchMode,
        fetchLimit: ctx.fetchLimit,
      });
      if (r.pages?.length) {
        try {
          ctx.onPages?.(r.pages);
        } catch {
          /* 落库旁路失败不影响搜索结果 */
        }
      }
      return { text: r.text, pages: r.pages };
    }
    if (name === "fetch_url") {
      const query = strOf(a["query"]).trim();
      let limit = Math.trunc(Number(a["chars"] ?? 12000));
      if (!Number.isFinite(limit) || limit <= 0) limit = 12000;
      const raw = await fetchTextFull(
        a["url"], 20, query ? Math.max(limit * 4, 40000) : limit,
      );
      const text = query ? pickQueryPassages(raw, query, limit) : raw;
      return { text: text || "❌ 抓取失败：页面没有返回可读正文（或地址不合法）" };
    }
    if (name === "sleep") {
      const sec = Math.max(0, Math.min(30, Number(a["seconds"]) || 0));
      await new Promise((r) => setTimeout(r, sec * 1000));
      return { text: `已等待 ${sec} 秒。` };
    }
    if (name === "research_note") {
      const [ok, text] = researchNote(a, ctx.sid);
      return { text: ok ? text : "❌ " + text };
    }

    // ---- 媒体 / 视觉 / 素材 ----
    if (name === "render_check") return await media.tRenderCheck(root, a, true);
    if (name === "visual_check") return await media.tVisualCheck(root, a, { sid: ctx.sid });
    if (name === "render_views") return await media.tRenderViews(root, a, { sid: ctx.sid });
    if (name === "geometry_compare") return await media.tGeometryCompare(root, a, true);
    if (name === "scene_assert") return await media.tSceneAssert(root, a, { sid: ctx.sid });
    if (name === "archify") return await media.tArchify(root, a, { sid: ctx.sid });
    if (name === "asset_scan") return await media.tAssetScan(root, a, true);
    if (name === "asset_convert") return await media.tAssetConvert(root, a);
    if (name === "asset_atlas") return await media.tAssetAtlas(root, a);
    if (name === "asset_inline") return media.tAssetInline(root, a);
    if (name === "asset_validate") return await media.tAssetValidate(root, a);
    if (name === "mesh_inspect") return media.tMeshInspect(root, a);
    if (name === "audio_probe") return media.tAudioProbe(root, a, true);
    if (name === "audio_compare") return media.tAudioCompare(root, a, true);
    if (name === "see_image") return await media.tSeeImage(root, a, true);
    if (name === "image_compare") return await media.tImageCompare(root, a, true);
    if (name === "image_analyze") return await media.tImageAnalyze(root, a, true);

    // ---- LSP ----
    if (name.startsWith("lsp_")) {
      const rel = strOf(a["path"]).trim();
      const abs = rel ? resolvePath(root, rel) : "";
      if (name === "lsp_diagnostics") {
        const target = abs || resolve(root);
        const [items, why] = await lsp.diagnosticsItems(root, target);
        return { text: why ? "❌ " + why : fmtDiagnostics(items) };
      }
      if (!abs) return { text: "❌ 缺少 path（相对路径）" };
      if (name === "lsp_symbols") {
        const query = strOf(a["query"]).trim();
        if (!rel && query) {
          // 没有 pyright workspaceSymbol：用同一套符号扫描兜底（与 find_symbol 一致）
          return { text: findSymbol(root, { name: query }).text };
        }
        const [items, why] = await lsp.symbolItems(root, abs);
        return { text: why ? "❌ " + why : fmtSymbols(items) };
      }
      const line = a["line"] ?? 1;
      const symbol = strOf(a["symbol"]);
      if (name === "lsp_definition" || name === "lsp_references"
        || name === "lsp_implementation") {
        const kind = name.slice(4);
        const [items, why] = await lsp.gotoItems(root, kind, abs, line, 0, symbol);
        return { text: why ? "❌ " + why : fmtLocations(items) };
      }
      if (name === "lsp_hover") {
        const [text, why] = await lsp.hoverText(root, abs, line, 0, symbol);
        return { text: why ? "❌ " + why : (text || "没有悬停信息。") };
      }
      if (name === "lsp_rename") {
        const [files, why] = await lsp.renamePlan(root, abs, line, symbol, a["new_name"]);
        if (!files || !files.length) return { text: "❌ " + (why || "没有可写入的改动") };
        const undo: UndoOp[] = [];
        const written: string[] = [];
        try {
          for (const f of files) {
            const target = strOf(f["path"]);
            undo.push(snap(target));
            writeFileSync(target, strOf(f["new"]), "utf8");
            written.push(strOf(f["rel"]));
          }
        } catch (e) {
          return { text: "❌ 写入失败：" + (e as Error).message, undo };
        }
        return { text: why + "\n已写入：" + written.join("、"), undo };
      }
      if (name === "lsp_calls") {
        const dir = strOf(a["direction"] || "incoming").trim() || "incoming";
        const [text, err] = await lsp.callsText(
          root, strOf(a["path"]), a["line"], 0, symbol, dir,
        );
        return { text: err ? `❌ ${err}` : text };
      }
    }

    // ---- Git 提交 ----
    if (name === "git_commit") {
      const mode = String((ctx.cfg ?? {})["git_commit_mode"] ?? "off").toLowerCase();
      if (mode === "off") return { text: "❌ 设置里关闭了「允许 AI 提交」" };
      const verifyMode = String((ctx.cfg ?? {})["git_verify_before_commit"] ?? "auto")
        .trim().toLowerCase();
      let msg = strOf(a["message"]);
      let verifyNote = "";
      if (verifyMode !== "off") {
        const v = await verifyBeforeCommit(root, commitTargets(root, a));
        if (!v.ok) {
          return {
            text: "❌ 提交被拦下（提交前验证没通过）。\n" + v.note
              + "\n\n先修好再提交；确实要跳过，可在配置里把 git_verify_before_commit 改为 off。",
          };
        }
        verifyNote = v.note;
        if (v.note.startsWith("已通过：")) {
          msg += "\n\nVerified-by: " + v.note.slice("已通过：".length);
        }
      }
      const res = git.commit(root, msg, a["paths"] ?? null, Boolean(a["all"]));
      const head = `已提交 ${strOf(res["hash"])}\n${strOf(res["summary"])}`;
      return { text: verifyNote ? `${head}\n验证：${verifyNote}` : head };
    }
    if (name === "split_commit") {
      const groups = Array.isArray(a["groups"]) ? a["groups"] as Dict[] : [];
      if (!groups.length) return { text: "❌ 请提供 groups：[{message, paths}]" };
      const verifyMode = String((ctx.cfg ?? {})["git_verify_before_commit"] ?? "auto")
        .trim().toLowerCase();
      const seen = new Set<string>();
      const notes: string[] = [];
      for (let i = 0; i < groups.length; i += 1) {
        const g = isDict(groups[i]) ? groups[i] : {};
        let msg = strOf(g["message"]).trim();
        const rawPaths = Array.isArray(g["paths"]) ? g["paths"] as unknown[] : [];
        if (!msg || !rawPaths.length) {
          return { text: `❌ 第 ${i + 1} 组缺少 message / paths`, };
        }
        const paths: string[] = [];
        for (const p of rawPaths) {
          const rel = strOf(p).replace(/\\/g, "/").trim().replace(/^\.?\//, "");
          if (!rel) continue;
          if (seen.has(rel)) return { text: `❌ 文件 ${rel} 出现在多个分组里` };
          seen.add(rel);
          paths.push(rel);
        }
        if (verifyMode !== "off") {
          const v = await verifyBeforeCommit(root, paths);
          if (!v.ok) {
            return {
              text: `❌ 第 ${i + 1} 组验证没通过，已停止（前 ${notes.length} 组已提交）。\n${v.note}`
                + (notes.length ? "\n\n" + notes.join("\n") : ""),
            };
          }
          if (v.note.startsWith("已通过：")) {
            msg += "\n\nVerified-by: " + v.note.slice("已通过：".length);
          }
        }
        try {
          const r = git.commit(root, msg, paths, false);
          notes.push(`${i + 1}. ${strOf(r["hash"])}  ${msg.split("\n")[0]}`);
        } catch (e) {
          return {
            text: `❌ 第 ${i + 1} 组提交失败：${(e as Error).message}`
              + (notes.length ? `（前 ${notes.length} 组已提交）\n` + notes.join("\n") : ""),
          };
        }
      }
      return { text: `已分 ${notes.length} 组提交：\n${notes.join("\n")}` };
    }

    // ---- 工作流 ----
    if (name === "run_workflow") {
      if (!ctx.execNode) return { text: "❌ 当前环境没有工作流节点执行器" };
      const res = await orchestrator.start(
        ctx.sid ?? "", a["workflow"], ctx.execNode, ctx.emit, ctx.stop,
        { sandbox: root, max_steps: (ctx.cfg ?? {})["workflow_max_steps"] ?? 0 },
      );
      return { text: orchestrator.summaryText(res) };
    }
    if (name === "workflow_status") {
      const wf = orchestrator.load(a["id"]);
      if (!wf) return { text: `❌ 工作流 ${strOf(a["id"])} 不存在（可能已被清理）` };
      return { text: orchestrator.statusText(wf) };
    }
    if (name === "workflow_resume") {
      if (!ctx.execNode) return { text: "❌ 当前环境没有工作流节点执行器" };
      const res = await orchestrator.resume(
        ctx.sid ?? "", a["id"], ctx.execNode, ctx.emit, ctx.stop,
        { sandbox: root, max_steps: (ctx.cfg ?? {})["workflow_max_steps"] ?? 0 },
      );
      return { text: orchestrator.summaryText(res) };
    }
    if (name === "workflow_cancel") {
      const ok = orchestrator.cancel(a["id"]);
      return { text: ok ? "已取消工作流。" : `❌ 找不到工作流 ${strOf(a["id"])}` };
    }

    // ---- 子代理 ----
    const ectx: ExploreCtx = {
      ...(ctx.exploreCtx ?? {}),
      sandbox: root,
      sessionId: ctx.sid ?? "",
      emit: ctx.emit,
      stop: ctx.stop,
    };
    if (name === "explore") {
      const ex = await import("../explore.ts");
      const cfg = ctx.cfg ?? {};
      if (a["allow_write"] === undefined && cfg["agent_explore_write"] !== false) {
        a["allow_write"] = true;
      }
      if (cfg["agent_explore_background"] === false) a["background"] = false;
      const res = await ex.run(a, ectx);
      return { text: ex.formatResults(res), tokens: intOf(res["tokens"]) };
    }
    if (name === "delegate") {
      const dl = await import("../delegate.ts");
      const res = await dl.run(a, ectx);
      return {
        text: strOf(res["text"]) || ("【delegate】" + strOf(res["error"] || "没有结果")),
        tokens: intOf(res["tokens"]),
      };
    }
    if (name === "explore_status") {
      const ex = await import("../explore.ts");
      return { text: fmtExploreStatus(ex.status(a["batch"])) };
    }
    if (name === "explore_result") {
      const ex = await import("../explore.ts");
      const res = ex.result(a["batch"]);
      return { text: fmtBgResult(res, ex.formatResults), tokens: intOf(res["tokens"]) };
    }
    if (name === "explore_cancel") {
      const ex = await import("../explore.ts");
      const res = ex.cancel(a["batch"]);
      return { text: Boolean(res["ok"]) ? "已取消批次。" : "❌ " + strOf(res["error"]) };
    }
    if (name === "explore_followup") {
      const ex = await import("../explore.ts");
      const res = await ex.followup(a, ectx);
      return { text: ex.formatFollowup(res), tokens: intOf(res["tokens"]) };
    }
  } catch (e) {
    return { text: "❌ 工具执行出错：" + ((e as Error).message ?? String(e)) };
  }
  return null;
}

/** 只读 / 对话模式可见的扩展工具（联网检索不依赖沙箱，仍然保留）。 */
const READ_ONLY_EXTRA = new Set([
  "search_code", "repo_map", "code_context", "impact", "find_symbol",
  "read_tool_result", "attachment_read", "check_code",
  "geometry_compare", "see_image", "image_compare", "image_analyze",
  "web_search", "fetch_url", "research_note",
]);

export function readOnlyExtraToolSchemas(
  cfg: Dict = {}, opts: ExtraSchemaOptions = {},
): Dict[] {
  return extraToolSchemas(cfg, opts).filter((s) => {
    const fn = (s as Dict)["function"] as Dict | undefined;
    return READ_ONLY_EXTRA.has(String(fn?.["name"] ?? ""));
  });
}

/** 这个工具是否由扩展桥执行（不含已在 runReadTool / chat 中处理的读取类）。 */
export function isExtraExecutable(name: string): boolean {
  return name === "attachment_read"
    || name === "check_code" || name === "doc_create" || name === "deploy_site"
    || name === "open_preview" || name === "fetch_url" || name === "sleep"
    || name === "research_note" || name.startsWith("asset_")
    || name.startsWith("audio_") || name.startsWith("lsp_")
    || [
      "web_search", "render_check", "visual_check", "render_views", "geometry_compare", "scene_assert",
      "archify", "mesh_inspect", "see_image", "image_compare", "image_analyze",
      "git_commit", "split_commit",
      "run_workflow", "workflow_status", "workflow_resume", "workflow_cancel",
      "explore", "delegate", "explore_status", "explore_result",
      "explore_cancel", "explore_followup",
    ].includes(name);
}

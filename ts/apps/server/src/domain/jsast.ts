/**
 * JS / TS 符号提取：用 TypeScript Compiler API（`tscompiler`，TS 5）解析 AST。
 *
 * 为什么不用仓库里的 `typescript`：项目依赖的是 TS 7（native tsgo），
 * 只导出版本号、没有 createSourceFile 等 JS API；`tscompiler` 是 5.9 的别名包。
 * 依赖缺失 / 解析失败时返回 null，调用方回退到原来的正则实现。
 */
import { createRequire } from "node:module";

/** TS 编译器对象没有类型声明，这里统一用动态结构访问。 */
type Dict = any;

export interface JsDef {
  name: string;
  qual: string;
  kind: "def" | "class";
  line: number;
  end: number;
  sig: string;
  doc: string;
}

export interface JsRef {
  name: string;
  qual: string;
  line: number;
}

export interface JsImport {
  local: string;
  target: string;
}

export interface JsAstResult {
  defs: JsDef[];
  refs: JsRef[];
  calls: JsRef[];
  imports: JsImport[];
}

const MAX_REFS_PER_FILE = 600;
let TS: Dict | null | undefined;
const requireCjs = createRequire(import.meta.url);

/** 懒加载 TS 5 编译器；返回 null 时调用方应该回退正则。 */
function loadTs(): Dict | null {
  if (TS !== undefined) return TS;
  try {
    TS = requireCjs("tscompiler") as Dict;
  } catch {
    TS = null;
  }
  return TS;
}

export function jsAstAvailable(): boolean {
  return loadTs() !== null;
}

function scriptKind(ts: Dict, fileName: string): unknown {
  if (/\.tsx$/i.test(fileName)) return (ts["ScriptKind"] as Dict)["TSX"];
  if (/\.ts$/i.test(fileName)) return (ts["ScriptKind"] as Dict)["TS"];
  if (/\.jsx$/i.test(fileName)) return (ts["ScriptKind"] as Dict)["JSX"];
  return (ts["ScriptKind"] as Dict)["JS"];
}

function isIdentifier(ts: Dict, node: Dict): boolean {
  return node["kind"] === (ts["SyntaxKind"] as Dict)["Identifier"];
}

export function parseJsAst(
  text: string, fileName: string, noise: Set<string>, withRefs = true,
): JsAstResult | null {
  const ts = loadTs();
  if (!ts) return null;
  let sf: Dict;
  try {
    sf = (ts["createSourceFile"] as (
      n: string, t: string, v: unknown, p: boolean, k: unknown,
    ) => Dict)(fileName, text, (ts["ScriptTarget"] as Dict)["Latest"], true, scriptKind(ts, fileName));
  } catch {
    return null;
  }
  const kinds = ts["SyntaxKind"] as Dict;
  const defs: JsDef[] = [];
  const refs: JsRef[] = [];
  const calls: JsRef[] = [];
  const imports: JsImport[] = [];
  const lineOf = (pos: number): number => (
    (sf["getLineAndCharacterOfPosition"] as (p: number) => { line: number })(pos).line + 1
  );
  const docOf = (node: Dict): string => {
    try {
      const ranges = (ts["getLeadingCommentRanges"] as (
        t: string, p: number,
      ) => Array<{ pos: number; end: number }> | undefined)(text, node["getFullStart"]() as number);
      const last = ranges?.[ranges.length - 1];
      if (!last) return "";
      return text.slice(last.pos, last.end)
        .replace(/^\/\*\*?|\*\/$/g, "")
        .replace(/^\s*\/\/\s?/gm, "")
        .replace(/^\s*\*\s?/gm, "")
        .trim().split(/\r?\n/)[0]!.slice(0, 200);
    } catch {
      return "";
    }
  };
  const sigOf = (node: Dict): string => {
    try {
      const params = (node["parameters"] as Dict[] | undefined) ?? [];
      const raw = params.map((p) => String((p["getText"] as () => string)()).replace(/\s+/g, " "));
      return ("(" + raw.join(", ") + ")").slice(0, 160);
    } catch {
      return "";
    }
  };
  const addDef = (node: Dict, name: string, kind: "def" | "class", qual: string): void => {
    if (!name) return;
    defs.push({
      name, qual: qual || name, kind,
      line: lineOf(node["getStart"]() as number),
      end: lineOf(node["end"] as number),
      sig: kind === "def" ? sigOf(node) : "",
      doc: docOf(node),
    });
  };
  const nameText = (node: Dict): string => {
    const n = node["name"] as Dict | undefined;
    return n && isIdentifier(ts!, n) ? String(n["text"]) : "";
  };

  const walk = (node: Dict, scope: string[]): void => {
    const kind = node["kind"];
    if (kind === kinds["ClassDeclaration"] || kind === kinds["ClassExpression"]) {
      const name = nameText(node);
      const qual = [...scope, name].filter(Boolean).join(".");
      addDef(node, name, "class", qual);
      (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(
        node, (child) => walk(child, name ? [...scope, name] : scope),
      );
      return;
    }
    if (kind === kinds["FunctionDeclaration"]) {
      const name = nameText(node);
      addDef(node, name, "def", [...scope, name].filter(Boolean).join("."));
      (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(
        node, (child) => walk(child, name ? [...scope, name] : scope),
      );
      return;
    }
    if (kind === kinds["MethodDeclaration"] || kind === kinds["GetAccessor"]
      || kind === kinds["SetAccessor"]) {
      const name = nameText(node);
      addDef(node, name, "def", [...scope, name].filter(Boolean).join("."));
      (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(
        node, (child) => walk(child, scope),
      );
      return;
    }
    if (kind === kinds["VariableStatement"]) {
      for (const decl of (node["declarationList"]?.["declarations"] as Dict[] | undefined) ?? []) {
        const nameNode = decl["name"] as Dict | undefined;
        if (!nameNode || !isIdentifier(ts, nameNode)) continue;
        const init = decl["initializer"] as Dict | undefined;
        if (!init) continue;
        const ik = init["kind"];
        if (ik === kinds["ArrowFunction"] || ik === kinds["FunctionExpression"]) {
          addDef(init, String(nameNode["text"]), "def",
            [...scope, String(nameNode["text"])].join("."));
        }
      }
      (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(
        node, (child) => walk(child, scope),
      );
      return;
    }
    if (kind === kinds["InterfaceDeclaration"] || kind === kinds["EnumDeclaration"]) {
      const name = nameText(node);
      addDef(node, name, "class", [...scope, name].filter(Boolean).join("."));
    }
    (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(
      node, (child) => walk(child, scope),
    );
  };
  walk(sf, []);

  if (!withRefs) return { defs, refs, calls, imports };

  // imports：import x from "m" / import { a as b } / import * as ns / const x = require("m")
  const visitImports = (node: Dict): void => {
    if (node["kind"] === kinds["ImportDeclaration"]) {
      const target = String(node["moduleSpecifier"]?.["text"] ?? "");
      const clause = node["importClause"] as Dict | undefined;
      if (clause) {
        const defaultName = clause["name"]?.["text"];
        if (defaultName) imports.push({ local: String(defaultName), target });
        const named = clause["namedBindings"] as Dict | undefined;
        if (named) {
          if (named["kind"] === kinds["NamespaceImport"]) {
            const nm = named["name"]?.["text"];
            if (nm) imports.push({ local: String(nm), target });
          } else {
            for (const el of (named["elements"] as Dict[] | undefined) ?? []) {
              const local = String(el["name"]?.["text"] ?? "");
              if (local) imports.push({ local, target });
            }
          }
        }
      }
    }
    (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(node, visitImports);
  };
  visitImports(sf);

  // refs / calls：identifiers（跳过声明名与噪音词）
  const declKinds = new Set<unknown>([
    kinds["FunctionDeclaration"], kinds["ClassDeclaration"], kinds["MethodDeclaration"],
    kinds["VariableDeclaration"], kinds["Parameter"], kinds["PropertyDeclaration"],
    kinds["PropertySignature"], kinds["TypeAliasDeclaration"], kinds["InterfaceDeclaration"],
    kinds["EnumDeclaration"], kinds["ImportSpecifier"], kinds["ImportClause"],
    kinds["NamespaceImport"], kinds["BindingElement"], kinds["EnumMember"],
    kinds["GetAccessor"], kinds["SetAccessor"],
  ]);
  const cap = (list: JsRef[]): boolean => list.length < MAX_REFS_PER_FILE;
  const visitIds = (node: Dict, parent: Dict | null): void => {
    if (isIdentifier(ts, node)) {
      const name = String(node["text"]);
      if (name.length >= 3 && !noise.has(name)) {
        const isDecl = parent && parent["name"] === node && declKinds.has(parent["kind"]);
        if (!isDecl) {
          const line = lineOf(node["getStart"]() as number);
          const isCallee = parent && (
            (parent["kind"] === kinds["CallExpression"] && parent["expression"] === node)
            || (parent["kind"] === kinds["PropertyAccessExpression"]
              && parent["name"] === node
              && parent["parent"]?.["kind"] === kinds["CallExpression"]
              && parent["parent"]?.["expression"] === parent)
          );
          if (isCallee && cap(calls)) calls.push({ name, qual: "", line });
          else if (cap(refs)) refs.push({ name, qual: "", line });
        }
      }
    }
    (ts!["forEachChild"] as (n: Dict, f: (c: Dict) => void) => void)(
      node, (child) => visitIds(child, node),
    );
  };
  visitIds(sf, null);

  return { defs, refs, calls, imports };
}

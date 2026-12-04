/**
 * doc_create：把结构化内容写成 .docx / .xlsx / .pdf / .pptx。
 * 对齐 app/agent/tools_doc.py。
 *
 * - docx / xlsx / pptx 用 fflate 的 zipSync 手写最小 OOXML 包（与 Python 版一致，
 *   不引入 docx / xlsx / pptx 生成库）；
 * - PDF 用 pdfkit（运行时 require，缺依赖时返回明确错误），中文字体从系统候选里挑；
 * - 只负责生成 + 落盘，审批 / 读前守卫由调用方负责，不依赖 chat。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname } from "node:path";
import { strToU8, zipSync } from "fflate";
import type { UndoOp } from "./undoStore.ts";
import { relPath, resolvePath } from "./sandbox.ts";
import { snap } from "./writeTools.ts";

type Dict = Record<string, unknown>;

export const MAX_BLOCKS = 4000;
export const MAX_CELL_CHARS = 20000;
export const MAX_SHEETS = 50;
export const MAX_SLIDES = 60;
export const MAX_BULLETS = 30;

const ILLEGAL_XML = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

/** doc_create 的「预期失败」：调用方把 message 原样回灌给模型。 */
export class DocCreateError extends Error {}

/** XML 文本转义：去掉非法控制字符，再转义 & < > "（与 Python 的 escape 对齐）。 */
export function escapeXml(v: unknown): string {
  return (v === null || v === undefined ? "" : String(v))
    .replace(ILLEGAL_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 归一化 blocks：字符串当段落，对象原样保留，其余丢弃；超过上限报错。 */
export function normalizeBlocks(blocks: unknown): Dict[] {
  const out: Dict[] = [];
  for (const b of asList(blocks)) {
    if (typeof b === "string") out.push({ type: "paragraph", text: b });
    else if (isDict(b)) out.push(b);
  }
  if (out.length > MAX_BLOCKS) {
    throw new DocCreateError(`blocks 太多（${out.length} 条，上限 ${MAX_BLOCKS} 条）`);
  }
  return out;
}

function blockKind(b: Dict): string {
  return String(b["type"] ?? b["kind"] ?? "paragraph").trim().toLowerCase();
}

function blockText(b: Dict): string {
  return String(b["text"] ?? "");
}

// ============================================================
// docx（WordprocessingML）
// ============================================================

const DOCX_CT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

function headingStyle(level: number, size: number, before: number): string {
  return '<w:style w:type="paragraph" w:styleId="Heading' + level + '">'
    + '<w:name w:val="heading ' + level + '"/><w:basedOn w:val="Normal"/>'
    + '<w:next w:val="Normal"/><w:qFormat/>'
    + `<w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="120"/>`
    + `<w:outlineLvl w:val="${level - 1}"/></w:pPr>`
    + `<w:rPr><w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr>`
    + "</w:style>";
}

const DOCX_STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
  + "<w:docDefaults><w:rPrDefault><w:rPr>"
  + '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
  + '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>'
  + '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/>'
  + "</w:pPr></w:pPrDefault></w:docDefaults>"
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
  + '<w:name w:val="Normal"/><w:qFormat/></w:style>'
  + headingStyle(1, 40, 240)
  + headingStyle(2, 32, 200)
  + headingStyle(3, 28, 160)
  + headingStyle(4, 26, 140)
  + '<w:style w:type="table" w:styleId="TableGrid">'
  + '<w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>'
  + '<w:top w:val="single" w:sz="4" w:color="auto"/>'
  + '<w:left w:val="single" w:sz="4" w:color="auto"/>'
  + '<w:bottom w:val="single" w:sz="4" w:color="auto"/>'
  + '<w:right w:val="single" w:sz="4" w:color="auto"/>'
  + '<w:insideH w:val="single" w:sz="4" w:color="auto"/>'
  + '<w:insideV w:val="single" w:sz="4" w:color="auto"/>'
  + "</w:tblBorders></w:tblPr></w:style>"
  + "</w:styles>";

/** 一段文本 -> 若干 <w:r>；\n 用 <w:br/> 表示。 */
function wTextRuns(text: string, bold = false): string {
  const rpr = bold ? "<w:rPr><w:b/></w:rPr>" : "";
  const parts: string[] = [];
  String(text).split("\n").forEach((line, i) => {
    if (i) parts.push(`<w:r>${rpr}<w:br/></w:r>`);
    parts.push(`<w:r>${rpr}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`);
  });
  return parts.join("");
}

function wP(text: string, style?: string, indent = 0, bold = false): string {
  let ppr = "";
  if (style) ppr += `<w:pStyle w:val="${style}"/>`;
  if (indent) ppr += `<w:ind w:left="${Math.trunc(indent)}"/>`;
  const head = ppr ? `<w:pPr>${ppr}</w:pPr>` : "";
  return `<w:p>${head}${wTextRuns(text, bold)}</w:p>`;
}

function wTable(rowsIn: unknown): string {
  const rows = asList(rowsIn).map((r) => asList(r)).filter((r) => r.length > 0);
  if (!rows.length) return "";
  const out: string[] = ['<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>'
    + '<w:tblW w:w="0" w:type="auto"/></w:tblPr>'];
  rows.forEach((row, ri) => {
    out.push("<w:tr>");
    for (const cell of row) {
      const text = String(cell ?? "").slice(0, MAX_CELL_CHARS);
      out.push('<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>'
        + `${wP(text, undefined, 0, ri === 0)}</w:tc>`);
    }
    out.push("</w:tr>");
  });
  out.push("</w:tbl>");
  // 表格后面补一个空段，避免两张表贴在一起（Word 会把它们合并）
  out.push("<w:p/>");
  return out.join("");
}

/** 生成 docx 字节。 */
export function docxBytes(title: string, blocks: unknown): Uint8Array {
  const body: string[] = [];
  if (title) body.push(wP(title, "Heading1"));
  for (const b of normalizeBlocks(blocks)) {
    const kind = blockKind(b);
    const text = b["text"];
    if (["title", "h1", "heading", "heading1"].includes(kind)) {
      body.push(wP(blockText(b), "Heading1"));
    } else if (["h2", "heading2"].includes(kind)) {
      body.push(wP(blockText(b), "Heading2"));
    } else if (["h3", "heading3"].includes(kind)) {
      body.push(wP(blockText(b), "Heading3"));
    } else if (["h4", "heading4"].includes(kind)) {
      body.push(wP(blockText(b), "Heading4"));
    } else if (["bullet", "list", "li", "item"].includes(kind)) {
      for (const line of blockText(b).split("\n")) {
        if (line.trim()) body.push(wP("• " + line.trim(), undefined, 360));
      }
    } else if (["number", "ordered"].includes(kind)) {
      let n = 0;
      for (const line of blockText(b).split("\n")) {
        if (!line.trim()) continue;
        n += 1;
        body.push(wP(`${n}. ${line.trim()}`, undefined, 360));
      }
    } else if (["table", "grid"].includes(kind)) {
      body.push(wTable(b["rows"]));
    } else if (["pagebreak", "page_break", "hr"].includes(kind)) {
      body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    } else {
      body.push(wP(text === null || text === undefined ? "" : String(text)));
    }
  }
  const sect = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
    + '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"'
    + ' w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>';
  const doc = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${body.join("")}${sect}</w:body></w:document>`;
  return zipSync({
    "[Content_Types].xml": strToU8(DOCX_CT),
    "_rels/.rels": strToU8(ROOT_RELS),
    "word/_rels/document.xml.rels": strToU8(DOC_RELS),
    "word/document.xml": strToU8(doc),
    "word/styles.xml": strToU8(DOCX_STYLES),
  });
}

// ============================================================
// xlsx（SpreadsheetML）
// ============================================================

const XLSX_CT_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`;

/** 0 -> A, 25 -> Z, 26 -> AA */
export function colName(idx: number): string {
  let s = "";
  let n = Math.trunc(idx);
  while (true) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
    if (n < 0) return s;
  }
}

/** 单个单元格的 XML；空值不产出节点。 */
export function cellXml(ref: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "boolean") {
    return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
  const text = escapeXml(String(value).slice(0, MAX_CELL_CHARS));
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

/** 工作表名：去掉 Excel 禁用字符、截到 31 字、重名去重。 */
function sheetNameOf(raw: unknown, index: number, used: Set<string>): string {
  const fallback = `Sheet${index + 1}`;
  const cleaned = String(raw ?? fallback).replace(/[\[\]:*?/\\]/g, "_");
  let name = (cleaned.trim() || fallback).slice(0, 31);
  let k = 0;
  while (used.has(name.toLowerCase())) {
    k += 1;
    const suffix = `_${k}`;
    name = (name.slice(0, 31 - suffix.length) + suffix).slice(0, 31);
  }
  used.add(name.toLowerCase());
  return name;
}

/** 生成 xlsx 字节；sheets 为空时回退到 blocks 里的 table。 */
export function xlsxBytes(_title: string, sheetsIn: unknown, blocks?: unknown): Uint8Array {
  let sheetList = asList(sheetsIn);
  if (!sheetList.length && blocks) {
    // 也接受 blocks 里的表格：每个 table 一张 sheet
    const tables = normalizeBlocks(blocks)
      .filter((b) => ["table", "grid"].includes(String(b["type"] ?? "").toLowerCase()));
    sheetList = tables.map((b, i) => ({ name: `Sheet${i + 1}`, rows: b["rows"] }));
  }
  const sheets = sheetList.filter(isDict);
  if (!sheets.length) {
    throw new DocCreateError("xlsx 需要 sheets（[{name, rows:[[...]]}]）或 blocks 里的 table");
  }
  if (sheets.length > MAX_SHEETS) throw new DocCreateError(`sheet 太多（上限 ${MAX_SHEETS}）`);

  const names: string[] = [];
  const sheetXml: string[] = [];
  const rels: string[] = [];
  const ct: string[] = [];
  const used = new Set<string>();
  sheets.forEach((sh, i) => {
    names.push(sheetNameOf(sh["name"], i, used));
    const body: string[] = [];
    asList(sh["rows"]).forEach((row, ri) => {
      const cells: string[] = [];
      asList(row).forEach((v, ci) => {
        cells.push(cellXml(`${colName(ci)}${ri + 1}`, v));
      });
      if (cells.length) body.push(`<row r="${ri + 1}">${cells.join("")}</row>`);
    });
    sheetXml.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<sheetData>${body.join("")}</sheetData></worksheet>`);
    rels.push(`<Relationship Id="rId${i + 1}" `
      + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
      + `Target="worksheets/sheet${i + 1}.xml"/>`);
    ct.push(`<Override PartName="/xl/worksheets/sheet${i + 1}.xml" `
      + 'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>');
  });

  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${names.map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" `
      + `r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + `${rels.join("")}</Relationships>`;
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(XLSX_CT_HEAD + ct.join("") + "</Types>"),
    "_rels/.rels": strToU8(ROOT_RELS.replace("word/document.xml", "xl/workbook.xml")),
    "xl/workbook.xml": strToU8(workbook),
    "xl/_rels/workbook.xml.rels": strToU8(wbRels),
  };
  sheetXml.forEach((xml, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(xml);
  });
  return zipSync(files);
}

// ============================================================
// pptx（PresentationML）
// ============================================================

const PPTX_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

const PPTX_CT_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`;

const PPTX_ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

const PPTX_THEME = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office">
<a:themeElements>
<a:clrScheme name="Office">
<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
</a:clrScheme>
<a:fontScheme name="Office">
<a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>
<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont>
</a:fontScheme>
<a:fmtScheme name="Office">
<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
<a:lnStyleLst><a:ln w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst>
<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
</a:fmtScheme>
</a:themeElements>
</a:theme>`;

const PPTX_MASTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster ${PPTX_NS}>
<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>
<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
<p:txStyles>
<p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="3600" b="1"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>
<p:bodyStyle><a:lvl1pPr marL="342900" indent="-342900"><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/><a:defRPr sz="2000"/></a:lvl1pPr></p:bodyStyle>
<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle>
</p:txStyles>
</p:sldMaster>`;

const PPTX_LAYOUT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout ${PPTX_NS} type="blank" preserve="1">
<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`;

const PPTX_MASTER_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

const PPTX_LAYOUT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

const PPTX_SLIDE_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;

interface Slide {
  title: string;
  bullets: string[];
}

/** 把 blocks 变成 [{title, bullets}]：h1/heading/title 开新页，其余进当前页要点。 */
export function pptxSlides(title: string, blocks: unknown): Slide[] {
  const slides: Slide[] = [];
  if (title) slides.push({ title, bullets: [] });
  for (const b of normalizeBlocks(blocks)) {
    const kind = blockKind(b);
    if (kind === "slide") {
      slides.push({
        title: String(b["title"] ?? ""),
        bullets: asList(b["bullets"]).map((x) => String(x)),
      });
    } else if (["title", "h1", "heading", "heading1", "h2", "heading2", "section"].includes(kind)) {
      slides.push({ title: blockText(b), bullets: [] });
    } else if (["table", "grid"].includes(kind)) {
      if (!slides.length) slides.push({ title: "", bullets: [] });
      const rows = asList(b["rows"]).map((r) => asList(r)).filter((r) => r.length > 0);
      slides[slides.length - 1].bullets.push(...rows.map((r) => r.map((c) => String(c)).join(" | ")));
    } else {
      if (!slides.length) slides.push({ title: "", bullets: [] });
      const lines = blockText(b).split("\n").map((x) => x.trim()).filter((x) => x);
      slides[slides.length - 1].bullets.push(...(lines.length ? lines : [""]));
    }
  }
  const kept = slides.filter((s) => s.title.trim() || s.bullets.length);
  if (!kept.length) {
    throw new DocCreateError("pptx 没有内容：给 title，或 blocks 里用 heading / slide 分页");
  }
  if (kept.length > MAX_SLIDES) {
    throw new DocCreateError(`页数太多（${kept.length}，上限 ${MAX_SLIDES}）`);
  }
  return kept;
}

function pTextShape(
  sid: number, name: string, x: number, y: number, cx: number, cy: number,
  text: string, size: number, bold = false,
): string {
  let runs = "";
  String(text).split("\n").forEach((line, i) => {
    if (i) runs += "<a:br/>";
    runs += `<a:r><a:rPr lang="zh-CN" sz="${size}"${bold ? ' b="1"' : ""}/>`
      + `<a:t>${escapeXml(line)}</a:t></a:r>`;
  });
  // 标题用真正的 title 占位符：PowerPoint 的大纲视图 / 辅助功能才认得出
  const ph = bold ? '<p:ph type="title"/>' : "<p:ph/>";
  return `<p:sp><p:nvSpPr><p:cNvPr id="${sid}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/>`
    + `</p:cNvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr>`
    + `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm></p:spPr>`
    + `<p:txBody><a:bodyPr${bold ? ' anchor="b"' : ""}/><a:lstStyle/><a:p>${runs}</a:p>`
    + "</p:txBody></p:sp>";
}

function pBulletsShape(
  sid: number, bullets: string[], x: number, y: number, cx: number, cy: number,
): string {
  const paras = bullets.slice(0, MAX_BULLETS).map((line) => "<a:p><a:pPr lvl=\"0\">"
    + '<a:buFont typeface="Arial"/><a:buChar char="&#8226;"/>'
    + `</a:pPr><a:r><a:rPr lang="zh-CN" sz="2000"/><a:t>`
    + `${escapeXml(String(line).slice(0, MAX_CELL_CHARS))}</a:t></a:r></a:p>`);
  return `<p:sp><p:nvSpPr><p:cNvPr id="${sid}" name="Content"/><p:cNvSpPr><a:spLocks noGrp="1"/>`
    + '</p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>'
    + `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm></p:spPr>`
    + `<p:txBody><a:bodyPr/><a:lstStyle/>${paras.join("")}</p:txBody></p:sp>`;
}

/** 生成 pptx 字节。 */
export function pptxBytes(title: string, blocks: unknown): Uint8Array {
  const slides = pptxSlides(title, blocks);
  const files: Record<string, Uint8Array> = {};
  const slideEntries: string[] = [];
  const ct: string[] = [];
  const rels: string[] = [];
  slides.forEach((s, i) => {
    const n = i + 1;
    const shapes: string[] = [];
    if (s.title.trim()) {
      shapes.push(pTextShape(2, "Title", 838200, 365125, 10515600, 1325563, s.title, 3600, true));
    }
    if (s.bullets.length) {
      const top = s.title.trim() ? 1825625 : 838200;
      shapes.push(pBulletsShape(3, s.bullets, 838200, top, 10515600, 6858000 - top - 457200));
    }
    const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<p:sld ${PPTX_NS}><p:cSld><p:spTree>`
      + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
      + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
      + '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
      + `${shapes.join("")}</p:spTree></p:cSld>`
      + "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>";
    files[`ppt/slides/slide${n}.xml`] = strToU8(xml);
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = strToU8(PPTX_SLIDE_RELS);
    slideEntries.push(`<p:sldId id="${255 + n}" r:id="rId${n + 1}"/>`);
    ct.push(`<Override PartName="/ppt/slides/slide${n}.xml" `
      + 'ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>');
    rels.push(`<Relationship Id="rId${n + 1}" `
      + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" '
      + `Target="slides/slide${n}.xml"/>`);
  });
  const presentation = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:presentation ${PPTX_NS}><p:sldMasterIdLst>`
    + '<p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
    + `<p:sldIdLst>${slideEntries.join("")}</p:sldIdLst>`
    + '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>'
    + "</p:presentation>";
  const presRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/'
    + '2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>'
    + `${rels.join("")}</Relationships>`;
  files["[Content_Types].xml"] = strToU8(PPTX_CT_HEAD + ct.join("") + "</Types>");
  files["_rels/.rels"] = strToU8(PPTX_ROOT_RELS);
  files["ppt/presentation.xml"] = strToU8(presentation);
  files["ppt/_rels/presentation.xml.rels"] = strToU8(presRels);
  files["ppt/slideMasters/slideMaster1.xml"] = strToU8(PPTX_MASTER);
  files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = strToU8(PPTX_MASTER_RELS);
  files["ppt/slideLayouts/slideLayout1.xml"] = strToU8(PPTX_LAYOUT);
  files["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = strToU8(PPTX_LAYOUT_RELS);
  files["ppt/theme/theme1.xml"] = strToU8(PPTX_THEME);
  return zipSync(files);
}

// ============================================================
// pdf（pdfkit）
// ============================================================

const MM = 72 / 25.4;
const PDF_MARGIN_X = 20 * MM;
const PDF_MARGIN_Y = 18 * MM;
const PDF_BODY_SIZE = 11;
const PDF_BODY_LEADING = 17;

const PDF_FONT_CANDIDATES = [
  "C:/Windows/Fonts/Deng.ttf",
  "C:/Windows/Fonts/simhei.ttf",
  "C:/Windows/Fonts/msyh.ttc",
  "C:/Windows/Fonts/simsun.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
];
const PDF_HEAD_CANDIDATES = [
  "C:/Windows/Fonts/Dengb.ttf",
  "C:/Windows/Fonts/simhei.ttf",
  "C:/Windows/Fonts/msyhbd.ttc",
  ...PDF_FONT_CANDIDATES,
];

/** 当前机器是否有可用的中文字体（CI 的精简镜像可能没有）。 */
export function hasPdfCjkFont(): boolean {
  return !!firstExisting(PDF_FONT_CANDIDATES);
}

interface PdfDoc {
  page: { width: number; height: number };
  y: number;
  font(name: string, size?: number): PdfDoc;
  fontSize(n: number): PdfDoc;
  fillColor(c: string): PdfDoc;
  strokeColor(c: string): PdfDoc;
  lineWidth(n: number): PdfDoc;
  text(text: string, x?: number, y?: number, opts?: Dict): PdfDoc;
  heightOfString(text: string, opts?: Dict): number;
  addPage(): PdfDoc;
  moveTo(x: number, y: number): PdfDoc;
  lineTo(x: number, y: number): PdfDoc;
  stroke(): PdfDoc;
  rect(x: number, y: number, w: number, h: number): PdfDoc;
  fill(color?: string): PdfDoc;
  registerFont(name: string, src: string, family?: string): PdfDoc;
  on(ev: string, cb: (...args: unknown[]) => void): PdfDoc;
  end(): void;
}

type PdfCtor = new (opts?: Dict) => PdfDoc;

const nodeRequire = createRequire(import.meta.url);
let pdfCtorCache: PdfCtor | null = null;

/** 运行时加载 pdfkit；没装依赖时给出明确错误而不是崩在 import 阶段。 */
function pdfCtor(): PdfCtor {
  if (pdfCtorCache) return pdfCtorCache;
  try {
    pdfCtorCache = nodeRequire("pdfkit") as PdfCtor;
  } catch {
    throw new DocCreateError("缺少 pdfkit，无法生成 PDF：请先安装依赖（bun add pdfkit）");
  }
  return pdfCtorCache;
}

function firstExisting(paths: string[]): string {
  for (const p of paths) if (existsSync(p)) return p;
  return "";
}

function pickFonts(): { body: string; head: string } {
  const body = firstExisting(PDF_FONT_CANDIDATES);
  if (!body) {
    throw new DocCreateError("找不到可用的中文字体（需要 DengXian / 黑体 / Noto CJK 之一）");
  }
  return { body, head: firstExisting(PDF_HEAD_CANDIDATES) || body };
}

/** 去掉非法控制字符（PDF 用原始文本，不做 XML 转义）。 */
function pdfSafe(v: unknown): string {
  return String(v ?? "").replace(ILLEGAL_XML, "");
}

interface PdfStyle {
  font: "body" | "head";
  size: number;
  leading: number;
  before: number;
}

const PDF_STYLES: Record<string, PdfStyle> = {
  normal: { font: "body", size: PDF_BODY_SIZE, leading: PDF_BODY_LEADING, before: 0 },
  h1: { font: "head", size: 20, leading: 28, before: 6 },
  h2: { font: "head", size: 16, leading: 23, before: 10 },
  h3: { font: "head", size: 13.5, leading: 20, before: 8 },
  h4: { font: "head", size: 12, leading: 18, before: 6 },
};

class PdfWriter {
  d: PdfDoc;
  contentW: number;
  bottom: number;

  constructor(d: PdfDoc) {
    this.d = d;
    this.contentW = d.page.width - PDF_MARGIN_X * 2;
    this.bottom = d.page.height - PDF_MARGIN_Y;
  }

  private ensure(h: number): void {
    if (this.d.y + h > this.bottom) this.d.addPage();
  }

  /** 正文段落（含标题）。 */
  paragraph(text: string, style: PdfStyle): void {
    const d = this.d;
    d.y += style.before;
    const gap = Math.max(0, style.leading - style.size * 1.2);
    const height = d.heightOfString(text || " ", { width: this.contentW, lineGap: gap });
    this.ensure(Math.max(style.leading, height));
    d.font(style.font).fontSize(style.size).fillColor("#101418");
    d.text(text, PDF_MARGIN_X, d.y, { width: this.contentW, lineGap: gap });
  }

  /** 列表项：prefix + 缩进。 */
  item(text: string, indent: number): void {
    const d = this.d;
    const width = this.contentW - indent;
    const gap = Math.max(0, PDF_BODY_LEADING - PDF_BODY_SIZE * 1.2);
    const height = d.heightOfString(text || " ", { width, lineGap: gap });
    this.ensure(Math.max(PDF_BODY_LEADING, height));
    d.font("body").fontSize(PDF_BODY_SIZE).fillColor("#101418");
    d.text(text, PDF_MARGIN_X + indent, d.y, { width, lineGap: gap });
  }

  /** 表格：等宽列 + 灰色网格，首行浅色底。 */
  table(rowsIn: unknown): void {
    const rows = asList(rowsIn).map((r) => asList(r)).filter((r) => r.length > 0);
    if (!rows.length) return;
    const d = this.d;
    const cols = Math.max(1, ...rows.map((r) => r.length));
    const colW = this.contentW / cols;
    const pad = 4;
    for (let ri = 0; ri < rows.length; ri += 1) {
      const cells = rows[ri].map((c) => pdfSafe(c).slice(0, MAX_CELL_CHARS));
      const heights = cells.map(
        (c) => d.heightOfString(c || " ", { width: colW - pad * 2 }) + pad * 2,
      );
      const rowH = Math.max(14, ...heights);
      if (d.y + rowH > this.bottom) d.addPage();
      const x0 = PDF_MARGIN_X;
      const y0 = d.y;
      if (ri === 0) d.fillColor("#f2f4f7").rect(x0, y0, colW * cols, rowH).fill();
      d.font("body").fontSize(PDF_BODY_SIZE).fillColor("#101418");
      for (let ci = 0; ci < cols; ci += 1) {
        d.text(cells[ci] ?? "", x0 + ci * colW + pad, y0 + pad, { width: colW - pad * 2 });
      }
      d.strokeColor("#999999").lineWidth(0.5);
      for (let ci = 0; ci <= cols; ci += 1) {
        d.moveTo(x0 + ci * colW, y0).lineTo(x0 + ci * colW, y0 + rowH).stroke();
      }
      d.moveTo(x0, y0).lineTo(x0 + colW * cols, y0).stroke();
      d.moveTo(x0, y0 + rowH).lineTo(x0 + colW * cols, y0 + rowH).stroke();
      d.y = y0 + rowH;
    }
    d.y += 8;
  }
}

/** 生成 PDF 字节（pdfkit 输出是流式的，因此 async）。 */
export async function pdfBytes(title: string, blocks: unknown): Promise<Buffer> {
  const fonts = pickFonts();
  const Ctor = pdfCtor();
  const d = new Ctor({
    size: "A4",
    margins: { top: PDF_MARGIN_Y, bottom: PDF_MARGIN_Y, left: PDF_MARGIN_X, right: PDF_MARGIN_X },
    info: { Title: title || "document", Creator: "Galgame Monster" },
  });
  try {
    d.registerFont("body", fonts.body);
    d.registerFont("head", fonts.head);
  } catch (e) {
    throw new DocCreateError(`嵌入字体失败：${(e as Error).message ?? e}`);
  }
  const w = new PdfWriter(d);
  let rendered = false;
  if (title) {
    w.paragraph(pdfSafe(title), PDF_STYLES["h1"]);
    rendered = true;
  }
  for (const b of normalizeBlocks(blocks)) {
    const kind = blockKind(b);
    const text = b["text"];
    if (["title", "h1", "heading", "heading1"].includes(kind)) {
      w.paragraph(pdfSafe(text), PDF_STYLES["h1"]);
      rendered = true;
    } else if (["h2", "heading2"].includes(kind)) {
      w.paragraph(pdfSafe(text), PDF_STYLES["h2"]);
      rendered = true;
    } else if (["h3", "heading3"].includes(kind)) {
      w.paragraph(pdfSafe(text), PDF_STYLES["h3"]);
      rendered = true;
    } else if (["h4", "heading4"].includes(kind)) {
      w.paragraph(pdfSafe(text), PDF_STYLES["h4"]);
      rendered = true;
    } else if (["bullet", "list", "li", "item"].includes(kind)) {
      const items = pdfSafe(text).split("\n").map((x) => x.trim()).filter((x) => x);
      if (items.length) {
        for (const line of items) w.item("• " + line, 16);
        rendered = true;
      }
    } else if (["number", "ordered"].includes(kind)) {
      const items = pdfSafe(text).split("\n").map((x) => x.trim()).filter((x) => x);
      if (items.length) {
        items.forEach((line, i) => w.item(`${i + 1}. ${line}`, 16));
        rendered = true;
      }
    } else if (["table", "grid"].includes(kind)) {
      const rows = asList(b["rows"]).map((r) => asList(r)).filter((r) => r.length > 0);
      if (rows.length) {
        w.table(rows);
        rendered = true;
      }
    } else if (["pagebreak", "page_break"].includes(kind)) {
      d.addPage();
      rendered = true;
    } else if (kind === "hr") {
      d.y += 10;
      rendered = true;
    } else {
      w.paragraph(text === null || text === undefined ? "" : pdfSafe(text), PDF_STYLES["normal"]);
      rendered = true;
    }
  }
  if (!rendered) throw new DocCreateError("没有内容：请给 title 或 blocks");

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    d.on("data", (c: unknown) => chunks.push(Buffer.from(c as Uint8Array)));
    d.on("end", () => resolve(Buffer.concat(chunks)));
    d.on("error", (e: unknown) => reject(e));
    d.end();
  });
}

// ============================================================
// 工具入口
// ============================================================

export interface DocCreateResult {
  text: string;
  undo: UndoOp[] | null;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * doc_create 入口：生成并原子落盘（同目录 .part-* → rename）。
 * 失败返回「❌ …」文本，不抛异常；路径越界仍由 resolvePath 抛 SandboxError。
 */
export async function docCreate(root: unknown, argsIn: unknown): Promise<DocCreateResult> {
  const a = isDict(argsIn) ? argsIn : {};
  const dest = String(a["path"] ?? "").trim();
  if (!dest) {
    return { text: "❌ 缺少 path（沙箱内目标文件，扩展名 .docx / .xlsx / .pdf）", undo: null };
  }
  const ext = extname(dest).toLowerCase();
  if (![".docx", ".xlsx", ".pdf", ".pptx"].includes(ext)) {
    return {
      text: `❌ 不支持的扩展名 ${ext || "（无）"}：doc_create 只写 .docx / .xlsx / .pdf / .pptx；`
        + "纯文本 / Markdown 请用 write_file",
      undo: null,
    };
  }
  const p = resolvePath(root, dest);
  if (isDir(p)) return { text: "❌ 目标是目录，不能写入：" + relPath(root, p), undo: null };
  if (exists(p) && !Boolean(a["overwrite"])) {
    return { text: `❌ 目标已存在：${relPath(root, p)}。确认覆盖请传 overwrite=true`, undo: null };
  }

  const title = String(a["title"] ?? "").trim();
  const blocks = a["blocks"];
  let data: Uint8Array;
  try {
    if (ext === ".docx") data = docxBytes(title, blocks);
    else if (ext === ".xlsx") data = xlsxBytes(title, a["sheets"], blocks);
    else if (ext === ".pptx") data = pptxBytes(title, blocks);
    else data = await pdfBytes(title, blocks);
  } catch (e) {
    if (e instanceof DocCreateError) return { text: "❌ " + e.message, undo: null };
    return { text: "❌ 生成失败：" + ((e as Error).message ?? e), undo: null };
  }

  const parent = dirname(p);
  const undoOp = snap(p);
  if (parent) mkdirSync(parent, { recursive: true });
  // 先写同目录临时文件再 rename：中途失败不留半截文件
  const tmp = p + ".part-" + randomBytes(4).toString("hex");
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, p);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 临时文件可能没写出来 */
    }
    return { text: "❌ 写入失败：" + ((e as Error).message ?? e), undo: null };
  }

  const kinds: Record<string, string> = {
    ".docx": "Word 文档", ".xlsx": "Excel 表格", ".pdf": "PDF", ".pptx": "PPT 演示文稿",
  };
  const kind = kinds[ext] ?? "文档";
  const sizeKb = Math.max(1, Math.floor(data.length / 1024));
  const verb = undoOp.kind === "restore" ? (undoOp.existed ? "覆盖" : "生成") : "生成";
  return {
    text: `已${verb}${kind}：${relPath(root, p)}（${sizeKb} KB）\n用户在沙箱里直接打开即可。`,
    undo: [undoOp],
  };
}

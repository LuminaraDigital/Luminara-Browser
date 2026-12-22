import {
  inlinePlainText,
  parseInline,
  safeHttpUrl,
  type MdInline,
  type ParseOptions
} from "./markdown-inline";

export { inlinePlainText, parseInline, safeHttpUrl, type MdInline, type ParseOptions };

export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";
export type CellAlign = "left" | "center" | "right" | null;

export interface MdListItem {
  checked?: boolean;
  children: MdBlock[];
}

export type MdBlock =
  | { type: "heading"; depth: 1 | 2 | 3 | 4 | 5 | 6; children: MdInline[] }
  | { type: "paragraph"; children: MdInline[]; isLabel?: boolean }
  | { type: "code"; lang: string; value: string }
  | { type: "blockquote"; children: MdBlock[] }
  | { type: "callout"; kind: CalloutKind; children: MdBlock[] }
  | { type: "list"; ordered: boolean; start: number; items: MdListItem[] }
  | { type: "table"; headers: MdInline[][]; alignments: CellAlign[]; rows: MdInline[][][] }
  | { type: "hr" };

const MAX_INPUT_CHARS = 200_000;
const MAX_BLOCK_DEPTH = 6;

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const UL_RE = /^([ \t]*)([-*+\u2022])[ \t]+(.*)$/;
const OL_RE = /^([ \t]*)(\d{1,9})([.)])[ \t]+(.*)$/;
const TASK_RE = /^\[([ xX])\][ \t]+(.*)$/;
const QUOTE_RE = /^ {0,3}> ?(.*)$/;
const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(.*)$/i;
const TABLE_SEP_RE = /^\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;
const TABLE_SEP_SINGLE_RE = /^\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;

export function parseMarkdown(source: string, options: ParseOptions = {}): MdBlock[] {
  const normalized = String(source ?? "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];
  if (normalized.length > MAX_INPUT_CHARS) {
    const head = parseBlocks(normalized.slice(0, MAX_INPUT_CHARS).split("\n"), options, 0);
    const tail = normalized.slice(MAX_INPUT_CHARS).trim();
    if (tail) head.push({ type: "paragraph", children: [{ type: "text", value: tail }] });
    return head;
  }
  return parseBlocks(normalized.split("\n"), options, 0);
}

function measureIndent(prefix: string): number {
  let width = 0;
  for (let i = 0; i < prefix.length; i++) width += prefix[i] === "\t" ? 2 : 1;
  return width;
}

function stripIndent(line: string, count: number): string {
  let width = 0;
  let i = 0;
  while (i < line.length && width < count) {
    if (line[i] === " ") { width += 1; i += 1; }
    else if (line[i] === "\t") { width += 2; i += 1; }
    else break;
  }
  return line.slice(i);
}

function matchListStart(line: string): { ordered: boolean; indent: number; start: number; markerLen: number; rest: string } | null {
  if (HR_RE.test(line)) return null;
  const ul = UL_RE.exec(line);
  if (ul) return { ordered: false, indent: measureIndent(ul[1]), start: 1, markerLen: ul[2].length + 1, rest: ul[3] };
  const ol = OL_RE.exec(line);
  if (ol) return { ordered: true, indent: measureIndent(ol[1]), start: Number(ol[2]), markerLen: ol[2].length + ol[3].length + 1, rest: ol[4] };
  return null;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  return TABLE_SEP_RE.test(trimmed) || TABLE_SEP_SINGLE_RE.test(trimmed);
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inTicks = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (s[i + run] === "`") run += 1;
      if (inTicks === 0) inTicks = run;
      else if (inTicks === run) inTicks = 0;
      current += s.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (ch === "|" && inTicks === 0) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseAlignments(sepLine: string): CellAlign[] {
  return splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return null;
  });
}

function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i];
  if (!line.trim()) return true;
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line)) return true;
  if (matchListStart(line)) return true;
  return i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1]);
}

function isStandaloneLabel(children: MdInline[]): boolean {
  if (children.length === 0 || children.length > 2 || children[0].type !== "strong") return false;
  if (children.length === 2 && (children[1].type !== "text" || !/^[:\s]*$/.test(children[1].value))) return false;
  const text = inlinePlainText(children).trim();
  return text.length > 0 && text.length <= 64 && !text.includes("\n");
}

function parseBlocks(lines: string[], options: ParseOptions, depth: number): MdBlock[] {
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const markerChar = fence[1][0];
      const markerLen = fence[1].length;
      const rawLang = fence[2].trim().split(/\s+/)[0] ?? "";
      const lang = rawLang.toLowerCase().replace(/[^a-z0-9_+#.-]/g, "");
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeMatch = CLOSE_FENCE_RE.exec(lines[i]);
        if (closeMatch && closeMatch[1][0] === markerChar && closeMatch[1].length >= markerLen) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang, value: body.join("\n") });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const raw = (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      blocks.push({ type: "heading", depth: level, children: parseInline(raw, options, 0) });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    if (quote && depth < MAX_BLOCK_DEPTH) {
      const inner: string[] = [];
      while (i < lines.length) {
        const q = QUOTE_RE.exec(lines[i]);
        if (!q) break;
        inner.push(q[1]);
        i += 1;
      }
      const callout = inner.length > 0 ? CALLOUT_RE.exec(inner[0].trim()) : null;
      if (callout) {
        const kind = callout[1].toLowerCase() as CalloutKind;
        const restLines = callout[2] ? [callout[2], ...inner.slice(1)] : inner.slice(1);
        blocks.push({ type: "callout", kind, children: parseBlocks(restLines, options, depth + 1) });
      } else {
        blocks.push({ type: "blockquote", children: parseBlocks(inner, options, depth + 1) });
      }
      continue;
    }

    if (i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1])) {
      const rawHeaders = splitTableRow(line);
      const alignments = parseAlignments(lines[i + 1]);
      if (rawHeaders.length === alignments.length && rawHeaders.length > 0) {
        const headers = rawHeaders.map((cell) => parseInline(cell, options, 0));
        const rows: MdInline[][][] = [];
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i];
          if (!rowLine.trim() || !rowLine.includes("|") || FENCE_RE.test(rowLine) || HEADING_RE.test(rowLine) || HR_RE.test(rowLine)) {
            break;
          }
          const rawCells = splitTableRow(rowLine);
          rows.push(headers.map((_, c) => parseInline(rawCells[c] ?? "", options, 0)));
          i += 1;
        }
        blocks.push({ type: "table", headers, alignments, rows });
        continue;
      }
    }

    const firstList = matchListStart(line);
    if (firstList && depth < MAX_BLOCK_DEPTH) {
      const { ordered, indent: baseIndent, start } = firstList;
      const items: MdListItem[] = [];
      while (i < lines.length) {
        const itemStart = matchListStart(lines[i]);
        if (!itemStart || itemStart.ordered !== ordered || Math.abs(itemStart.indent - baseIndent) > 1) break;
        const contentIndent = itemStart.indent + Math.min(itemStart.markerLen, 4);
        const itemLines: string[] = [itemStart.rest];
        i += 1;
        while (i < lines.length) {
          const next = lines[i];
          if (!next.trim()) {
            let look = i + 1;
            while (look < lines.length && !lines[look].trim()) look += 1;
            if (look < lines.length && measureIndent(lines[look].match(/^[ \t]*/)?.[0] ?? "") >= contentIndent) {
              itemLines.push("");
              i += 1;
              continue;
            }
            break;
          }
          const nextIndent = measureIndent(next.match(/^[ \t]*/)?.[0] ?? "");
          if (nextIndent >= contentIndent) {
            itemLines.push(stripIndent(next, contentIndent));
            i += 1;
            continue;
          }
          const nextList = matchListStart(next);
          if (nextList) {
            if (nextList.indent > baseIndent + 1) {
              itemLines.push(stripIndent(next, baseIndent + 2));
              i += 1;
              continue;
            }
            break;
          }
          if (FENCE_RE.test(next) || HEADING_RE.test(next) || HR_RE.test(next) || QUOTE_RE.test(next)) break;
          itemLines.push(next.trim());
          i += 1;
        }
        let checked: boolean | undefined;
        if (!ordered && itemLines.length > 0) {
          const task = TASK_RE.exec(itemLines[0]);
          if (task) {
            checked = task[1].toLowerCase() === "x";
            itemLines[0] = task[2];
          }
        }
        const children = parseBlocks(itemLines, options, depth + 1);
        for (const child of children) {
          if (child.type === "paragraph") child.isLabel = false;
        }
        items.push(checked === undefined ? { children } : { checked, children });
      }
      blocks.push({ type: "list", ordered, start, items });
      continue;
    }

    const para: string[] = [line.trimEnd()];
    i += 1;
    while (i < lines.length && !startsBlock(lines, i)) {
      para.push(lines[i].trimEnd());
      i += 1;
    }
    const children = parseInline(para.join("\n"), options, 0);
    blocks.push({ type: "paragraph", children, isLabel: isStandaloneLabel(children) });
  }

  return blocks;
}

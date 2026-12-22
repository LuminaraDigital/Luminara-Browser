export type MdInline =
  | { type: "text"; value: string }
  | { type: "strong"; children: MdInline[] }
  | { type: "em"; children: MdInline[] }
  | { type: "strike"; children: MdInline[] }
  | { type: "code"; value: string }
  | { type: "link"; href: string; children: MdInline[] }
  | { type: "image"; alt: string; href: string | null }
  | { type: "cite"; marker: string; index: number }
  | { type: "break" };

export interface ParseOptions {
  citations?: boolean;
}

const MAX_INLINE_DEPTH = 6;
const ESCAPABLE_RE = /^[\\`*_{}[\]()#+\-.!~|<>]/;
const WORD_CHAR_RE = /[A-Za-z0-9]/;
const CITE_RE = /^\[S(\d{1,3})\](?!\()/;
const URL_RE = /^https?:\/\/[^\s<>"']+/;

export function safeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function inlinePlainText(nodes: MdInline[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text" || node.type === "code") out += node.value;
    else if (node.type === "cite") out += node.marker;
    else if (node.type === "image") out += node.alt;
    else if (node.type === "break") out += "\n";
    else out += inlinePlainText(node.children);
  }
  return out;
}

function pushText(nodes: MdInline[], value: string): void {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === "text") last.value += value;
  else nodes.push({ type: "text", value });
}

function findClosingTicks(text: string, from: number, count: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      if (run === count) return i;
      i += run - 1;
    }
  }
  return -1;
}

function findClosingBracket(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) { i += 1; continue; }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      const close = findClosingTicks(text, i + run, run);
      if (close !== -1) { i = close + run - 1; continue; }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) { i += 1; continue; }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingDelimiter(text: string, from: number, delim: string, checkWord: boolean): number {
  const len = delim.length;
  for (let i = from; i <= text.length - len; i++) {
    if (text[i] === "\\" && i + 1 < text.length) { i += 1; continue; }
    if (text[i] === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      const close = findClosingTicks(text, i + run, run);
      if (close !== -1) { i = close + run - 1; continue; }
    }
    if (!text.startsWith(delim, i)) continue;
    if (len === 2 && text[i + 2] === delim[0] && text[i - 1] && !/\s/.test(text[i - 1])) {
      const afterTriple = text[i + 3] ?? "";
      if (!checkWord || !afterTriple || !WORD_CHAR_RE.test(afterTriple)) return i + 1;
    }
    const prev = text[i - 1] ?? "";
    const next = text[i + len] ?? "";
    if (!prev || /\s/.test(prev)) continue;
    if (checkWord && next && WORD_CHAR_RE.test(next)) continue;
    if (len === 1 && (prev === delim || next === delim)) continue;
    return i;
  }
  return -1;
}

function extractLinkDest(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end !== -1) return trimmed.slice(1, end);
  }
  const space = trimmed.search(/\s/);
  return space === -1 ? trimmed : trimmed.slice(0, space);
}

function trimTrailingUrlPunct(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) { url = url.slice(0, -1); continue; }
    if (last === ")" && (url.match(/\)/g) ?? []).length > (url.match(/\(/g) ?? []).length) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === "]" && (url.match(/\]/g) ?? []).length > (url.match(/\[/g) ?? []).length) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

export function parseInline(text: string, options: ParseOptions = {}, depth = 0): MdInline[] {
  const nodes: MdInline[] = [];
  if (!text) return nodes;
  if (depth >= MAX_INLINE_DEPTH) return [{ type: "text", value: text }];

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (ch === "\n") {
      const last = nodes[nodes.length - 1];
      if (last && last.type === "text" && last.value.endsWith("\\")) last.value = last.value.slice(0, -1);
      nodes.push({ type: "break" });
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < text.length && ESCAPABLE_RE.test(text[i + 1])) {
      pushText(nodes, text[i + 1]);
      i += 2;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      const close = findClosingTicks(text, i + run, run);
      if (close !== -1) {
        let code = text.slice(i + run, close).replace(/\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        nodes.push({ type: "code", value: code });
        i = close + run;
        continue;
      }
      pushText(nodes, "`".repeat(run));
      i += run;
      continue;
    }

    if (ch === "!" && text[i + 1] === "[") {
      const closeB = findClosingBracket(text, i + 1);
      if (closeB !== -1 && text[closeB + 1] === "(") {
        const closeP = findClosingParen(text, closeB + 1);
        if (closeP !== -1) {
          const alt = text.slice(i + 2, closeB).trim();
          const dest = extractLinkDest(text.slice(closeB + 2, closeP));
          nodes.push({ type: "image", alt, href: safeHttpUrl(dest) });
          i = closeP + 1;
          continue;
        }
      }
    }

    if (ch === "[") {
      if (options.citations) {
        const cite = CITE_RE.exec(text.slice(i));
        if (cite) {
          nodes.push({ type: "cite", marker: `[S${cite[1]}]`, index: Number(cite[1]) });
          i += cite[0].length;
          continue;
        }
      }
      const closeB = findClosingBracket(text, i);
      if (closeB !== -1 && text[closeB + 1] === "(") {
        const closeP = findClosingParen(text, closeB + 1);
        if (closeP !== -1) {
          const label = text.slice(i + 1, closeB);
          const dest = extractLinkDest(text.slice(closeB + 2, closeP));
          const href = safeHttpUrl(dest);
          const children = parseInline(label, options, depth + 1);
          if (href) nodes.push({ type: "link", href, children });
          else for (const child of children) nodes.push(child);
          i = closeP + 1;
          continue;
        }
      }
    }

    if ((ch === "h" || ch === "H") && (i === 0 || /[\s([\u00A0]/.test(text[i - 1]))) {
      const match = URL_RE.exec(text.slice(i));
      if (match) {
        const rawUrl = trimTrailingUrlPunct(match[0]);
        const href = safeHttpUrl(rawUrl);
        if (href) {
          nodes.push({ type: "link", href, children: [{ type: "text", value: rawUrl }] });
          i += rawUrl.length;
          continue;
        }
      }
    }

    if (ch === "*" || ch === "_" || ch === "~") {
      const checkWord = ch === "_";
      const prev = text[i - 1] ?? "";
      const canOpenWord = !checkWord || !prev || !WORD_CHAR_RE.test(prev);
      const candidates = ch === "~" ? ["~~"] : [ch.repeat(3), ch.repeat(2), ch];
      let matched = false;
      for (const delim of candidates) {
        if (!text.startsWith(delim, i) || !canOpenWord) continue;
        const after = text[i + delim.length] ?? "";
        if (!after || /\s/.test(after) || after === ch) continue;
        const close = findClosingDelimiter(text, i + delim.length, delim, checkWord);
        if (close === -1) continue;
        const inner = parseInline(text.slice(i + delim.length, close), options, depth + 1);
        if (delim === "~~") nodes.push({ type: "strike", children: inner });
        else if (delim.length === 3) nodes.push({ type: "strong", children: [{ type: "em", children: inner }] });
        else if (delim.length === 2) nodes.push({ type: "strong", children: inner });
        else nodes.push({ type: "em", children: inner });
        i = close + delim.length;
        matched = true;
        break;
      }
      if (matched) continue;
    }

    pushText(nodes, ch);
    i += 1;
  }

  return nodes;
}

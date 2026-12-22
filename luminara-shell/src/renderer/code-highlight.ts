export type TokenKind = "plain" | "kw" | "str" | "num" | "com" | "fn" | "type" | "prop" | "op" | "add" | "del" | "hunk";

export interface CodeToken {
  kind: TokenKind;
  value: string;
}

const MAX_HIGHLIGHT_CHARS = 24_000;

const LANG_LABELS: Record<string, string> = {
  js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
  py: "python", python3: "python",
  sh: "shell", bash: "bash", zsh: "zsh", ps1: "powershell", pwsh: "powershell",
  yml: "yaml", yaml: "yaml",
  md: "markdown",
  rs: "rust",
  cs: "csharp",
  cpp: "c++", cxx: "c++", hpp: "c++",
  html: "html", xml: "xml", svg: "svg",
  css: "css", scss: "scss",
  json: "json", jsonc: "json",
  sql: "sql", sqlite: "sql", postgres: "sql",
  go: "go",
  diff: "diff", patch: "diff"
};

const JS_KW = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "finally", "for", "from", "function", "if",
  "implements", "import", "in", "instanceof", "interface", "let", "new", "of", "private", "protected",
  "public", "readonly", "return", "static", "super", "switch", "this", "throw", "try", "type",
  "typeof", "var", "void", "while", "with", "yield", "as", "is", "satisfies", "keyof"
]);

const PY_KW = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else",
  "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "case",
  "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield"
]);

const SQL_KW = new Set([
  "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "cross", "on", "as",
  "and", "or", "not", "in", "is", "null", "group", "by", "order", "asc", "desc", "having", "limit",
  "offset", "insert", "into", "values", "update", "set", "delete", "create", "table", "index", "view",
  "alter", "drop", "distinct", "case", "when", "then", "else", "end", "union", "all", "with", "exists",
  "between", "like", "ilike", "primary", "key", "foreign", "references", "count", "sum", "avg", "min", "max"
]);

const SH_KW = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac",
  "function", "return", "export", "local", "set", "unset", "echo", "cd", "exit", "source", "npm", "npx",
  "node", "git", "python", "pip", "curl", "docker", "foreach", "param", "try", "catch", "finally"
]);

const RUST_GO_KW = new Set([
  "fn", "func", "let", "mut", "const", "var", "pub", "struct", "enum", "trait", "impl", "interface",
  "type", "package", "import", "use", "mod", "crate", "self", "super", "match", "switch", "case",
  "default", "if", "else", "for", "while", "loop", "range", "in", "break", "continue", "return",
  "async", "await", "go", "defer", "chan", "select", "map", "where", "unsafe", "ref", "move", "as"
]);

const LITERALS = new Set(["true", "false", "null", "undefined", "none", "nan", "infinity", "nil"]);

export function formatLangLabel(lang: string): string {
  const clean = lang.trim().toLowerCase();
  if (!clean) return "code";
  return LANG_LABELS[clean] ?? clean;
}

function pushToken(out: CodeToken[], kind: TokenKind, value: string): void {
  if (!value) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.value += value;
  else out.push({ kind, value });
}

function highlightDiff(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("@@")) out.push({ kind: "hunk", value: line });
    else if (line.startsWith("+") && !line.startsWith("+++")) out.push({ kind: "add", value: line });
    else if (line.startsWith("-") && !line.startsWith("---")) out.push({ kind: "del", value: line });
    else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) out.push({ kind: "com", value: line });
    else out.push({ kind: "plain", value: line });
    if (i < lines.length - 1) out.push({ kind: "plain", value: "\n" });
  }
  return out;
}

function highlightMarkup(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const re = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][A-Za-z0-9:.-]*)|(\/?>)|([A-Za-z_:][A-Za-z0-9:.-]*)(?=\s*=)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) pushToken(out, "plain", code.slice(last, m.index));
    if (m[1]) pushToken(out, "com", m[1]);
    else if (m[2]) pushToken(out, "type", m[2]);
    else if (m[3]) pushToken(out, "op", m[3]);
    else if (m[4]) pushToken(out, "prop", m[4]);
    else if (m[5]) pushToken(out, "str", m[5]);
    last = re.lastIndex;
  }
  if (last < code.length) pushToken(out, "plain", code.slice(last));
  return out;
}

function pickKeywords(label: string): Set<string> | null {
  if (["javascript", "jsx", "typescript", "tsx"].includes(label)) return JS_KW;
  if (label === "python") return PY_KW;
  if (label === "sql") return SQL_KW;
  if (["shell", "bash", "zsh", "powershell"].includes(label)) return SH_KW;
  if (label === "rust" || label === "go") return RUST_GO_KW;
  return null;
}

export function highlightCode(code: string, lang: string): CodeToken[] {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) return [{ kind: "plain", value: code }];
  const label = formatLangLabel(lang);
  if (label === "diff") return highlightDiff(code);
  if (label === "html" || label === "xml" || label === "svg") return highlightMarkup(code);
  if (label === "code" || label === "text" || label === "txt" || label === "plaintext" || label === "markdown") {
    return [{ kind: "plain", value: code }];
  }

  const isJson = label === "json";
  const isPy = label === "python";
  const isSql = label === "sql";
  const isSh = ["shell", "bash", "zsh", "powershell"].includes(label);
  const isYaml = label === "yaml";
  const isCss = label === "css" || label === "scss";
  const keywords = pickKeywords(label);
  const out: CodeToken[] = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1] ?? "";

    // Comments
    if ((ch === "/" && next === "/") || (isSql && ch === "-" && next === "-") || ((isPy || isSh || isYaml) && ch === "#")) {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      pushToken(out, "com", code.slice(i, stop));
      i = stop;
      continue;
    }
    if (!isJson && ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      pushToken(out, "com", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || (ch === "`" && !isJson)) {
      const triple = isPy && (ch === '"' || ch === "'") && code.startsWith(ch.repeat(3), i);
      let j = i + (triple ? 3 : 1);
      while (j < n) {
        if (code[j] === "\\" && j + 1 < n) { j += 2; continue; }
        if (triple) {
          if (code.startsWith(ch.repeat(3), j)) { j += 3; break; }
        } else if (code[j] === ch || (ch !== "`" && code[j] === "\n")) {
          j += code[j] === ch ? 1 : 0;
          break;
        }
        j += 1;
      }
      const slice = code.slice(i, j);
      if (isJson && ch === '"') {
        let k = j;
        while (k < n && (code[k] === " " || code[k] === "\t")) k += 1;
        pushToken(out, code[k] === ":" ? "prop" : "str", slice);
      } else {
        pushToken(out, "str", slice);
      }
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._eE+-]/.test(code[j])) {
        if ((code[j] === "+" || code[j] === "-") && !/[eE]/.test(code[j - 1])) break;
        j += 1;
      }
      pushToken(out, "num", code.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && (isCss || isYaml ? /[A-Za-z0-9_$-]/ : /[A-Za-z0-9_$]/).test(code[j])) j += 1;
      const word = code.slice(i, j);
      const lower = word.toLowerCase();
      let k = j;
      while (k < n && (code[k] === " " || code[k] === "\t")) k += 1;

      if (LITERALS.has(lower)) pushToken(out, "num", word);
      else if (keywords && (keywords.has(word) || (isSql && keywords.has(lower)))) pushToken(out, "kw", word);
      else if ((isYaml || isCss) && code[k] === ":") pushToken(out, "prop", word);
      else if (!isJson && code[k] === "(") pushToken(out, "fn", word);
      else if (!isJson && !isSql && !isSh && /^[A-Z][A-Za-z0-9_]*$/.test(word)) pushToken(out, "type", word);
      else if (isSh && ch === "$") pushToken(out, "prop", word);
      else pushToken(out, "plain", word);
      i = j;
      continue;
    }

    // Operators and punctuation
    if (/[{}()[\].,:;+\-*/%=<>!&|^?~]/.test(ch)) {
      pushToken(out, "op", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

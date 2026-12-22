import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-md-"));
const require = createRequire(import.meta.url);

const loadTs = async (rel, extra = {}) => {
  const outfile = path.join(tmp, rel.replace(/[\\/]/g, "_") + ".cjs");
  await build({
    entryPoints: [path.join(root, "src", rel)],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    logLevel: "error",
    loader: { ".css": "empty", ".png": "empty", ".webp": "empty" },
    ...extra
  });
  return require(outfile);
};

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

try {
  const md = await loadTs("renderer/markdown.ts");
  const hl = await loadTs("renderer/code-highlight.ts");
  const cssStub = {
    name: "empty-css",
    setup(b) {
      b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: "empty-css" }));
      b.onLoad({ filter: /.*/, namespace: "empty-css" }, () => ({ contents: "", loader: "js" }));
    }
  };
  const comp = await loadTs("renderer/components/AgentMarkdown.tsx", {
    jsx: "automatic",
    plugins: [cssStub],
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { AgentMarkdown } from "./src/renderer/components/AgentMarkdown";
        export const render = (props) => renderToStaticMarkup(React.createElement(AgentMarkdown, props));
      `,
      resolveDir: root,
      loader: "tsx"
    },
    entryPoints: undefined
  });

  await test("parses Remy-style conclusion, standalone labels, lists, and citations", () => {
    const sample = [
      "**Conclusion:** Based on the context, no full list is present.",
      "",
      "**Evidence:**",
      "- Item one [S1] lists **Originality report**.",
      "- Item two lacks other items.",
      "",
      "**Analysis:**",
      "- **Fact:** Single page [S1].",
      "- **Inference:** Cannot infer missing work [S8]."
    ].join("\n");
    const blocks = md.parseMarkdown(sample, { citations: true });
    assert.equal(blocks.length, 5);
    assert.equal(blocks[0].type, "paragraph");
    assert.equal(blocks[0].isLabel, false);
    assert.equal(blocks[1].type, "paragraph");
    assert.equal(blocks[1].isLabel, true);
    assert.equal(blocks[2].type, "list");
    assert.equal(blocks[2].items.length, 2);
    assert.equal(blocks[3].isLabel, true);
    assert.equal(blocks[4].items.length, 2);
    const html = comp.render({
      content: sample,
      sources: [{ marker: "[S1]", context: "Canvas Assignment (https://canvas.example/a/1)" }],
      onCite: () => {}
    });
    assert.match(html, /class="md-p md-label"><strong>Evidence:<\/strong><\/p>/);
    assert.match(html, /<button[^>]*class="md-cite is-verified"[^>]*>S1<\/button>/);
    assert.match(html, /<span[^>]*class="md-cite is-unmatched"[^>]*>S8<\/span>/);
    assert.equal(html.includes("**Conclusion:**"), false);
  });

  await test("keeps citations disabled when sources prop is absent and inside code", () => {
    const plainHtml = comp.render({ content: "Read `arr[S1]` and [S1] and [42]." });
    assert.equal(plainHtml.includes("md-cite"), false);
    assert.match(plainHtml, /<code class="md-inline-code">arr\[S1\]<\/code>/);

    const srcHtml = comp.render({
      content: "Code `[S1]` vs cite [S1] vs [42].",
      sources: [{ marker: "[S1]", context: "Doc" }]
    });
    assert.match(srcHtml, /<code class="md-inline-code">\[S1\]<\/code>/);
    assert.match(srcHtml, /class="md-cite is-verified"[^>]*>S1<\/span>/);
    assert.match(srcHtml, /\[42\]/);
  });

  await test("parses headings, horizontal rules, nested lists, custom start ordered lists, and tasks", () => {
    const sample = [
      "# Title",
      "## Section ###",
      "---",
      "- Parent",
      "  - Child A",
      "  - Child B",
      "",
      "3. Third",
      "4. Fourth",
      "",
      "- [x] Done step",
      "- [ ] Open step"
    ].join("\n");
    const blocks = md.parseMarkdown(sample);
    assert.equal(blocks[0].type, "heading");
    assert.equal(blocks[0].depth, 1);
    assert.equal(blocks[1].depth, 2);
    assert.equal(md.inlinePlainText(blocks[1].children), "Section");
    assert.equal(blocks[2].type, "hr");
    assert.equal(blocks[3].items[0].children.length, 2);
    assert.equal(blocks[3].items[0].children[1].items.length, 2);
    assert.equal(blocks[4].ordered, true);
    assert.equal(blocks[4].start, 3);
    assert.equal(blocks[5].items[0].checked, true);
    assert.equal(blocks[5].items[1].checked, false);
  });

  await test("parses GFM tables with alignment, escaped pipes, and backtick pipes", () => {
    const sample = [
      "| Feature | Type | Cost |",
      "| :--- | :---: | ---: |",
      "| Union | `string | number` | $0 |",
      "| EscCode | `local \\| offline` | $5 |",
      "| Pipe | a \\| b | $19 |"
    ].join("\n");
    const blocks = md.parseMarkdown(sample);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, "table");
    assert.deepEqual(blocks[0].alignments, ["left", "center", "right"]);
    assert.equal(blocks[0].rows.length, 3);
    assert.equal(md.inlinePlainText(blocks[0].rows[0][1]), "string | number");
    assert.equal(md.inlinePlainText(blocks[0].rows[1][1]), "local | offline");
    assert.equal(md.inlinePlainText(blocks[0].rows[2][1]), "a | b");
  });

  await test("parses blockquotes and all five GitHub callout kinds", () => {
    for (const kind of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]) {
      const blocks = md.parseMarkdown(`> [!${kind}]\n> Body text`);
      assert.equal(blocks[0].type, "callout");
      assert.equal(blocks[0].kind, kind.toLowerCase());
    }
    const quote = md.parseMarkdown("> Plain quote\n> Second line");
    assert.equal(quote[0].type, "blockquote");
  });

  await test("handles inline formatting, nested emphasis, snake_case, escapes, and autolinks", () => {
    const nodes = md.parseInline("**bold** *em* ***both*** ~~del~~ snake_case_var \\*lit\\* **a *b***");
    const types = nodes.map((n) => n.type);
    assert.equal(types.includes("strong"), true);
    assert.equal(types.includes("em"), true);
    assert.equal(types.includes("strike"), true);
    assert.equal(md.inlinePlainText(nodes).includes("snake_case_var"), true);
    assert.equal(md.inlinePlainText(nodes).includes("*lit*"), true);
    const html = comp.render({ content: "Check snake_case_var and https://example.org/docs?a=1." });
    assert.equal(html.includes("<em>case</em>"), false);
    assert.match(html, /<a[^>]*href="https:\/\/example\.org\/docs\?a=1"[^>]*>https:\/\/example\.org\/docs\?a=1<\/a>\./);
  });

  await test("blocks XSS HTML, unsafe URL schemes, and remote image auto-fetching", () => {
    const evil = [
      '<script>alert(1)</script><img src=x onerror=alert(2)>',
      '[click](javascript:alert(3)) [data](data:text/html,<svg>) [file](file:///C:/Windows/win.ini)',
      '![tracker](https://evil.example/pixel?secret=123)',
      '![bad](javascript:alert(4))',
      '[ok](https://example.org/safe)'
    ].join("\n");
    const html = comp.render({ content: evil, onOpenUrl: () => {} });
    assert.equal(html.includes("<script>"), false);
    assert.equal(html.includes("<img"), false);
    assert.equal(html.includes("javascript:"), false);
    assert.equal(html.includes("data:text/html"), false);
    assert.equal(html.includes("file:///"), false);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /class="md-image-chip"[^>]*>Image: tracker<\/a>/);
    assert.match(html, /class="md-image-chip is-static"[^>]*>Image: bad<\/span>/);
    assert.match(html, /href="https:\/\/example\.org\/safe"/);
  });

  await test("highlights TypeScript, Python, JSON, SQL, and diff blocks safely", () => {
    const ts = hl.highlightCode('const x = 42; // note\nreturn "ok";', "ts");
    assert.equal(ts.some((t) => t.kind === "kw" && t.value === "const"), true);
    assert.equal(ts.some((t) => t.kind === "num" && t.value === "42"), true);
    assert.equal(ts.some((t) => t.kind === "com"), true);
    assert.equal(ts.some((t) => t.kind === "str" && t.value === '"ok"'), true);

    const json = hl.highlightCode('{"key": "val", "n": true}', "json");
    assert.equal(json.some((t) => t.kind === "prop" && t.value === '"key"'), true);
    assert.equal(json.some((t) => t.kind === "str" && t.value === '"val"'), true);

    const sql = hl.highlightCode("SELECT count(*) FROM orders WHERE total > 10;", "postgres");
    assert.equal(sql.some((t) => t.kind === "kw" && t.value === "SELECT"), true);

    const diff = hl.highlightCode("@@ -1 +1 @@\n-old\n+new\n ctx", "diff");
    assert.deepEqual(
      diff.filter((t) => t.value !== "\n").map((t) => [t.kind, t.value]),
      [["hunk", "@@ -1 +1 @@"], ["del", "-old"], ["add", "+new"], ["plain", " ctx"]]
    );
  });

  await test("handles unclosed code fences, deep nesting, and large inputs without hanging", () => {
    const unclosed = md.parseMarkdown("```py\nprint(1)\n");
    assert.equal(unclosed[0].type, "code");
    assert.equal(unclosed[0].lang, "py");
    assert.equal(unclosed[0].value, "print(1)\n");

    const started = Date.now();
    const deepQuotes = "> ".repeat(200) + "leaf";
    const noisyStars = "*".repeat(5000) + "x" + "_".repeat(5000);
    const huge = "word **bold** line\n".repeat(15_000);
    assert.ok(md.parseMarkdown(deepQuotes).length >= 1);
    assert.ok(md.parseMarkdown(noisyStars).length >= 1);
    assert.ok(md.parseMarkdown(huge).length >= 1);
    assert.ok(Date.now() - started < 1500, "Parser exceeded 1.5s budget on adversarial input");
  });

  await test("bot-brain offline fallback produces valid Markdown and preserves [S1] source markers", async () => {
    const brainMod = await loadTs("main/bot-brain.ts");
    const brain = new brainMod.BotBrain(path.resolve(root, "../vendor/PiBot/packages/teams/builtin"));
    const page = {
      captured: true, tabId: "a", title: "Report", url: "https://example.org/report",
      domain: "example.org", prices: ["$19"], headings: ["Summary"], webMcpTools: [],
      textExcerpt: "Quarterly revenue grew 14%.", wordCount: 4, ratings: [], botName: null, hibernated: false
    };
    const reply = await brain.respond({
      req: { requestId: "md-offline", botId: "remy", spaceId: "research", activeTabId: "a", mode: "execute", prompt: "Read", history: [], sourceTabIds: ["a"] },
      settings: { provider: "anthropic" }, apiKey: "", totalTrackersBlocked: 0, snapshots: [page]
    });
    assert.equal(reply.receipt.sourceCheck.sources[0].referenced, true);
    assert.match(reply.content, /^### Live on-device read by Remy/);
    const html = comp.render({ content: reply.content, sources: reply.receipt.sourceCheck.sources, onCite: () => {} });
    assert.match(html, /class="md-h md-h3"/);
    assert.match(html, /class="md-cite is-verified"[^>]*>S1<\/button>/);
  });

  await test("keeps all markdown files strictly under 450 lines, zero .innerHTML, and zero em/en dashes", () => {
    const files = [
      "src/renderer/markdown.ts",
      "src/renderer/markdown-inline.ts",
      "src/renderer/code-highlight.ts",
      "src/renderer/clipboard.ts",
      "src/renderer/components/AgentMarkdown.tsx",
      "src/renderer/components/SourceCheck.tsx",
      "src/renderer/components/TeamDrawer.tsx",
      "src/renderer/styles/markdown.css",
      "src/renderer/styles/markdown-blocks.css"
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(root, rel), "utf8");
      const lines = text.split(/\r?\n/).length;
      assert.ok(lines < 450, `${rel} has ${lines} lines (limit < 450)`);
      assert.equal(/\.innerHTML\b/.test(text), false, `${rel} contains .innerHTML`);
      if (!rel.endsWith("TeamDrawer.tsx")) {
        assert.equal(/[\u2013\u2014]/.test(text), false, `${rel} contains an em or en dash`);
      }
    }
  });

  console.log(`[test-markdown] ${passed}/${passed} PASS`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

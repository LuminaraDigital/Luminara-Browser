import React, { useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { formatLangLabel, highlightCode } from "../code-highlight";
import { parseMarkdown, type CalloutKind, type MdBlock, type MdInline } from "../markdown";
import { CheckIcon, CopyIcon } from "./Icons";
import "../styles/markdown.css";
import "../styles/markdown-blocks.css";

export interface CitationSource {
  marker: string;
  context: string;
  referenced?: boolean;
}

export interface AgentMarkdownProps {
  content: string;
  accent?: string;
  sources?: CitationSource[];
  onCite?: (marker: string) => void;
  onOpenUrl?: (url: string) => void;
  compact?: boolean;
  className?: string;
}

interface RenderCtx {
  sourceMap: Map<string, CitationSource>;
  onCite?: (marker: string) => void;
  onOpenUrl?: (url: string) => void;
}

const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution"
};

function sourceSummary(source: CitationSource): string {
  const first = source.context.split("\n")[0]?.trim() ?? source.marker;
  return first.length > 96 ? `${first.slice(0, 93)}...` : first;
}

function CalloutGlyph({ kind }: { kind: CalloutKind }): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "tip" ? (
        <path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.3h6c0-1 .4-1.8 1-2.3A7 7 0 0 0 12 2Z" />
      ) : kind === "warning" || kind === "caution" ? (
        <>
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
          <path d="M12 9v4M12 17h.01" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 16v-4M12 8h.01" />
        </>
      )}
    </svg>
  );
}

export function CopyButton({
  text,
  label = "Copy",
  ariaLabel = "Copy to clipboard",
  className = ""
}: {
  text: string;
  label?: string;
  ariaLabel?: string;
  className?: string;
}): React.JSX.Element {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyText(text);
    setStatus(ok ? "copied" : "error");
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setStatus("idle"), 1600);
  };

  return (
    <button
      type="button"
      className={`md-copy-btn ${status !== "idle" ? `is-${status}` : ""} ${className}`.trim()}
      aria-label={status === "copied" ? "Copied" : ariaLabel}
      onClick={() => void handleCopy()}
    >
      {status === "copied" ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      <span>{status === "copied" ? "Copied" : status === "error" ? "Failed" : label}</span>
    </button>
  );
}

const CodeBlock = React.memo(function CodeBlock({ lang, value }: { lang: string; value: string }) {
  const label = formatLangLabel(lang);
  const tokens = useMemo(() => highlightCode(value, lang), [value, lang]);
  const isDiff = label === "diff";

  return (
    <div className="md-code-wrap">
      <div className="md-code-head">
        <span className="md-code-lang">{label}</span>
        <CopyButton text={value} ariaLabel={`Copy ${label} code`} />
      </div>
      <pre className={`md-code ${isDiff ? "is-diff" : ""}`}>
        <code>
          {tokens.map((tok, idx) => {
            if (isDiff) {
              if (tok.value === "\n") return "\n";
              const cls = tok.kind === "plain" ? "md-diff-line" : `tok-${tok.kind} md-diff-line`;
              return <span key={idx} className={cls}>{tok.value}</span>;
            }
            return tok.kind === "plain" ? (
              <React.Fragment key={idx}>{tok.value}</React.Fragment>
            ) : (
              <span key={idx} className={`tok-${tok.kind}`}>{tok.value}</span>
            );
          })}
        </code>
      </pre>
    </div>
  );
});

function renderInlines(nodes: MdInline[], ctx: RenderCtx, keyPrefix: string): React.ReactNode[] {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (node.type) {
      case "text":
        return <React.Fragment key={key}>{node.value}</React.Fragment>;
      case "break":
        return <br key={key} />;
      case "code":
        return <code key={key} className="md-inline-code">{node.value}</code>;
      case "strong":
        return <strong key={key}>{renderInlines(node.children, ctx, key)}</strong>;
      case "em":
        return <em key={key}>{renderInlines(node.children, ctx, key)}</em>;
      case "strike":
        return <del key={key}>{renderInlines(node.children, ctx, key)}</del>;
      case "link":
        return (
          <a
            key={key}
            className="md-link"
            href={node.href}
            title={node.href}
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenUrl?.(node.href);
            }}
          >
            {renderInlines(node.children, ctx, key)}
          </a>
        );
      case "image": {
        const text = node.alt ? `Image: ${node.alt}` : "Image link";
        if (node.href && ctx.onOpenUrl) {
          return (
            <a
              key={key}
              className="md-image-chip"
              href={node.href}
              title={`Open image in tab: ${node.href}`}
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                ctx.onOpenUrl?.(node.href as string);
              }}
            >
              {text}
            </a>
          );
        }
        return <span key={key} className="md-image-chip is-static">{text}</span>;
      }
      case "cite": {
        const src = ctx.sourceMap.get(node.marker);
        if (src) {
          const summary = sourceSummary(src);
          return ctx.onCite ? (
            <button
              key={key}
              type="button"
              className="md-cite is-verified"
              title={summary}
              aria-label={`Inspect source S${node.index}: ${summary}`}
              onClick={() => ctx.onCite?.(node.marker)}
            >
              S{node.index}
            </button>
          ) : (
            <span key={key} className="md-cite is-verified" title={summary}>
              S{node.index}
            </span>
          );
        }
        return (
          <span key={key} className="md-cite is-unmatched" title={`Unmatched source reference ${node.marker}`}>
            S{node.index}
          </span>
        );
      }
    }
  });
}

function renderBlocks(blocks: MdBlock[], ctx: RenderCtx, keyPrefix: string): React.ReactNode[] {
  return blocks.map((block, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (block.type) {
      case "heading": {
        const Tag = `h${block.depth}` as const;
        return <Tag key={key} className={`md-h md-h${block.depth}`}>{renderInlines(block.children, ctx, key)}</Tag>;
      }
      case "paragraph":
        return (
          <p key={key} className={block.isLabel ? "md-p md-label" : "md-p"}>
            {renderInlines(block.children, ctx, key)}
          </p>
        );
      case "hr":
        return <hr key={key} className="md-hr" />;
      case "code":
        return <CodeBlock key={key} lang={block.lang} value={block.value} />;
      case "blockquote":
        return <blockquote key={key} className="md-quote">{renderBlocks(block.children, ctx, key)}</blockquote>;
      case "callout":
        return (
          <div key={key} className={`md-callout is-${block.kind}`} role="note">
            <div className="md-callout-head">
              <CalloutGlyph kind={block.kind} />
              <span>{CALLOUT_LABELS[block.kind]}</span>
            </div>
            <div className="md-callout-body">{renderBlocks(block.children, ctx, key)}</div>
          </div>
        );
      case "list": {
        const hasTasks = !block.ordered && block.items.some((item) => item.checked !== undefined);
        const listBody = block.items.map((item, j) => {
          const itemKey = `${key}-i${j}`;
          const singlePara = item.children.length === 1 && item.children[0].type === "paragraph" ? item.children[0] : null;
          const content = singlePara
            ? renderInlines(singlePara.children, ctx, itemKey)
            : renderBlocks(item.children, ctx, itemKey);

          if (item.checked !== undefined) {
            return (
              <li key={itemKey} className={`md-task-item ${item.checked ? "is-checked" : ""}`}>
                <span className="md-task-box" aria-label={item.checked ? "Completed" : "Incomplete"}>
                  {item.checked && <CheckIcon size={10} />}
                </span>
                <span className="md-task-text">{content}</span>
              </li>
            );
          }
          return <li key={itemKey}>{content}</li>;
        });

        if (block.ordered) {
          const olStyle = block.start !== 1 ? ({ counterReset: `md-ol ${block.start - 1}` } as React.CSSProperties) : undefined;
          return <ol key={key} className="md-ol" start={block.start !== 1 ? block.start : undefined} style={olStyle}>{listBody}</ol>;
        }
        return <ul key={key} className={`md-ul ${hasTasks ? "is-task" : ""}`}>{listBody}</ul>;
      }
      case "table":
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {block.headers.map((cell, c) => (
                    <th key={`${key}-h${c}`} style={block.alignments[c] ? { textAlign: block.alignments[c] ?? undefined } : undefined}>
                      {renderInlines(cell, ctx, `${key}-h${c}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={`${key}-r${r}`}>
                    {row.map((cell, c) => (
                      <td key={`${key}-r${r}-c${c}`} style={block.alignments[c] ? { textAlign: block.alignments[c] ?? undefined } : undefined}>
                        {renderInlines(cell, ctx, `${key}-r${r}-c${c}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

export const AgentMarkdown = React.memo(function AgentMarkdown({
  content,
  accent,
  sources,
  onCite,
  onOpenUrl,
  compact = false,
  className = ""
}: AgentMarkdownProps): React.JSX.Element {
  const enableCitations = sources !== undefined;
  const blocks = useMemo(() => parseMarkdown(content, { citations: enableCitations }), [content, enableCitations]);
  const ctx = useMemo<RenderCtx>(() => {
    const sourceMap = new Map<string, CitationSource>();
    for (const s of sources ?? []) sourceMap.set(s.marker, s);
    return { sourceMap, onCite, onOpenUrl };
  }, [sources, onCite, onOpenUrl]);

  const style = accent ? ({ "--msg-accent": accent } as React.CSSProperties) : undefined;

  return (
    <div className={`md ${compact ? "is-compact" : ""} ${className}`.trim()} style={style}>
      {renderBlocks(blocks, ctx, "b")}
    </div>
  );
});

import React, { useRef } from "react";
import { REA_CATEGORIES, type ReaCategory, type ReaToolAvailability, type ReaToolDef } from "../../shared/rea";
import { SearchIcon } from "./Icons";

export type ReaAvailFilter = "all" | "ready" | "target" | "unavailable";

interface ReaToolCatalogProps {
  docked?: boolean;
  totalCount: number;
  connected: boolean;
  hasAnyTools: boolean;
  tools: ReaToolDef[];
  availability: Record<string, ReaToolAvailability>;
  selectedToolName?: string;
  query: string;
  category: ReaCategory;
  availFilter: ReaAvailFilter;
  onQueryChange: (q: string) => void;
  onCategoryChange: (c: ReaCategory) => void;
  onAvailFilterChange: (f: ReaAvailFilter) => void;
  onSelectTool: (name: string) => void;
  hasDiscoverTools?: boolean;
  onDiscoverTools?: (query: string) => void;
}

export function ReaToolCatalog(props: ReaToolCatalogProps): React.JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null);
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (props.tools.length === 0 || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    const idx = props.tools.findIndex((t) => t.name === props.selectedToolName);
    const nextIdx = e.key === "ArrowDown"
      ? (idx + 1) % props.tools.length
      : (idx - 1 + props.tools.length) % props.tools.length;
    const nextName = props.tools[nextIdx].name;
    props.onSelectTool(nextName);
    const el = listRef.current?.querySelectorAll<HTMLElement>("[role='option']")[nextIdx];
    el?.scrollIntoView({ block: "nearest" });
  };

  return (
    <aside className="studio-card rea-catalog" aria-label="REA tool catalog">
      <div className="rea-search-wrap">
        <SearchIcon size={14} color="var(--ink-muted)" />
        <input
          className="field-input rea-search-input"
          aria-label="Search REA tools"
          placeholder={`Search ${props.totalCount} tools...`}
          value={props.query}
          onChange={(e) => props.onQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
      {props.docked ? (
        <div className="rea-input-row">
          <select aria-label="Filter tool category" className="field-input" value={props.category} onChange={(e) => props.onCategoryChange(e.target.value as ReaCategory)}>
            {REA_CATEGORIES.map((cat) => <option key={cat} value={cat}>{cat}</option>)}
          </select>
          {props.connected && Object.keys(props.availability).length > 0 && (
            <select aria-label="Filter tool status" className="field-input" value={props.availFilter} onChange={(e) => props.onAvailFilterChange(e.target.value as ReaAvailFilter)}>
              <option value="all">All status</option>
              <option value="ready">Ready</option>
              <option value="target">Needs binary</option>
              <option value="unavailable">Missing provider</option>
            </select>
          )}
        </div>
      ) : (
        <>
          <div className="rea-cats">
            {REA_CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`rea-cat-pill ${props.category === cat ? "active" : ""}`}
                onClick={() => props.onCategoryChange(cat)}
              >
                {cat}
              </button>
            ))}
          </div>
          {props.connected && Object.keys(props.availability).length > 0 && (
            <div className="rea-cats">
              {(["all", "ready", "target", "unavailable"] as ReaAvailFilter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`rea-cat-pill ${props.availFilter === f ? "active" : ""}`}
                  onClick={() => props.onAvailFilterChange(f)}
                >
                  {f === "all" ? "All status" : f === "ready" ? "Ready" : f === "target" ? "Needs binary" : "Missing provider"}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <div ref={listRef} className="rea-tool-list" role="listbox" aria-label="Available tools" tabIndex={0} onKeyDown={handleKeyDown}>
        {!props.hasAnyTools ? (
          <p className="rea-muted-note">Connect REA to browse schema-driven reverse-engineering tools.</p>
        ) : props.tools.length === 0 ? (
          <div className="rea-field">
            <p className="rea-muted-note">No tools match this filter.</p>
            {props.hasDiscoverTools && props.onDiscoverTools && props.query.trim() && (
              <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onDiscoverTools!(props.query.trim())}>
                Discover cold tools for &ldquo;{props.query.trim()}&rdquo;
              </button>
            )}
          </div>
        ) : (
          props.tools.map((tool) => {
            const av = props.availability[tool.name];
            const isUnavail = Boolean(av && !av.available);
            return (
              <button
                key={tool.name}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={props.selectedToolName === tool.name}
                className={`rea-tool-item ${props.selectedToolName === tool.name ? "active" : ""} ${isUnavail ? "rea-tool-dim" : ""}`}
                onClick={() => props.onSelectTool(tool.name)}
              >
                <span className="rea-tool-item-head">
                  <span className="mono rea-tool-item-name">{tool.name}</span>
                  <span className="rea-tool-item-tags">
                    {tool.family && <span className="rea-type-tag">{tool.family}</span>}
                    {isUnavail && <span className="rea-type-tag">{av.reason === "target_required" ? "target" : "off"}</span>}
                  </span>
                </span>
                {tool.description && <span className="rea-tool-item-desc">{tool.description}</span>}
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}

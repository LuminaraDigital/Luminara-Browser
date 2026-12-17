import React from "react";
import { REA_PRESET_CONTRACTS, type ReaTabGrant } from "../../shared/rea";
import type { Space, TabRecord } from "../../shared/types";

export interface TabPreset {
  id: string;
  label: string;
  tool: string;
  args: Record<string, unknown>;
  hint?: string;
  formOnly?: boolean;
}

const byId = (id: string) => REA_PRESET_CONTRACTS.find((p) => p.id === id)!;

export const TAB_PRESETS: TabPreset[] = [
  { id: "inspect", label: "Inspect page", tool: byId("inspect").tool, args: byId("inspect").sampleArgs },
  {
    id: "observe", label: "Observe 8s", tool: byId("observe").tool, args: byId("observe").sampleArgs,
    hint: "Interact with the attached tab for 8 seconds while REA captures."
  },
  { id: "shot", label: "Screenshot", tool: byId("shot").tool, args: byId("shot").sampleArgs },
  { id: "webmcp", label: "WebMCP tools", tool: byId("webmcp").tool, args: byId("webmcp").sampleArgs },
  {
    id: "cov", label: "Coverage 5s", tool: byId("cov").tool, args: byId("cov").sampleArgs,
    hint: "Interact with the tab for 5 seconds to measure executed scripts."
  },
  { id: "listeners", label: "Event listeners", tool: byId("listeners").tool, args: byId("listeners").sampleArgs, formOnly: true }
];

function formatRemaining(expiresAt: number, now: number): string {
  const secs = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

interface ReaTabScopeBarProps {
  space: Space;
  tabs: TabRecord[];
  docked: boolean;
  selectedTabId: string;
  onSelectTab: (id: string) => void;
  grant: ReaTabGrant | null;
  now: number;
  allowProbes: boolean;
  onToggleProbes: (next: boolean) => void;
  busyAttach: boolean;
  onAttach: () => void;
  onDetach: () => void;
  onActivateTab: (tabId: string) => void;
  onTabPreset: (preset: TabPreset) => void;
  onArtifactPreset: (kind: "js" | "binary" | "capture" | "apk") => void;
}

export function ReaTabScopeBar(props: ReaTabScopeBarProps): React.JSX.Element {
  const { grant } = props;
  return (
    <section className="studio-card rea-tab-bar" aria-label="Logged-in tab scope">
      <div className="rea-tab-controls">
        <label className="rea-tab-select-wrap">
          <span className="rea-field-label">Tab in {props.space.name}</span>
          <select
            className="field-input"
            value={props.selectedTabId}
            disabled={Boolean(grant) || props.tabs.length === 0}
            onChange={(e) => props.onSelectTab(e.target.value)}
          >
            {props.tabs.length === 0 ? (
              <option value="">Open and sign into a web tab first</option>
            ) : (
              props.tabs.map((t) => (
                <option key={t.id} value={t.id}>{t.title || t.url}</option>
              ))
            )}
          </select>
        </label>
        {grant ? (
          <>
            <span className="pill rea-pill-ok mono" title="Remaining tab inspection grant">
              Attached · {formatRemaining(grant.expiresAt, props.now)}
            </span>
            {!props.docked && (
              <button type="button" className="btn-ghost" onClick={() => props.onActivateTab(grant.tabId)}>
                Open tab
              </button>
            )}
            <button type="button" className="btn-danger" disabled={props.busyAttach} onClick={props.onDetach}>
              Detach
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn-primary"
            disabled={!props.selectedTabId || props.busyAttach}
            onClick={props.onAttach}
          >
            {props.busyAttach ? "Attaching..." : "Attach tab"}
          </button>
        )}
      </div>
      <div className="rea-tab-policy">
        <label className="rea-inline-check">
          <input
            type="checkbox"
            checked={grant ? grant.allowProbes : props.allowProbes}
            disabled={Boolean(grant)}
            onChange={(e) => props.onToggleProbes(e.target.checked)}
          />
          <span>Allow storage, same-origin cookie, and breakpoint probes (no JS evaluation)</span>
        </label>
        <span className="rea-muted-note">
          Default is passive (strips auth headers, cookies, POST bodies, and query tokens; blocks cross-origin bodies and mutations). Single-origin body lock remains enforced with probes on. Detaches on cross-origin nav or redirect, Space switch, DevTools, or Take wheel.
        </span>
      </div>
      <div className="rea-presets">
        {TAB_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className="btn-ghost rea-preset-btn"
            disabled={!grant}
            title={grant ? `Run ${p.tool} on attached tab` : "Attach a tab above first"}
            onClick={() => props.onTabPreset(p)}
          >
            {p.label}
          </button>
        ))}
        <span className="rea-preset-sep" aria-hidden="true" />
        <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onArtifactPreset("js")}>
          Analyze JS folder
        </button>
        <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onArtifactPreset("capture")}>
          Network capture
        </button>
        <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onArtifactPreset("binary")}>
          Open binary
        </button>
        <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onArtifactPreset("apk")}>
          Inspect APK
        </button>
      </div>
    </section>
  );
}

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
  { id: "bundle", label: "Analyze bundle", tool: byId("bundle").tool, args: byId("bundle").sampleArgs },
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

export type ArtifactPresetKind = "js" | "desktop" | "exposure" | "artifact" | "capture" | "binary" | "apk";

export const ARTIFACT_PRESET_SPECS: Record<ArtifactPresetKind, { mode: "file" | "directory"; title: string; tool: string; pathKey: string; extra?: Record<string, unknown>; formOnly?: boolean }> = {
  js: { mode: "directory", title: "Select JS or Electron app folder", tool: "analyze_javascript_application", pathKey: "input_path", extra: { detail: "summary" } },
  desktop: { mode: "directory", title: "Select desktop application folder", tool: "inspect_desktop_application", pathKey: "path", extra: { detail: "summary" } },
  exposure: { mode: "file", title: "Select executable, ASAR, or bundle to audit", tool: "audit_release_exposure", pathKey: "path" },
  artifact: { mode: "file", title: "Select archive, package, ROM, or model file", tool: "inspect_artifact", pathKey: "path", extra: { detail: "summary" } },
  binary: { mode: "file", title: "Select binary, archive, or ASAR", tool: "open_binary", pathKey: "path" },
  apk: { mode: "file", title: "Select Android APK package", tool: "inspect_android_package", pathKey: "path", extra: { detail: "summary" } },
  capture: { mode: "file", title: "Select HAR, SAZ, mitmproxy, or qlog capture", tool: "inspect_web_network_capture", pathKey: "capture_path", extra: { detail: "summary" }, formOnly: true }
};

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
  onArtifactPreset: (kind: ArtifactPresetKind) => void;
  advertisedTools?: ReadonlySet<string>;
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
        {(
          [
            { kind: "js", label: "Analyze JS folder", tool: "analyze_javascript_application" },
            { kind: "desktop", label: "Desktop app", tool: "inspect_desktop_application" },
            { kind: "exposure", label: "Audit exposure", tool: "audit_release_exposure" },
            { kind: "artifact", label: "Inspect file/dir", tool: "inspect_artifact" },
            { kind: "capture", label: "Network capture", tool: "inspect_web_network_capture" },
            { kind: "binary", label: "Open binary", tool: "open_binary" },
            { kind: "apk", label: "Inspect APK", tool: "inspect_android_package" }
          ] as const
        )
          .filter((item) => !props.advertisedTools || props.advertisedTools.size === 0 || props.advertisedTools.has(item.tool))
          .map((item) => (
            <button key={item.kind} type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onArtifactPreset(item.kind)}>
              {item.label}
            </button>
          ))}
      </div>
    </section>
  );
}

import { MachineView } from "./MachineView";
import { triggerDownload } from "../download";
import React, { useMemo, useState } from "react";
import type {
  ApprovalCard,
  ApprovalDecision,
  LiveLensTable,
  MemoryEntry,
  RoutineItem,
  SettingsPublic,
  Space,
  StageMode,
  TabRecord,
  WebSkill
} from "../../shared/types";
import { DownloadIcon, ReloadIcon } from "./Icons";
import { HomeSearch } from "./HomeSearch";
import { LensHistoryPanel } from "./LensHistoryPanel";
import { lensReport } from "../lens-report";
import { InboxView, RoutinesView } from "./InboxRoutinesViews";
import { ReaView } from "./ReaView";

export interface StageViewsProps {
  reaTabId?: string | null;
  onToggleReaDock?: () => void;
  onToast?: (msg: string) => void;
  mode: Exclude<StageMode, "web">;
  activeSpace: Space;
  tabs: TabRecord[];
  memories: MemoryEntry[];
  pendingApprovals: ApprovalCard[];
  allowlistedOrigins: string[];
  firewallAlwaysOn: boolean;
  lensTable: LiveLensTable | null;
  baseline: LiveLensTable | null;
  onBaseline: (table: LiveLensTable | null) => void;
  lensLoading: boolean;
  lensError: string;
  routines: RoutineItem[];
  skills: WebSkill[];
  coPresenceActive?: boolean;
  onReplaySplash?: () => void;
  agent: { name: string; busy: boolean; mode: "plan" | "execute" };
  onAgentMode: (mode: "plan" | "execute") => void;
  onAsk: (input: string, sources: string[], modeOverride?: "plan" | "execute") => void;
  homeSettings: Pick<SettingsPublic, "homeScene" | "rememberPages" | "memoriesLocked" | "encryptionAvailable">;
  onSettings: () => void;
  onOpenUrl: (url: string) => void;
  onActivateTab: (tabId: string) => void;
  onOpenStage: (mode: StageMode) => void;
  onRefreshLens: () => void;
  onResolveApproval: (id: string, decision: ApprovalDecision) => void;
  onRevokeOrigin: (origin: string) => void;
  onToggleFirewallAlways: (enabled: boolean) => void;
  onTriggerDemoApproval: () => void;
  onCreateRoutine: (item: Omit<RoutineItem, "id" | "lastRunAt" | "lastSummary">) => void;
  onToggleRoutine: (id: string) => void;
  onRunRoutine: (id: string) => Promise<void>;
  onDeleteRoutine: (id: string) => void;
  onReplaySkill: (skillId: string) => void;
  onDeleteSkill: (skillId: string) => void;
}

export function StageViews(props: StageViewsProps): React.JSX.Element {
  if (props.mode === "rea") return <ReaView key={props.activeSpace.id} space={props.activeSpace} tabs={props.tabs} preferredTabId={props.reaTabId} onToggleDock={props.onToggleReaDock} onActivateTab={props.onActivateTab} onSendToTeam={(p) => props.onAsk(p, [], "plan")} onToast={props.onToast} />;
  if (props.mode === "home") return <HomeSearch key={props.activeSpace.id} {...props} />;
  if (props.mode === "lens") return <LiveLensView key={props.activeSpace.id} {...props} />;
  if (props.mode === "machine") return <MachineView key={props.activeSpace.id} spaceNote={props.activeSpace.name} />;
  if (props.mode === "inbox") {
    return (
      <InboxView
        pendingApprovals={props.pendingApprovals}
        allowlistedOrigins={props.allowlistedOrigins}
        firewallAlwaysOn={props.firewallAlwaysOn}
        onResolveApproval={props.onResolveApproval}
        onRevokeOrigin={props.onRevokeOrigin}
        onToggleFirewallAlways={props.onToggleFirewallAlways}
        onTriggerDemoApproval={props.onTriggerDemoApproval}
      />
    );
  }
  return (
    <RoutinesView
      activeSpace={props.activeSpace}
      routines={props.routines}
      skills={props.skills}
      onCreateRoutine={props.onCreateRoutine}
      onToggleRoutine={props.onToggleRoutine}
      onRunRoutine={props.onRunRoutine}
      onDeleteRoutine={props.onDeleteRoutine}
      onReplaySkill={props.onReplaySkill}
      onDeleteSkill={props.onDeleteSkill}
    />
  );
}

function LiveLensView(props: StageViewsProps): React.JSX.Element {
  const [filter, setFilter] = useState("");
  const [sortBy, setSortBy] = useState<"title" | "domain" | "wordCount">("wordCount");
  const [asc, setAsc] = useState(false);

  const rows = useMemo(() => {
    const base = props.lensTable?.rows ?? [];
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? base.filter((r) => `${r.title} ${r.domain} ${r.priceOrMetric} ${r.summary}`.toLowerCase().includes(q))
      : base;
    return [...filtered].sort((a, b) => {
      const cmp = sortBy === "wordCount" ? a.wordCount - b.wordCount : a[sortBy].localeCompare(b[sortBy]);
      return asc ? cmp : -cmp;
    });
  }, [props.lensTable, filter, sortBy, asc]);

  const fullReport = useMemo(() => props.lensTable && lensReport(props.lensTable, props.baseline),
    [props.lensTable, props.baseline]);
  const readings = new Map(fullReport?.results.map(result => [result.tabId, result]));
  const report = fullReport && { ...fullReport, results: rows.map(row => readings.get(row.tabId)) };

  const toggleSort = (col: "title" | "domain" | "wordCount") => {
    if (sortBy === col) setAsc((v) => !v);
    else {
      setSortBy(col);
      setAsc(col !== "wordCount");
    }
  };

  const exportCsv = () => {
    const header = ["Title", "Domain", "URL", "Price/Metric", "Signal", "Words", "WebMCP Tools"];
    const lines = [
      header.join(","),
      ...rows.map((r) =>
        [r.title, r.domain, r.url, r.priceOrMetric, r.ratingOrSignal, String(r.wordCount), r.webMcpTools.join(";")]
          .map((cell) => `"${cell.replace(/"/g, '""')}"`)
          .join(",")
      )
    ];
    triggerDownload(`luminara-lens-${props.activeSpace.id}.csv`, lines.join("\n"), "text/csv");
  };

  const exportMarkdown = () => {
    const lines = [
      `# Live Lens — ${props.activeSpace.name}`,
      "",
      "| Page | Domain | Prices & Metrics | Signals | Summary |",
      "| --- | --- | --- | --- | --- |",
      ...rows.map(
        (r) =>
          `| [${r.title.replace(/\|/g, "/")}](${r.url}) | ${r.domain} | ${r.priceOrMetric} | ${r.ratingOrSignal} | ${r.summary.slice(0, 90).replace(/\|/g, "/")} |`
      )
    ];
    triggerDownload(`luminara-lens-${props.activeSpace.id}.md`, lines.join("\n"), "text/markdown");
  };

  return (
    <div className="stage-scroll">
      <div className="stage-wide">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 12, flexWrap: "wrap" }}>
          <div>
            <span className="kicker">Cross-Tab Synthesis · {props.activeSpace.name}</span>
            <h2 className="section-heading">Live Lens Comparison Table</h2>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input className="field-input" placeholder="Filter rows…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 180 }} />
            <button type="button" className="btn-ghost" onClick={props.onRefreshLens} disabled={props.lensLoading}>
              <ReloadIcon size={14} />
              <span>{props.lensLoading ? "Extracting…" : "Refresh"}</span>
            </button>
            <button type="button" className="btn-ghost" onClick={exportCsv} disabled={rows.length === 0}>
              <DownloadIcon size={14} />
              <span>CSV</span>
            </button>
            <button type="button" className="btn-primary" onClick={exportMarkdown} disabled={rows.length === 0}>
              <DownloadIcon size={14} />
              <span>Markdown</span>
            </button>
          </div>
        </div>

        <div className="studio-card" style={{display:"flex", alignItems:"center", gap:12, flexWrap:"wrap"}}>
          <div style={{flex:"1 1 260px"}}>
            <strong>{props.baseline
              ? "Baseline · " + new Date(props.baseline.generatedAt).toLocaleString()
              : "Track changes across tabs"}</strong>
            <div style={{color:"var(--ink-secondary)", fontSize:13, marginTop:4}}>
              {props.baseline
                ? "Refresh to compare open tabs. Switching Spaces clears the baseline."
                : "Pin all rows in memory, then refresh to compare prices, ratings and page details."}
            </div>
          </div>
          <button type="button" className="btn-ghost"
            disabled={!props.baseline && (props.lensLoading || !props.lensTable?.rows.some(row => row.captured))}
            onClick={() => props.onBaseline(props.baseline ? null : props.lensTable)}>
            {props.baseline ? "Clear baseline" : "Pin baseline"}
          </button>
          <button type="button" className="btn-ghost" disabled={!rows.length || props.lensLoading}
            title="Export visible rows with full URLs and observed changes"
            onClick={() => triggerDownload("luminara-lens.json", JSON.stringify(report, null, 2), "application/json")}>
            <DownloadIcon size={14} /> JSON
          </button>
        </div>

        <LensHistoryPanel spaceId={props.activeSpace.id} table={props.lensTable} baseline={props.baseline}
          select={props.onBaseline} refresh={props.onRefreshLens} loading={props.lensLoading} />

        {props.lensError && (
          <div className="approval-card" style={{ borderColor: "var(--status-danger)" }}>
            <span style={{ color: "var(--status-danger)", fontWeight: 600 }}>{props.lensError}</span>
            <button type="button" className="btn-ghost" style={{ alignSelf: "flex-start" }} onClick={props.onRefreshLens}>
              Try again
            </button>
          </div>
        )}

        {props.lensLoading ? (
          <div className="studio-card" style={{ color: "var(--ink-secondary)" }}>
            Reading live text, prices, and WebMCP tools across open tabs in {props.activeSpace.name}…
          </div>
        ) : props.lensError ? null : rows.length === 0 && filter.trim() ? (
          <div className="studio-card">No matching tabs. Clear the filter to see all rows.</div>
        ) : rows.length === 0 ? (
          <div className="studio-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontWeight: 600 }}>No tabs to compare in {props.activeSpace.name} yet</div>
            <p style={{ color: "var(--ink-secondary)" }}>
              Open two or more pages (or ask Remy to launch a parallel research worktree) to build a live sortable table.
            </p>
          </div>
        ) : (
          <div className="lens-table-wrap">
            <table className="lens-table">
              <thead>
                <tr>
                  <th onClick={() => toggleSort("title")}>Page</th>
                  <th onClick={() => toggleSort("domain")}>Domain</th>
                  <th>Prices / Metrics</th>
                  <th>Signals & Tools</th>
                  <th onClick={() => toggleSort("wordCount")}>Words</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.tabId}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{row.title}</div>
                      <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 2 }}>{row.summary}</div>
                    </td>
                    <td className="mono">{row.domain}</td>
                    <td className="mono">{row.captured ? row.priceOrMetric : "-"}</td>
                    <td>
                      {row.captured && <span className="pill">{row.ratingOrSignal}</span>}
                      {(props.baseline || !row.captured) && <div style={{marginTop:4}}>
                        <strong>{readings.get(row.tabId)?.status}</strong>
                        {readings.get(row.tabId)?.changes.map(change => (
                          <div key={change.field} style={{overflowWrap:"anywhere", fontSize:12, marginTop:4}}>
                            <b>{change.field}</b> {String(change.before) || "-"} → {String(change.after) || "-"}
                          </div>
                        ))}
                      </div>}
                    </td>
                    <td className="mono">{row.wordCount.toLocaleString()}</td>
                    <td>
                      <button type="button" className="btn-ghost" onClick={() => props.onActivateTab(row.tabId)}>
                        Focus tab
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

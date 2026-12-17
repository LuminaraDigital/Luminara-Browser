import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildInspectViewArgs, classifyReaTool, inferCaptureFormat, type ReaCategory, type ReaPolicyConfig, type ReaStateSnapshot } from "../../shared/rea";
import type { Space, TabRecord } from "../../shared/types";
import { copyText } from "../clipboard";
import { CloseIcon, DownloadIcon, ReloadIcon, SettingsIcon, SplitIcon } from "./Icons";
import { ReaPolicyDrawer } from "./ReaPolicyDrawer";
import { ReaResultPane } from "./ReaResultPane";
import { ReaTabScopeBar, type TabPreset } from "./ReaTabScopeBar";
import { ReaToolCatalog, type ReaAvailFilter } from "./ReaToolCatalog";
import { ReaToolForm } from "./ReaToolForm";

export interface ReaViewProps {
  space: Space;
  tabs: TabRecord[];
  preferredTabId?: string | null;
  docked?: boolean;
  onToggleDock?: () => void;
  onCloseDock?: () => void;
  onActivateTab: (tabId: string) => void;
  onSendToTeam?: (prompt: string) => void;
  onToast?: (msg: string) => void;
}

interface ReaViewDraft {
  policyOpen: boolean; allowProbes: boolean; query: string;
  category: ReaCategory; availFilter: ReaAvailFilter; selectedToolName: string;
  selectedRunId: string | null;
}
const viewDrafts = new Map<string, ReaViewDraft>();

export function ReaView(props: ReaViewProps): React.JSX.Element {
  const api = window.luminaraShell.rea;
  const docked = Boolean(props.docked);
  const saved = viewDrafts.get(props.space.id);
  const [state, setState] = useState<ReaStateSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [liveStatus, setLiveStatus] = useState("");
  const [policyOpen, setPolicyOpen] = useState(saved?.policyOpen ?? false);
  const [selectedTabId, setSelectedTabId] = useState("");
  const [allowProbes, setAllowProbes] = useState(saved?.allowProbes ?? false);
  const [query, setQuery] = useState(saved?.query ?? "");
  const [category, setCategory] = useState<ReaCategory>(saved?.category ?? "All");
  const [availFilter, setAvailFilter] = useState<ReaAvailFilter>(saved?.availFilter ?? "all");
  const [selectedToolName, setSelectedToolName] = useState(saved?.selectedToolName ?? "inspect_web_page");
  const [presetArgs, setPresetArgs] = useState<Record<string, unknown> | undefined>(undefined);
  const [presetKey, setPresetKey] = useState(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(saved?.selectedRunId ?? null);
  const [now, setNow] = useState(() => Date.now());
  const [busyAttach, setBusyAttach] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportingScripts, setExportingScripts] = useState(false);
  const lastPreferredRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    viewDrafts.set(props.space.id, { policyOpen, allowProbes, query, category, availFilter, selectedToolName, selectedRunId });
  }, [props.space.id, policyOpen, allowProbes, query, category, availFilter, selectedToolName, selectedRunId]);

  const inspectableTabs = useMemo(
    () => props.tabs.filter((t) => t.spaceId === props.space.id && !t.hibernated && /^https?:\/\//i.test(t.url)).sort((a, b) => b.lastActiveAt - a.lastActiveAt),
    [props.tabs, props.space.id]
  );

  useEffect(() => {
    if (props.preferredTabId !== lastPreferredRef.current) {
      if (!props.preferredTabId) {
        lastPreferredRef.current = props.preferredTabId;
      } else if (inspectableTabs.some((t) => t.id === props.preferredTabId)) {
        lastPreferredRef.current = props.preferredTabId;
        setSelectedTabId(props.preferredTabId);
        return;
      }
    }
    setSelectedTabId((cur) => (inspectableTabs.some((t) => t.id === cur) ? cur : inspectableTabs[0]?.id ?? ""));
  }, [inspectableTabs, props.preferredTabId]);

  const refresh = useCallback(async () => {
    setLoading(true); setError("");
    try { setState(await api.state(props.space.id)); }
    catch (err) { setError(err instanceof Error ? err.message : "Could not read REA state."); }
    finally { setLoading(false); }
  }, [api, props.space.id]);

  useEffect(() => {
    void refresh();
    return window.luminaraShell.onReaState((next) => {
      if (next.spaceId === props.space.id) setState(next);
    });
  }, [refresh, props.space.id]);

  useEffect(() => {
    if (!state?.grant) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [state?.grant]);

  const availability = state?.availability ?? {};

  const filteredTools = useMemo(() => {
    const tools = state?.tools ?? [];
    const ql = query.trim().toLowerCase();
    return tools.filter((t) => {
      if (category !== "All" && classifyReaTool(t.name) !== category) return false;
      const av = availability[t.name];
      if (availFilter === "ready" && av && !av.available) return false;
      if (availFilter === "target" && av?.reason !== "target_required") return false;
      if (availFilter === "unavailable" && (!av || av.available || av.reason === "target_required")) return false;
      if (!ql) return true;
      return `${t.name} ${t.title ?? ""} ${t.description ?? ""}`.toLowerCase().includes(ql);
    });
  }, [state?.tools, query, category, availFilter, availability]);

  const selectedTool = useMemo(
    () => state?.tools.find((t) => t.name === selectedToolName) ?? filteredTools[0] ?? null,
    [state?.tools, selectedToolName, filteredTools]
  );

  const runningForSelected = useMemo(
    () => state?.runs.find((r) => r.status === "running" && r.toolName === selectedTool?.name) ?? null,
    [state?.runs, selectedTool?.name]
  );

  const handleConnect = async (overridePath?: string) => {
    setError(""); setLiveStatus("Connecting to local REA server...");
    try {
      const next = await api.connect(props.space.id, overridePath);
      setState(next);
      const msg = `Connected to REA (${next.server.toolCount} tools).`;
      setLiveStatus(msg); props.onToast?.(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not connect to REA.";
      setError(msg); setLiveStatus(msg);
    }
  };
  const handleUpdateConfig = async (patch: Partial<ReaPolicyConfig>) => {
    setError("");
    try { setState(await api.updateConfig(props.space.id, patch)); }
    catch (err) { setError(err instanceof Error ? err.message : "Could not save REA settings."); }
  };
  const reportErr = (err: unknown, fallback: string) => setError(err instanceof Error ? err.message : fallback);
  const handleLocateBinary = async () => {
    try { const picked = await api.pickPath("file", "Locate rea.mjs or rea executable"); if (picked) await handleConnect(picked); }
    catch (err) { reportErr(err, "Could not open file picker."); }
  };
  const handleInstallRuntime = async () => {
    setError("");
    try {
      const res = await api.installRuntime(props.space.id);
      if (res.ok) { props.onToast?.(res.message ?? "Installed REA locally."); await refresh(); }
      else setError(res.error ?? "Install failed.");
    } catch (err) { reportErr(err, "Install failed."); }
  };
  const handleUninstallRuntime = async () => {
    setError("");
    try {
      const res = await api.uninstallRuntime(props.space.id);
      if (res.ok) { props.onToast?.(res.message ?? "Removed managed REA runtime."); await refresh(); }
      else setError(res.error ?? "Could not remove managed REA runtime.");
    } catch (err) { reportErr(err, "Could not remove managed REA runtime."); }
  };
  const handleAttach = async () => {
    if (!selectedTabId) return;
    setBusyAttach(true); setError("");
    try {
      setState(await api.attach(props.space.id, selectedTabId, allowProbes));
      setLiveStatus("Tab attached to REA.");
      props.onToast?.("Tab attached to REA. Use Take wheel or Detach to stop.");
    } catch (err) { reportErr(err, "Could not attach tab."); }
    finally { setBusyAttach(false); }
  };
  const handleDetach = async () => {
    setBusyAttach(true); setError("");
    try { setState(await api.detach(props.space.id)); setLiveStatus("Tab detached from REA."); }
    catch (err) { reportErr(err, "Could not detach tab."); }
    finally { setBusyAttach(false); }
  };
  const runTool = async (toolName: string, args: Record<string, unknown>, bindAttachedTab = true) => {
    setError(""); setLiveStatus(`Running ${toolName}...`);
    try {
      const run = await api.call(props.space.id, toolName, args, { bindAttachedTab });
      setSelectedRunId(run.id); setLiveStatus(`${toolName} finished with status ${run.status}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Failed to run ${toolName}.`;
      setError(msg); setLiveStatus(msg);
    }
  };
  const focusTool = (toolName: string, args?: Record<string, unknown>) => {
    setSelectedToolName(toolName); setPresetArgs(args); setPresetKey((k) => k + 1);
    setCategory("All"); setAvailFilter("all"); setQuery("");
  };

  const handleArtifactPreset = async (kind: "js" | "binary" | "capture" | "apk") => {
    if (kind === "js") {
      const dir = await api.pickPath("directory", "Select JS or Electron app folder");
      if (dir) { const a = { input_path: dir, detail: "summary" }; focusTool("analyze_javascript_application", a); await runTool("analyze_javascript_application", a, false); }
      return;
    }
    if (kind === "binary") {
      const file = await api.pickPath("file", "Select binary, archive, or ASAR");
      if (file) { const a = { path: file }; focusTool("open_binary", a); await runTool("open_binary", a, false); }
      return;
    }
    if (kind === "apk") {
      const file = await api.pickPath("file", "Select Android APK package");
      if (file) { const a = { path: file, detail: "summary" }; focusTool("inspect_android_package", a); await runTool("inspect_android_package", a, false); }
      return;
    }
    const file = await api.pickPath("file", "Select HAR, SAZ, mitmproxy, or qlog capture");
    if (file) focusTool("inspect_web_network_capture", { capture_path: file, format: inferCaptureFormat(file), detail: "summary" });
  };
  const handleExportBundle = async () => {
    setExporting(true); setError("");
    try {
      const res = await api.exportBundle(props.space.id);
      if (!res.cancelled) { if (res.ok && res.path) props.onToast?.(`Exported evidence bundle to ${res.path}`); else setError(res.error ?? "Could not export evidence bundle."); }
    } catch (err) { reportErr(err, "Could not export evidence bundle."); }
    finally { setExporting(false); }
  };
  const handleExportScripts = async (runId: string) => {
    setExportingScripts(true); setError("");
    try {
      const res = await api.exportScriptsFromRun(props.space.id, runId);
      if (!res.cancelled) {
        if (res.ok && res.path) { props.onToast?.(res.message ?? `Exported scripts to ${res.path}`); focusTool("analyze_javascript_application", { input_path: res.path, detail: "summary" }); }
        else setError(res.error ?? "Could not export scripts.");
      }
    } catch (err) { reportErr(err, "Could not export scripts."); }
    finally { setExportingScripts(false); }
  };

  const server = state?.server;
  const config = state?.config;
  const grant = state?.grant ?? null;

  return (
    <div className={`stage-scroll ${docked ? "rea-scroll-docked" : ""}`}>
      <div className={`stage-wide rea-stage ${docked ? "rea-docked" : ""}`}>
        <div className="rea-sr-only" aria-live="polite">{liveStatus}</div>
        <header className="rea-header">
          <div>
            <span className="kicker">Reverse Engineering · {props.space.name}</span>
            <h2 className="section-heading">REA Inspector</h2>
            {!docked && (
              <p className="rea-subtitle">
                Inspect a signed-in tab through a scoped loopback debugger or run any local REA tool on bundles, captures, and binaries.
              </p>
            )}
          </div>
          <div className="rea-header-actions">
            {server && (
              <span className={`pill ${server.connected ? "rea-pill-ok" : server.installed ? "" : "rea-pill-warn"}`}>
                {server.installing
                  ? "Installing..."
                  : server.connecting
                    ? "Connecting..."
                    : server.connected
                      ? `Connected · ${server.serverName ?? "rea"} ${server.version ?? ""} · ${server.toolCount} tools`
                      : server.installed
                        ? `Ready · ${server.version ?? server.source}${server.catalogCached ? ` · ${server.toolCount} cached` : ""}`
                        : "Not installed"}
              </span>
            )}
            {props.onToggleDock && (
              <button type="button" className="btn-ghost" onClick={props.onToggleDock} title={docked ? "Expand to full stage" : "Dock side-by-side with live tab"}>
                <SplitIcon size={14} />
                <span>{docked ? "Expand" : "Dock"}</span>
              </button>
            )}
            <button type="button" className={`btn-ghost ${policyOpen ? "active" : ""}`} onClick={() => setPolicyOpen((v) => !v)}>
              <SettingsIcon size={14} />
              <span>Policy</span>
            </button>
            <button type="button" className="btn-ghost" disabled={!server?.connected || exporting} onClick={() => void handleExportBundle()}>
              <DownloadIcon size={14} />
              <span>{exporting ? "Exporting..." : "Export"}</span>
            </button>
            {server?.connected ? (
              <button key="rea-disconnect" type="button" className="btn-ghost" onClick={() => void api.disconnect(props.space.id).then(setState).catch((e) => reportErr(e, "Could not disconnect REA."))}>
                Disconnect
              </button>
            ) : (
              <button key="rea-connect" type="button" className="btn-primary" disabled={server?.connecting || server?.installing || loading} onClick={() => void handleConnect()}>
                <ReloadIcon size={14} />
                <span>{server?.connecting ? "Starting..." : "Connect"}</span>
              </button>
            )}
            {docked && props.onCloseDock && (
              <button type="button" className="rail-icon-btn" aria-label="Close REA panel" onClick={props.onCloseDock}>
                <CloseIcon size={15} />
              </button>
            )}
          </div>
        </header>

        {config && config.noticeAcceptedAt === null && (
          <div className="approval-card">
            <strong>Authorized inspection only</strong>
            <p className="rea-muted-note">
              Use REA Inspector only on web apps, files, and devices you own or have explicit permission to analyze. Analysis runs locally; active tools require an Approval Card.
            </p>
            <button type="button" className="btn-primary" style={{ alignSelf: "flex-start" }} onClick={() => void handleUpdateConfig({ noticeAcceptedAt: Date.now() })}>
              I understand
            </button>
          </div>
        )}

        {loading && !state && (
          <div className="studio-card"><p className="rea-muted-note">Loading REA Inspector state for {props.space.name}...</p></div>
        )}

        {server?.source === "override-missing" && (
          <div className="approval-card rea-alert rea-override-bar">
            <span>Configured REA path was not found: <span className="mono">{server.overridePath}</span></span>
            <button type="button" className="btn-ghost" onClick={() => void handleUpdateConfig({ entryPath: "" })}>Reset to auto-detect</button>
          </div>
        )}

        {server?.source === "override" && (
          <div className="rea-running-note rea-override-bar">
            <span>
              Custom REA binary active (<span className="mono">{server.overrideSha256 ? server.overrideSha256.slice(0, 16) : "unhashed"}</span>).
            </span>
            <button type="button" className="btn-ghost" onClick={() => void handleUpdateConfig({ entryPath: "" })}>
              Reset to auto-detect
            </button>
          </div>
        )}

        {server && !server.nodeSupported && server.nodeError && (
          <div className="approval-card rea-alert"><span>{server.nodeError}</span></div>
        )}

        {(error || server?.error) && (
          <div className="approval-card rea-alert"><span>{error || server?.error}</span></div>
        )}

        {policyOpen && server && config && (
          <ReaPolicyDrawer
            spaceId={props.space.id} server={server} config={config} auditCount={state?.auditCount ?? 0}
            onUpdateConfig={handleUpdateConfig} onInstallRuntime={handleInstallRuntime}
            onUninstallRuntime={handleUninstallRuntime} onLocateBinary={handleLocateBinary}
            onResetOverride={() => handleUpdateConfig({ entryPath: "" })} onPickPath={(m, t) => api.pickPath(m, t)}
          />
        )}

        {server && !server.installed && !policyOpen && (
          <div className="studio-card rea-install-card">
            <strong>Install REA locally (no automatic downloads)</strong>
            <p className="rea-muted-note">
              Luminara connects to a local <code>rea-agents@6.5.0</code> stdio server. Install it into an isolated folder inside Policy, run the command below, or locate an existing <code>rea.mjs</code>.
            </p>
            <div className="rea-install-row">
              <code className="mono rea-cmd">{server.installHint}</code>
              <button type="button" className="btn-primary" onClick={() => setPolicyOpen(true)}>Install or configure</button>
              <button type="button" className="btn-ghost" onClick={() => void copyText(server.installHint).then((ok) => props.onToast?.(ok ? "Copied install command." : "Could not copy command."))}>
                Copy command
              </button>
            </div>
          </div>
        )}

        <ReaTabScopeBar
          space={props.space} tabs={inspectableTabs} docked={docked} selectedTabId={selectedTabId}
          onSelectTab={setSelectedTabId} grant={grant} now={now} allowProbes={allowProbes}
          onToggleProbes={setAllowProbes} busyAttach={busyAttach}
          onAttach={() => void handleAttach()} onDetach={() => void handleDetach()} onActivateTab={props.onActivateTab}
          onTabPreset={(p: TabPreset) => {
            focusTool(p.tool, p.args);
            if (!p.formOnly) { if (p.hint) props.onToast?.(p.hint); void runTool(p.tool, p.args, true); }
          }}
          onArtifactPreset={(kind) => void handleArtifactPreset(kind).catch((e) => reportErr(e, "Could not open picker."))}
        />

        <div className={`rea-workbench ${docked ? "rea-workbench-docked" : ""}`}>
          <ReaToolCatalog
            docked={docked} totalCount={server?.toolCount ?? 0} connected={Boolean(server?.connected)}
            hasAnyTools={(state?.tools.length ?? 0) > 0} tools={filteredTools} availability={availability}
            selectedToolName={selectedTool?.name} query={query} category={category} availFilter={availFilter}
            onQueryChange={setQuery} onCategoryChange={setCategory} onAvailFilterChange={setAvailFilter}
            onSelectTool={(name) => { setSelectedToolName(name); setPresetArgs(undefined); setPresetKey((k) => k + 1); }}
          />

          <div className="rea-main">
            {selectedTool ? (
              <ReaToolForm
                tool={selectedTool} availability={availability[selectedTool.name]}
                availabilityLoaded={Boolean(state?.availabilityLoaded)} grant={grant}
                initialArgs={presetArgs} initialArgsKey={presetKey} running={Boolean(runningForSelected)}
                onRun={(args, bind) => void runTool(selectedTool.name, args, bind)}
                onCancel={() => runningForSelected && void api.cancel(runningForSelected.id).catch((e) => reportErr(e, "Could not cancel run."))}
                onPickPath={(m, t, d) => api.pickPath(m, t, d)}
              />
            ) : (
              <div className="studio-card">
                <p className="rea-muted-note">
                  {server?.connected
                    ? "Select a tool from the catalog to configure and run it."
                    : "Click Connect above, or attach a tab and run any quick workflow."}
                </p>
              </div>
            )}

            <ReaResultPane
              runs={state?.runs ?? []}
              selectedRunId={selectedRunId}
              redactOutputs={config?.redactOutputs !== false}
              exportingScripts={exportingScripts}
              onSelectRun={setSelectedRunId}
              onDeleteRun={(id) => void api.deleteRun(props.space.id, id).then(setState).catch((e) => reportErr(e, "Could not delete run."))}
              onClearHistory={() => void api.clearHistory(props.space.id).then(setState).catch((e) => reportErr(e, "Could not clear history."))}
              onCancelRun={(id) => void api.cancel(id).catch((e) => reportErr(e, "Could not cancel run."))}
              onInspectEvidence={(evidenceId) => focusTool("inspect_analysis_view", buildInspectViewArgs(evidenceId))}
              onExportScripts={(runId) => void handleExportScripts(runId)}
              onSendToTeam={props.onSendToTeam}
              onToast={props.onToast}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

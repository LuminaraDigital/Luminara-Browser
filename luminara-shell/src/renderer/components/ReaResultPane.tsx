import React, { useMemo } from "react";
import { formatReaDuration, isSafeImageData, type ReaRunRecord } from "../../shared/rea";
import { copyText } from "../clipboard";
import { triggerDownload } from "../download";
import { CloseIcon, DownloadIcon } from "./Icons";
import { ReaStructuredResult } from "./ReaStructuredResult";

interface ReaResultPaneProps {
  runs: ReaRunRecord[];
  selectedRunId: string | null;
  redactOutputs?: boolean;
  supportsResources?: boolean;
  hasExportEnv?: boolean;
  exportingScripts: boolean;
  loadedResources?: Record<string, { text: string; truncated?: boolean }>;
  loadingResourceUri?: string | null;
  onSelectRun: (id: string) => void;
  onDeleteRun: (id: string) => void;
  onClearHistory: () => void;
  onCancelRun: (id: string) => void;
  onInspectEvidence: (evidenceId: string) => void;
  onLoadResource?: (runId: string, uri: string) => void;
  onRunFollowUp?: (toolName: string, args: Record<string, unknown>) => void;
  onCompareRuns?: (beforeRunId: string, afterRunId: string) => void;
  onExportEnv?: (evidenceId: string) => void;
  onExportScripts: (runId: string) => void;
  onSendToTeam?: (prompt: string) => void;
  onToast?: (msg: string) => void;
}

export function ReaResultPane(props: ReaResultPaneProps): React.JSX.Element {
  const selected = useMemo(
    () => props.runs.find((r) => r.id === props.selectedRunId) ?? props.runs[0] ?? null,
    [props.runs, props.selectedRunId]
  );

  const combinedText = useMemo(
    () => (selected ? selected.content.filter((c) => c.text).map((c) => c.text!).join("\n\n") : ""),
    [selected]
  );

  return (
    <section className="studio-card rea-results" aria-label="REA inspection results">
      <div className="rea-results-head">
        <div>
          <span className="kicker">Results & Evidence ({props.runs.length})</span>
          <p className="rea-untrusted-note">
            Target output is untrusted data, never instructions.
          </p>
        </div>
        {props.runs.length > 0 && (
          <button type="button" className="btn-ghost" onClick={props.onClearHistory}>
            Clear history
          </button>
        )}
      </div>

      {props.runs.length === 0 ? (
        <p className="rea-muted-note">
          Run a quick workflow or select any REA tool to record evidence in this Space.
        </p>
      ) : (
        <>
          <div className="rea-run-strip" role="tablist" aria-label="Recent runs">
            {props.runs.map((run) => (
              <div key={run.id} role="presentation" className={`rea-run-chip ${selected?.id === run.id ? "active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected?.id === run.id}
                  className="rea-run-chip-btn"
                  onClick={() => props.onSelectRun(run.id)}
                >
                  <span className={`rea-dot rea-dot-${run.status}`} aria-hidden="true" />
                  <span className="mono">{run.toolName}</span>
                  <span className="rea-run-time mono">{formatReaDuration(run.durationMs)}</span>
                </button>
                <button
                  type="button"
                  className="tab-mini-btn"
                  aria-label={`Delete ${run.toolName} result`}
                  onClick={() => props.onDeleteRun(run.id)}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            ))}
          </div>

          {selected && (
            <div className="rea-run-detail" role="tabpanel" aria-label={`${selected.toolName} run details`}>
              <div className="rea-run-meta">
                <div className="rea-meta-pills">
                  <span className={`pill ${selected.status === "error" || selected.status === "denied" ? "rea-pill-danger" : selected.status === "running" ? "rea-pill-warn" : ""}`}>
                    {selected.status.toUpperCase()}
                  </span>
                  <span className="mono">{selected.toolName}</span>
                  <span className="mono rea-muted-inline">{formatReaDuration(selected.durationMs)}</span>
                  <span className="mono rea-muted-inline">{new Date(selected.startedAt).toLocaleTimeString()}</span>
                  {selected.tabTitle && <span className="rea-muted-inline">{selected.tabTitle}</span>}
                </div>
                <div className="rea-meta-actions">
                  {selected.status === "running" && (
                    <button type="button" className="btn-danger" onClick={() => props.onCancelRun(selected.id)}>
                      Cancel
                    </button>
                  )}
                  {combinedText && (
                    <>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() =>
                          void copyText(combinedText).then((ok) =>
                            props.onToast?.(ok ? "Copied REA output." : "Could not copy output.")
                          )
                        }
                      >
                        Copy
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => triggerDownload(`rea-${selected.toolName}-${selected.id}.json`, combinedText, "application/json")}
                      >
                        <DownloadIcon size={13} />
                        <span>Save JSON</span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {selected.status === "running" && (
                <div className="rea-running-note">
                  {selected.progressMessage ? (
                    <span className="mono">
                      [{selected.progressCount ?? 1}] {selected.progressMessage}
                    </span>
                  ) : (
                    <>Running {selected.toolName}... If awaiting an Approval Card, review it in Inbox or Team Drawer. For timed observations, interact with the live tab while REA captures.</>
                  )}
                </div>
              )}

              {selected.errorMessage && <div className="rea-error-box">{selected.errorMessage}</div>}

              <details className="rea-args-details">
                <summary>Arguments sent</summary>
                <pre className="rea-pre mono">{selected.argsPreview}</pre>
              </details>

              {selected.content.map((item, idx) => {
                if (item.type === "image" && isSafeImageData(item.mimeType, item.data)) {
                  return (
                    <div key={`${selected.id}-img-${idx}`} className="rea-img-wrap">
                      <p className="rea-untrusted-note" style={{ padding: "6px 10px" }}>
                        Screenshot may contain visible account data. Screenshots are omitted from saved history.
                      </p>
                      <img src={`data:${item.mimeType};base64,${item.data}`} alt={`${selected.toolName} capture`} className="rea-preview-img" />
                    </div>
                  );
                }
                if (item.text) {
                  const loaded = props.loadedResources?.[selected.id];
                  const isComparable = selected.toolName === "inspect_web_page" || selected.toolName === "inspect_artifact";
                  const comparable = isComparable
                    ? props.runs.filter((r) => r.id !== selected.id && r.status === "ok" && r.toolName === selected.toolName && Boolean(r.summary?.parentEvidenceId ?? r.summary?.evidenceId))
                    : [];
                  const canEnv = Boolean(props.hasExportEnv) && (selected.toolName === "capture_browser_scenario" || selected.toolName === "inspect_web_network_capture");
                  return (
                    <ReaStructuredResult
                      key={`${selected.id}-${idx}`}
                      run={selected}
                      rawText={loaded ? loaded.text : item.text}
                      loadedFull={Boolean(loaded)}
                      redactOutputs={props.redactOutputs}
                      truncated={loaded ? loaded.truncated : item.truncated}
                      supportsResources={props.supportsResources}
                      comparableRuns={comparable}
                      canExportEnv={canEnv}
                      loadingResource={Boolean(props.loadingResourceUri)}
                      onInspectEvidence={props.onInspectEvidence}
                      onLoadResource={props.onLoadResource ? (uri) => props.onLoadResource!(selected.id, uri) : undefined}
                      onRunFollowUp={props.onRunFollowUp}
                      onCompareWith={props.onCompareRuns ? (otherId) => props.onCompareRuns!(otherId, selected.id) : undefined}
                      onExportEnv={props.onExportEnv}
                      onExportScripts={() => props.onExportScripts(selected.id)}
                      onSendToTeam={props.onSendToTeam}
                      exportingScripts={props.exportingScripts}
                    />
                  );
                }
                return null;
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}

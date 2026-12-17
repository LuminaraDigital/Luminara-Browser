import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  REA_PROVIDER_ENV_KEYS,
  type ReaAuditEntry,
  type ReaPolicyConfig,
  type ReaProviderEnvKey,
  type ReaServerStatus
} from "../../shared/rea";
import { triggerDownload } from "../download";
import { DownloadIcon } from "./Icons";

interface ReaPolicyDrawerProps {
  spaceId: string;
  server: ReaServerStatus;
  config: ReaPolicyConfig;
  auditCount: number;
  onUpdateConfig: (patch: Partial<ReaPolicyConfig>) => Promise<void>;
  onInstallRuntime: () => Promise<void>;
  onUninstallRuntime: () => Promise<void>;
  onLocateBinary: () => Promise<void>;
  onResetOverride: () => Promise<void>;
  onPickPath: (mode: "file" | "directory", title: string) => Promise<string | null>;
}

const DIR_KEYS = new Set<string>(["REA_GHIDRA_DIR", "REA_WABT_BIN_DIRECTORY"]);

export function ReaPolicyDrawer(props: ReaPolicyDrawerProps): React.JSX.Element {
  const { server, config } = props;
  const [envDraft, setEnvDraft] = useState<Partial<Record<ReaProviderEnvKey, string>>>(() => ({ ...config.providerEnv }));
  const [confirmInstall, setConfirmInstall] = useState(false);
  const [auditEntries, setAuditEntries] = useState<ReaAuditEntry[] | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditError, setAuditError] = useState("");
  const [loadingAudit, setLoadingAudit] = useState(false);
  const envKeyRef = useRef(JSON.stringify(config.providerEnv));

  useEffect(() => {
    const nextKey = JSON.stringify(config.providerEnv);
    if (nextKey !== envKeyRef.current) {
      envKeyRef.current = nextKey;
      setEnvDraft({ ...config.providerEnv });
    }
  }, [config.providerEnv]);

  const loadAudit = useCallback(async () => {
    setLoadingAudit(true);
    setAuditError("");
    try {
      setAuditEntries(await window.luminaraShell.rea.listAudit(props.spaceId));
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : "Could not load audit log.");
    } finally {
      setLoadingAudit(false);
    }
  }, [props.spaceId]);

  useEffect(() => {
    if (auditOpen) void loadAudit();
  }, [auditOpen, props.auditCount, loadAudit]);

  return (
    <section className="studio-card rea-policy-drawer" aria-label="REA runtime, privacy, and providers">
      <div className="rea-policy-grid">
        <div className="rea-policy-block">
          <span className="kicker">Runtime & Binary</span>
          <div className="rea-kv-list">
            <div><span className="rea-muted-inline">Source:</span> <span className="mono">{server.source}</span></div>
            <div>
              <span className="rea-muted-inline">Node:</span>{" "}
              <span className="mono">{server.nodeVersion ?? "missing"} ({server.nodeSource})</span>{" "}
              <span className={`pill ${server.nodeSupported ? "rea-pill-ok" : "rea-pill-danger"}`}>
                {server.nodeSupported ? "Supported" : "Unsupported"}
              </span>{" "}
              {server.nodeSupported && (
                <span className={`pill ${server.sqliteSupported ? "" : "rea-pill-warn"}`}>
                  {server.sqliteSupported ? "SQLite ready" : "SQLite needs Node 24.15+"}
                </span>
              )}
            </div>
            {server.entryPath && (
              <div className="rea-path-line mono" title={server.entryPath}>{server.entryPath}</div>
            )}
            {server.overrideSha256 && (
              <div className="rea-path-line mono" title={server.overrideSha256}>
                SHA-256: {server.overrideSha256}
              </div>
            )}
          </div>
          <div className="rea-header-actions">
            <button type="button" className="btn-ghost" onClick={() => void props.onLocateBinary()}>
              Locate rea.mjs
            </button>
            {config.entryPath && (
              <button type="button" className="btn-ghost" onClick={() => void props.onResetOverride()}>
                Reset override
              </button>
            )}
            {server.source !== "managed" && server.source !== "bundled" && (
              <button
                type="button"
                className="btn-ghost"
                disabled={server.installing}
                onClick={() => setConfirmInstall((v) => !v)}
              >
                {server.installing ? "Installing..." : "Install managed 6.5.0"}
              </button>
            )}
            {server.source === "managed" && (
              <button type="button" className="btn-danger" onClick={() => void props.onUninstallRuntime()}>
                Remove managed
              </button>
            )}
          </div>
          {confirmInstall && (
            <div className="rea-confirm-box">
              <p className="rea-muted-note">
                Runs <code>npm install --omit=optional rea-agents@6.5.0</code> into an isolated <code>userData/rea-runtime</code> folder (approx. 111 MB, excludes optional native Frida). Luminara never downloads packages automatically.
              </p>
              <div className="rea-header-actions">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={server.installing}
                  onClick={() => { setConfirmInstall(false); void props.onInstallRuntime(); }}
                >
                  Confirm local install
                </button>
                <button type="button" className="btn-ghost" onClick={() => setConfirmInstall(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="rea-policy-block">
          <span className="kicker">Privacy & Governance</span>
          <label className="rea-inline-check">
            <input
              type="checkbox"
              checked={config.redactOutputs}
              onChange={(e) => void props.onUpdateConfig({ redactOutputs: e.target.checked })}
            />
            <span>Redact JWTs, Bearer tokens, API keys, and auth query params in outputs</span>
          </label>
          {!config.redactOutputs && (
            <p className="rea-field-error">
              Warning: unredacted credentials from response bodies or scripts may appear on screen and in exports. The CDP proxy token is still always redacted.
            </p>
          )}
          <label className="rea-inline-check">
            <input
              type="checkbox"
              checked={config.ephemeral}
              onChange={(e) => void props.onUpdateConfig({ ephemeral: e.target.checked })}
            />
            <span>Ephemeral run history (do not write new runs to disk; prior saved runs and local audit log remain until cleared)</span>
          </label>
          <label className="rea-field" style={{ maxWidth: 220 }}>
            <span className="rea-field-label">Saved history retention</span>
            <select
              className="field-input"
              value={String(config.retentionDays)}
              disabled={config.ephemeral}
              onChange={(e) => void props.onUpdateConfig({ retentionDays: Number(e.target.value) as 0 | 7 | 30 })}
            >
              <option value="0">This session only (0 days)</option>
              <option value="7">7 days</option>
              <option value="30">30 days</option>
            </select>
          </label>
          <p className="rea-muted-note">
            REA tools with destructive or dangerous effects (writes, process launch, target mutation, or foreign code) require an explicit Approval Card before running. Passive tools run once session metadata loads.
          </p>
        </div>
      </div>

      <details className="rea-args-details">
        <summary>External provider paths ({Object.keys(config.providerEnv).length} configured)</summary>
        <p className="rea-muted-note" style={{ marginTop: 6 }}>
          Passed only to the local REA process (allowlisted keys). Saving restarts REA if connected.
        </p>
        <div className="rea-fields-grid" style={{ marginTop: 8 }}>
          {REA_PROVIDER_ENV_KEYS.map((key) => {
            const isDir = DIR_KEYS.has(key);
            const isUrl = key.endsWith("_URL");
            return (
              <div key={key} className="rea-field">
                <label className="rea-field-label mono" htmlFor={`rea-env-${key}`}>{key}</label>
                <div className="rea-input-row">
                  <input
                    id={`rea-env-${key}`}
                    className="field-input mono"
                    value={envDraft[key] ?? ""}
                    placeholder={isUrl ? "http://127.0.0.1:..." : isDir ? "Folder path" : "Executable path"}
                    onChange={(e) => setEnvDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                  />
                  {!isUrl && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={async () => {
                        try {
                          const chosen = await props.onPickPath(isDir ? "directory" : "file", `Select ${key}`);
                          if (chosen) setEnvDraft((prev) => ({ ...prev, [key]: chosen }));
                        } catch { /* picker cancelled or unavailable */ }
                      }}
                    >
                      Browse
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="rea-form-actions" style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void props.onUpdateConfig({ providerEnv: envDraft })}
          >
            Save provider paths
          </button>
        </div>
      </details>

      <details
        className="rea-args-details"
        onToggle={(e) => setAuditOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>Local Space audit log ({props.auditCount} entries)</summary>
        <div className="rea-header-actions" style={{ marginTop: 8 }}>
          <button type="button" className="btn-ghost" disabled={loadingAudit} onClick={() => void loadAudit()}>
            {loadingAudit ? "Loading..." : "Refresh"}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={!auditEntries?.length}
            onClick={() =>
              auditEntries && triggerDownload(
                `rea-audit-${props.spaceId}.json`,
                JSON.stringify(auditEntries, null, 2),
                "application/json"
              )
            }
          >
            <DownloadIcon size={13} />
            <span>Export JSON</span>
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={props.auditCount === 0}
            onClick={async () => {
              setAuditError("");
              try {
                await window.luminaraShell.rea.clearAudit(props.spaceId);
                setAuditEntries([]);
              } catch (err) {
                setAuditError(err instanceof Error ? err.message : "Could not clear audit log.");
              }
            }}
          >
            Clear audit log
          </button>
        </div>
        {auditError && <p className="rea-field-error" style={{ marginTop: 6 }}>{auditError}</p>}
        {auditEntries && auditEntries.length > 0 && (
          <div className="lens-table-wrap" style={{ marginTop: 8, maxHeight: 240 }}>
            <table className="lens-table rea-mini-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Action</th>
                  <th>Tool</th>
                  <th>Target</th>
                  <th>Approval</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {auditEntries.slice(0, 100).map((e) => (
                  <tr key={e.id}>
                    <td className="mono">{new Date(e.timestamp).toLocaleTimeString()}</td>
                    <td className="mono">{e.action}</td>
                    <td className="mono">{e.toolName ?? "-"}</td>
                    <td className="mono">{(e.target ?? "-").slice(0, 40)}</td>
                    <td className="mono">{e.approval ?? "-"}</td>
                    <td className="mono">{e.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {auditEntries && auditEntries.length > 100 && (
          <p className="rea-field-help" style={{ marginTop: 4 }}>
            Showing latest 100 of {Math.max(auditEntries.length, props.auditCount)} entries. Export JSON for all entries.
          </p>
        )}
      </details>
    </section>
  );
}

import React, { useEffect, useRef, useState } from "react";
import type { StackLinkStatus, StackStatusSnapshot, SuiteDeviceLoginStart } from "../../shared/types";
import { ReloadIcon } from "./Icons";

interface Props {
  open: boolean;
  onSuiteConnected: () => void;
}

const LABELS: Array<{ key: keyof StackStatusSnapshot["links"]; label: string }> = [
  { key: "suite", label: "Luminara Suite" },
  { key: "ai", label: "Luminara AI" },
  { key: "browser_mesh", label: "Browser Mesh" },
  { key: "lsi", label: "LSI Workspace" },
  { key: "local_ollama", label: "Local Ollama" }
];

function dotClass(link: StackLinkStatus): string {
  if (link.ok) return "stack-dot ready";
  return link.state === "not_configured" || link.state === "offline" ? "stack-dot warn" : "stack-dot";
}

function linkSummary(key: keyof StackStatusSnapshot["links"], link: StackLinkStatus): string {
  if (key === "local_ollama") {
    const lum = link.luminaraModels?.length ?? 0;
    if (!link.ok) return "offline";
    return lum > 0 ? `${lum} luminara` : `${link.models?.length ?? 0} models`;
  }
  return link.state.replaceAll("_", " ");
}

function safeVerifyUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return u.toString();
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return u.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

export function LuminaraStackCard(props: Props): React.JSX.Element {
  const [status, setStatus] = useState<StackStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [device, setDevice] = useState<SuiteDeviceLoginStart | null>(null);
  const [loginStatus, setLoginStatus] = useState("");
  const [polling, setPolling] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const pollGenRef = useRef(0);

  const stopPolling = () => {
    pollGenRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (mountedRef.current) setPolling(false);
  };

  const refresh = async () => {
    if (!mountedRef.current) return;
    setLoading(true);
    setError("");
    try {
      const snap = await window.luminaraShell.getStackStatus();
      if (mountedRef.current) setStatus(snap);
    } catch {
      if (mountedRef.current) setError("Could not reach Luminara Stack services.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    if (props.open) void refresh();
    else stopPolling();
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [props.open]);

  const schedulePoll = (code: string, delayMs: number, gen: number) => {
    timerRef.current = window.setTimeout(async () => {
      if (!mountedRef.current || pollGenRef.current !== gen) return;
      try {
        const res = await window.luminaraShell.pollSuiteDeviceLogin(code);
        if (!mountedRef.current || pollGenRef.current !== gen) return;
        if (res.state === "approved" && res.saved) {
          stopPolling();
          setDevice(null);
          setLoginStatus(`Signed in (${res.apiKeyHint ?? "key saved"}).`);
          props.onSuiteConnected();
          void refresh();
          return;
        }
        if (res.state === "authorization_pending" || res.state === "slow_down") {
          schedulePoll(code, Math.max(2000, (res.interval ?? 5) * 1000), gen);
          return;
        }
        stopPolling();
        setDevice(null);
        setError(res.error || "Luminara Suite sign-in did not complete.");
      } catch {
        if (!mountedRef.current || pollGenRef.current !== gen) return;
        stopPolling();
        setError("Device login check failed.");
      }
    }, delayMs);
  };

  const beginDeviceLogin = async () => {
    stopPolling();
    const gen = pollGenRef.current;
    setError("");
    setLoginStatus("");
    try {
      const started = await window.luminaraShell.startSuiteDeviceLogin();
      if (!mountedRef.current || pollGenRef.current !== gen) return;
      if (!started.ok || !started.deviceCode || !started.userCode) {
        setError(started.error || "Could not start Suite sign-in.");
        return;
      }
      setDevice(started);
      setPolling(true);
      schedulePoll(started.deviceCode, Math.max(2000, started.interval * 1000), gen);
    } catch {
      if (mountedRef.current && pollGenRef.current === gen) {
        setError("Could not start Luminara Suite device login.");
      }
    }
  };

  const aiUnconfigured = status && !status.links.ai.ok;
  const verifyHref = safeVerifyUrl(device?.verificationUriComplete || device?.verificationUri);
  return (
    <div className="studio-card stack-card">
      <div className="stack-card-head">
        <div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>Luminara Ecosystem Stack</div>
          <div style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
            Suite MCP (/api/mcp), LSI (/mcp), Browser Mesh, Local Ollama
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(aiUnconfigured || !status) && !polling && (
            <button type="button" className="btn-ghost" onClick={() => void beginDeviceLogin()}>
              Sign in with Suite
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
            disabled={loading}
            aria-label="Refresh Luminara stack status"
            onClick={() => void refresh()}
          >
            <ReloadIcon size={13} /> Refresh
          </button>
        </div>
      </div>

      {loading && !status && <div className="stack-skeleton" aria-label="Checking stack services" />}

      {error && (
        <div role="alert" style={{ fontSize: 12, color: "var(--status-danger)" }}>
          {error}
        </div>
      )}

      {device?.userCode && (
        <div className="stack-device-box">
          <div style={{ fontSize: 12 }}>Open Luminara Suite and enter code:</div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <span className="mono stack-device-code">{device.userCode}</span>
            <div style={{ display: "flex", gap: 6 }}>
              {verifyHref && (
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 11 }}
                  onClick={() => {
                    void window.luminaraShell.openSuiteVerificationUrl(verifyHref).then((r) => {
                      if (!r.ok && mountedRef.current) setError(r.error || "Could not open Suite login page.");
                    });
                  }}
                >
                  Open Suite Login
                </button>
              )}
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  stopPolling();
                  setDevice(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
          <div style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
            {polling ? "Waiting for approval in Luminara Suite..." : "Paused"}
          </div>
        </div>
      )}

      {loginStatus && (
        <div role="status" style={{ fontSize: 12, color: "var(--accent-brand)" }}>
          {loginStatus}
        </div>
      )}

      {status && (
        <div className="stack-pill-grid">
          {LABELS.map(({ key, label }) => {
            const item = status.links[key];
            if (!item) return null;
            return (
              <div key={key} className="stack-pill" title={item.detail || item.state}>
                <span>{label}</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }} className="mono">
                  <span className={dotClass(item)} />
                  {linkSummary(key, item)}
                </span>
              </div>
            );
          })}
          {status.links.distill && (
            <div className="stack-pill" title={status.links.distill.detail || status.links.distill.state}>
              <span>Code Distill</span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }} className="mono">
                <span className={dotClass(status.links.distill)} />
                {status.links.distill.state}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

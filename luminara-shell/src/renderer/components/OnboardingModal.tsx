import React, { useEffect, useState } from "react";
import type {
  LlmProvider,
  SearchEngine,
  SettingsPublic,
  SettingsUpdate,
  ShieldStatus,
  ThemeMode
} from "../../shared/types";
import { CloseIcon, LuminaraMark, ReloadIcon } from "./Icons";
import { LuminaraStackCard } from "./LuminaraStackCard";

interface OnboardingModalProps {
  open: boolean;
  settings: SettingsPublic;
  shield: ShieldStatus;
  onSave: (patch: SettingsUpdate) => Promise<void>;
  onDetectOllama: (host?: string) => Promise<{ available: boolean; models: string[] }>;
  onClose: () => void;
}

const PROVIDERS: Array<{ id: LlmProvider; label: string; defaultModel: string }> = [
  { id: "ollama", label: "Local Ollama", defaultModel: "" },
  { id: "luminara", label: "Luminara AI", defaultModel: "luminara-code" },
  { id: "openrouter", label: "OpenRouter", defaultModel: "anthropic/claude-3.5-sonnet" },
  { id: "gemini", label: "Google Gemini", defaultModel: "gemini-2.0-flash" },
  { id: "anthropic", label: "Anthropic Claude", defaultModel: "claude-sonnet-4-5" },
  { id: "openai", label: "OpenAI", defaultModel: "gpt-4o-mini" },
  { id: "custom", label: "Custom OpenAI-Compatible", defaultModel: "" }
];

export function OnboardingModal(props: OnboardingModalProps): React.JSX.Element | null {
  const [theme, setTheme] = useState<ThemeMode>(props.settings.theme);
  const [searchEngine, setSearchEngine] = useState<SearchEngine>(props.settings.searchEngine);
  const [provider, setProvider] = useState<LlmProvider>(props.settings.provider);
  const [model, setModel] = useState(props.settings.model);
  const [baseUrl, setBaseUrl] = useState(props.settings.baseUrl);
  const [ollamaHost, setOllamaHost] = useState(props.settings.ollamaHost);
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [resumeSignIns, setResumeSignIns] = useState(props.settings.resumeSignIns);
  const [rememberPages, setRememberPages] = useState(props.settings.rememberPages);
  const [firewallAlwaysOn, setFirewallAlwaysOn] = useState(props.settings.firewallAlwaysOn);
  const [ollamaStatus, setOllamaStatus] = useState<{
    checked: boolean;
    available: boolean;
    models: string[];
  }>({ checked: false, available: false, models: [] });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const refreshOllama = async (hostToProbe?: string) => {
    const res = await props.onDetectOllama(hostToProbe ?? ollamaHost);
    setOllamaStatus({ checked: true, available: res.available, models: res.models });
    if (res.available && res.models.length > 0 && !model && provider === "ollama") {
      setModel(res.models[0]);
    }
  };

  useEffect(() => {
    if (!props.open) return;
    setSaveError("");
    setTheme(props.settings.theme);
    setSearchEngine(props.settings.searchEngine);
    setProvider(props.settings.provider);
    setModel(props.settings.model);
    setBaseUrl(props.settings.baseUrl);
    setOllamaHost(props.settings.ollamaHost);
    setFirewallAlwaysOn(props.settings.firewallAlwaysOn);
    setResumeSignIns(props.settings.resumeSignIns);
    setRememberPages(props.settings.rememberPages);
    setApiKey("");
    setClearApiKey(false);
    void refreshOllama(props.settings.ollamaHost);
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  const handleProviderChange = (next: LlmProvider) => {
    setProvider(next);
    if (next !== "custom") setBaseUrl("");
    if (next === "ollama") {
      setModel(ollamaStatus.models[0] ?? "");
    } else if (next === "custom") {
      setModel("");
    } else {
      setModel(PROVIDERS.find((p) => p.id === next)?.defaultModel ?? "");
    }
  };

  const save = async (patch: SettingsUpdate, closeAfter: boolean) => {
    setSaving(true);
    setSaveError("");
    try {
      await props.onSave(patch);
      if (closeAfter) props.onClose();
    } catch {
      setSaveError("Could not save changes to this profile. Check that its storage is writable, then retry.");
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void save({
        theme,
        searchEngine,
        provider,
        model,
        baseUrl: provider === "custom" ? baseUrl : "",
        ollamaHost,
        apiKey: !clearApiKey && apiKey.trim() ? apiKey.trim() : undefined,
        clearApiKey,
        firewallAlwaysOn,
        resumeSignIns,
        rememberPages,
        onboardingComplete: true
    }, true);
  };

  const showKeySaved = props.settings.hasApiKey && !clearApiKey;

  return (
    <div className="modal-backdrop" onClick={props.onClose} role="dialog" aria-modal="true" aria-label="Setup and preferences">
      <form
        className="modal-card settings-dialog"
        style={{ padding: 22, display: "flex", flexDirection: "column", gap: 16 }}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <LuminaraMark size={30} />
            <div>
              <h2 className="section-heading">Luminara v4 Studio Setup</h2>
              <p style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
                Personalise theme, search, local Ollama or encrypted cloud AI keys.
              </p>
            </div>
          </div>
          <button type="button" className="rail-icon-btn" aria-label="Close setup" onClick={props.onClose}>
            <CloseIcon size={16} />
          </button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field-group">
            <label className="field-label">Appearance</label>
            <select className="field-input" value={theme} onChange={(e) => setTheme(e.target.value as ThemeMode)}>
              <option value="system">System adaptive</option>
              <option value="light">Warm Alabaster (Light)</option>
              <option value="dark">Deep Obsidian (Dark)</option>
            </select>
          </div>
          <div className="field-group">
            <label className="field-label">Default Search Engine</label>
            <select className="field-input" value={searchEngine} onChange={(e) => setSearchEngine(e.target.value as SearchEngine)}>
              <option value="duckduckgo">DuckDuckGo</option>
              <option value="kagi">Kagi</option>
              <option value="brave">Brave Search</option>
              <option value="google">Google</option>
            </select>
          </div>
        </div>

        <div className="studio-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="kicker">AI Model Provider (Encrypted via OS Vault)</span>
            <button type="button" className="btn-ghost" style={{ padding: "4px 8px" }} onClick={() => void refreshOllama()}>
              <ReloadIcon size={12} />
              <span>Scan Ollama</span>
            </button>
          </div>

          <div className="field-group">
            <label className="field-label">Provider</label>
            <select
              className="field-input"
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value as LlmProvider)}
            >
              {PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          {provider === "ollama" ? (
            <>
              <div className="field-group">
                <label className="field-label">Local Ollama Host</label>
                <input className="field-input mono" value={ollamaHost} onChange={(e) => setOllamaHost(e.target.value)} />
              </div>
              {ollamaStatus.available && ollamaStatus.models.length > 0 ? (
                <div className="field-group">
                  <label className="field-label">Detected Local Models</label>
                  <select className="field-input mono" value={model} onChange={(e) => setModel(e.target.value)}>
                    {ollamaStatus.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <p style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                  {ollamaStatus.checked
                    ? "No running Ollama server detected yet. You can still browse & extract pages locally, or pick a cloud provider above."
                    : "Checking local Ollama…"}
                </p>
              )}
            </>
          ) : (
            <>
              <div className="field-group">
                <label className="field-label">Model ID</label>
                <input
                  className="field-input mono"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="e.g. claude-sonnet-4-5 or gemini-2.0-flash"
                />
              </div>
              {provider === "custom" && (
                <div className="field-group">
                  <label className="field-label">Base URL (OpenAI-compatible HTTPS or localhost)</label>
                  <input
                    className="field-input mono"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                  />
                </div>
              )}
              <div className="field-group">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <label className="field-label">
                    API Key{" "}
                    {showKeySaved && (
                      <span className="mono" style={{ color: "var(--accent-brand)" }}>
                        ({props.settings.encryptionAvailable ? "Encrypted" : "Session-only"}: {props.settings.apiKeyHint})
                      </span>
                    )}
                  </label>
                  {showKeySaved && (
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ padding: "2px 8px", fontSize: 11, color: "var(--status-danger)" }}
                      onClick={() => {
                        setClearApiKey(true);
                        setApiKey("");
                      }}
                    >
                      Clear key
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  className="field-input mono"
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    if (e.target.value) setClearApiKey(false);
                  }}
                  placeholder={
                    showKeySaved
                      ? "Leave blank to keep existing key"
                      : props.settings.encryptionAvailable
                        ? "Paste key (encrypted via OS Vault)"
                        : "Paste key (kept in RAM for this session only)"
                  }
                />
                {provider === "luminara" && (
                  <p style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                    Create a key in Luminara Suite under Settings, API keys. Usage counts toward your Suite plan.
                  </p>
                )}
              </div>
            </>
          )}
        </div>

        <LuminaraStackCard
          open={props.open}
          onSuiteConnected={() => {
            setProvider("luminara");
            setModel("luminara-code");
            setBaseUrl("");
            setApiKey("");
            setClearApiKey(false);
          }}
        />

        <label className="studio-card" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, cursor: "pointer" }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Guard all external web mutations</div>
            <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
              Privacy Shield has blocked {props.shield.totalBlocked} trackers this session. Enable this to pause every external POST/PUT/DELETE, not just Bot actions.
            </div>
          </div>
          <input type="checkbox" checked={firewallAlwaysOn} onChange={(e) => setFirewallAlwaysOn(e.target.checked)} />
        </label>

        <label className="studio-card" style={{ display: "flex", alignItems: "center", gap: 12, cursor: "pointer" }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Resume sign-ins for open tabs in each Space</div>
            <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
              {props.settings.encryptionAvailable
                ? "Reopen within seven days to resume eligible sessions encrypted on this device. Sites can still ask you to sign in. Sign out on the site to end a session."
                : "Session restore needs access to your device’s encryption service."}
            </div>
          </div>
          <input type="checkbox" checked={resumeSignIns} disabled={!resumeSignIns && !props.settings.encryptionAvailable}
            onChange={e => setResumeSignIns(e.target.checked)} />
        </label>
        <label><input type="checkbox" checked={rememberPages} disabled={!rememberPages && (!props.settings.encryptionAvailable || props.settings.memoriesLocked)} onChange={e => setRememberPages(e.target.checked)} /> Remember visited pages and excerpts in encrypted Space memory</label>
        {props.settings.memoriesLocked && <p role="status">Saved page memories are locked. Restore access to this profile and restart Luminara to try again.</p>}
        <button type="button" className="btn-ghost" disabled={saving}
          onClick={() => { if (window.confirm("Clear saved page memories from all Spaces?")) void save({ clearMemories: true }, false); }}>
          Clear saved page memories
        </button>
        {saveError && <p role="alert" style={{ color: "var(--status-danger)" }}>{saveError}</p>}
        <div className="settings-footer">
          <button
            type="button"
            className="btn-ghost"
            disabled={saving}
            onClick={() => {
              if (!props.settings.onboardingComplete) {
                void save({ onboardingComplete: true }, true);
              } else {
                props.onClose();
              }
            }}
          >
            {props.settings.onboardingComplete ? "Cancel" : "Skip for now"}
          </button>
          <button type="submit" className="btn-primary" disabled={saving}>
            {saving ? "Saving…" : props.settings.onboardingComplete ? "Save changes" : "Save & Start Browsing"}
          </button>
        </div>
      </form>
    </div>
  );
}

import React, { useRef, useState } from "react";
import {
  parseLedgerSummary,
  parseUnknownsList,
  type ParsedLedgerSummary,
  type ParsedUnknownItem,
  type ReaActionResult,
  type ReaPromptDef
} from "../../shared/rea";
import { copyText } from "../clipboard";
import { CloseIcon, ReloadIcon, SearchIcon } from "./Icons";

export type StudioDrawerTab = "workflows" | "ledger" | "unknowns";

interface ReaStudioDrawerProps {
  tab: StudioDrawerTab;
  connected: boolean;
  supportsResources: boolean;
  prompts: ReaPromptDef[];
  advertisedTools: ReadonlySet<string>;
  onChangeTab: (tab: StudioDrawerTab) => void;
  onClose: () => void;
  onGetPrompt: (name: string, args: Record<string, string>) => Promise<ReaActionResult>;
  onRunTool: (toolName: string, args: Record<string, unknown>) => Promise<string | null>;
  onFocusTool: (toolName: string, args?: Record<string, unknown>) => void;
  onInspectEvidence: (evidenceId: string) => void;
  onReadResource: (uri: string) => Promise<ReaActionResult>;
  onImportBundle: () => Promise<void>;
  onExportBundle: () => Promise<void>;
  onSendToTeam?: (prompt: string) => void;
  onToast?: (msg: string) => void;
}

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);

const clipId = (id: string, max: number) => (id.length > max ? `${id.slice(0, max)}...` : id);

export function ReaStudioDrawer(props: ReaStudioDrawerProps): React.JSX.Element {
  const reqSeq = useRef(0);
  const [selectedPrompt, setSelectedPrompt] = useState(props.prompts[0]?.name ?? "");
  const [promptArgs, setPromptArgs] = useState<Record<string, string>>({});
  const [rendered, setRendered] = useState<{ description?: string; text: string } | null>(null);
  const [confirmSend, setConfirmSend] = useState(false);
  const [guideQuery, setGuideQuery] = useState("");
  const [guideSearched, setGuideSearched] = useState(false);
  const [guideMatches, setGuideMatches] = useState<Array<{ heading: string; guide: string; locator: string }>>([]);
  const [guideText, setGuideText] = useState("");
  const [ledger, setLedger] = useState<ParsedLedgerSummary | null>(null);
  const [loadedRecord, setLoadedRecord] = useState<{ id: string; text: string; truncated?: boolean; redactionCount?: number } | null>(null);
  const [unknownItems, setUnknownItems] = useState<ParsedUnknownItem[]>([]);
  const [unknownTotal, setUnknownTotal] = useState<number | null>(null);
  const [unknownNextOffset, setUnknownNextOffset] = useState<number | null>(null);
  const [unknownsLoaded, setUnknownsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const activePrompt = props.prompts.find((p) => p.name === selectedPrompt) ?? props.prompts[0] ?? null;

  const handleRenderPrompt = async () => {
    if (!activePrompt) return;
    const seq = ++reqSeq.current;
    setBusy(true); setErr(""); setConfirmSend(false);
    try {
      const res = await props.onGetPrompt(activePrompt.name, promptArgs);
      if (reqSeq.current !== seq) return;
      if (res.ok && res.text) setRendered({ description: res.description, text: res.text });
      else setErr(res.error ?? "Could not render guided workflow.");
    } catch (e) { if (reqSeq.current === seq) setErr(e instanceof Error ? e.message : "Could not render guided workflow."); }
    finally { if (reqSeq.current === seq) setBusy(false); }
  };

  const handleSearchGuidance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!guideQuery.trim()) return;
    const seq = ++reqSeq.current;
    setBusy(true); setErr(""); setGuideText("");
    try {
      const raw = await props.onRunTool("search_guidance", { query: guideQuery.trim(), limit: 8 });
      if (reqSeq.current !== seq) return;
      let parsed: Rec | null = null;
      if (raw) { try { parsed = asRec(JSON.parse(raw)); } catch { parsed = null; } }
      const matches = Array.isArray(parsed?.matches) ? parsed.matches : [];
      setGuideMatches(matches.map((m) => {
        const r = asRec(m);
        return { heading: String(r?.heading ?? ""), guide: String(r?.guide ?? ""), locator: String(r?.locator ?? "") };
      }).filter((m) => m.locator));
      setGuideSearched(true);
    } catch (e2) { if (reqSeq.current === seq) setErr(e2 instanceof Error ? e2.message : "Guidance search failed."); }
    finally { if (reqSeq.current === seq) setBusy(false); }
  };

  const handleReadGuide = async (locator: string) => {
    const seq = ++reqSeq.current;
    setBusy(true); setErr("");
    try {
      const raw = await props.onRunTool("read_guidance_section", { locator });
      if (reqSeq.current !== seq) return;
      let parsed: Rec | null = null;
      if (raw) { try { parsed = asRec(JSON.parse(raw)); } catch { parsed = null; } }
      setGuideText(typeof parsed?.content === "string" ? parsed.content : raw ?? "");
    } catch (e) { if (reqSeq.current === seq) setErr(e instanceof Error ? e.message : "Could not read guidance section."); }
    finally { if (reqSeq.current === seq) setBusy(false); }
  };

  const handleRefreshLedger = async (offset = 0) => {
    const seq = ++reqSeq.current;
    setBusy(true); setErr(""); if (offset === 0) setLoadedRecord(null);
    try {
      const raw = await props.onRunTool("get_evidence_bundle", { detail: "summary", limit: 100, ...(offset > 0 ? { offset } : {}) });
      if (reqSeq.current !== seq || !raw) return;
      const next = parseLedgerSummary(raw);
      setLedger((prev) => (offset > 0 && prev
        ? { ...next, records: [...prev.records, ...next.records.filter((r) => !prev.records.some((p) => p.id === r.id))] }
        : next));
    } catch (e) { if (reqSeq.current === seq) setErr(e instanceof Error ? e.message : "Could not load evidence ledger."); }
    finally { if (reqSeq.current === seq) setBusy(false); }
  };

  const handleLoadLedgerRecord = async (id: string) => {
    const seq = ++reqSeq.current;
    setBusy(true); setErr("");
    try {
      const res = await props.onReadResource(`rea://evidence/${encodeURIComponent(id)}`);
      if (reqSeq.current !== seq) return;
      if (res.ok && res.text !== undefined) {
        setLoadedRecord({ id, text: res.text, truncated: res.truncated, redactionCount: res.redactionCount });
      } else {
        setErr(res.error ?? "Could not read retained Evidence resource.");
      }
    } catch (e) { if (reqSeq.current === seq) setErr(e instanceof Error ? e.message : "Could not read retained Evidence resource."); }
    finally { if (reqSeq.current === seq) setBusy(false); }
  };

  const handleRefreshUnknowns = async (offset = 0) => {
    const seq = ++reqSeq.current;
    setBusy(true); setErr("");
    try {
      const raw = await props.onRunTool("list_unknowns", { limit: 100, ...(offset > 0 ? { offset } : {}) });
      if (reqSeq.current !== seq || !raw) return;
      const parsed = parseUnknownsList(raw);
      setUnknownItems((prev) => (offset > 0
        ? [...prev, ...parsed.items.filter((u) => !u.id || !prev.some((p) => p.id === u.id))]
        : parsed.items));
      setUnknownTotal(parsed.total);
      setUnknownNextOffset(parsed.nextOffset);
      setUnknownsLoaded(true);
    } catch (e) { if (reqSeq.current === seq) setErr(e instanceof Error ? e.message : "Could not load residual unknowns."); }
    finally { if (reqSeq.current === seq) setBusy(false); }
  };

  return (
    <section className="studio-card rea-policy-drawer" aria-label="REA investigation studio">
      <div className="rea-header">
        <div className="rea-subtabs" role="tablist" aria-label="Studio panel">
          <button type="button" role="tab" aria-selected={props.tab === "workflows"} className={`rea-cat-pill ${props.tab === "workflows" ? "active" : ""}`} onClick={() => props.onChangeTab("workflows")}>
            Workflows ({props.prompts.length})
          </button>
          <button type="button" role="tab" aria-selected={props.tab === "ledger"} className={`rea-cat-pill ${props.tab === "ledger" ? "active" : ""}`} onClick={() => props.onChangeTab("ledger")}>
            Evidence Ledger
          </button>
          <button type="button" role="tab" aria-selected={props.tab === "unknowns"} className={`rea-cat-pill ${props.tab === "unknowns" ? "active" : ""}`} onClick={() => props.onChangeTab("unknowns")}>
            Unknowns
          </button>
        </div>
        <button type="button" className="rail-icon-btn" aria-label="Close studio panel" onClick={props.onClose}>
          <CloseIcon size={15} />
        </button>
      </div>

      {!props.connected && (
        <p className="rea-muted-note">Connect REA above to access guided workflows, the session Evidence ledger, and residual unknowns.</p>
      )}
      {err && <div className="rea-error-box">{err}</div>}

      {props.connected && props.tab === "workflows" && (
        <div className="rea-policy-grid" role="tabpanel" aria-label="Workflows">
          <div className="rea-policy-block">
            <span className="kicker">Guided MCP Prompts</span>
            {props.prompts.length === 0 ? (
              <p className="rea-muted-note">This REA server did not advertise guided prompts.</p>
            ) : (
              <>
                <select className="field-input" aria-label="Choose guided workflow" value={activePrompt?.name ?? ""} onChange={(e) => { setSelectedPrompt(e.target.value); setPromptArgs({}); setRendered(null); }}>
                  {props.prompts.map((p) => (
                    <option key={p.name} value={p.name}>{p.title || p.name}</option>
                  ))}
                </select>
                {activePrompt?.description && <p className="rea-field-help">{activePrompt.description}</p>}
                {activePrompt && (
                  <div className="rea-fields-grid">
                    {activePrompt.arguments.map((arg) => (
                      <label key={arg.name} className="rea-field">
                        <span className="rea-field-label mono">
                          {arg.name}{arg.required && <span className="rea-req">*</span>}
                        </span>
                        <input
                          className="field-input"
                          required={arg.required}
                          aria-required={arg.required || undefined}
                          value={promptArgs[arg.name] ?? ""}
                          placeholder={arg.description?.slice(0, 80) ?? ""}
                          onChange={(e) => setPromptArgs((prev) => ({ ...prev, [arg.name]: e.target.value }))}
                        />
                      </label>
                    ))}
                  </div>
                )}
                <div className="rea-header-actions">
                  <button type="button" className="btn-primary" disabled={busy || !activePrompt} onClick={() => void handleRenderPrompt()}>
                    {busy ? "Rendering..." : "Render workflow"}
                  </button>
                  {rendered && props.onSendToTeam && !confirmSend && (
                    <button type="button" className="btn-ghost" onClick={() => setConfirmSend(true)}>Send to Team</button>
                  )}
                </div>
                {rendered && confirmSend && props.onSendToTeam && (
                  <div className="rea-confirm-box">
                    <p className="rea-muted-note">Sends this rendered REA workflow prompt to your Team AI drawer in read-only plan mode.</p>
                    <div className="rea-header-actions">
                      <button type="button" className="btn-primary" onClick={() => { setConfirmSend(false); props.onSendToTeam!(rendered.text.slice(0, 6000)); }}>Confirm send</button>
                      <button type="button" className="btn-ghost" onClick={() => setConfirmSend(false)}>Cancel</button>
                    </div>
                  </div>
                )}
                {rendered && <pre className="rea-pre mono">{rendered.text.slice(0, 12_000)}</pre>}
              </>
            )}
          </div>

          {props.advertisedTools.has("search_guidance") && (
            <div className="rea-policy-block">
              <span className="kicker">Offline Guidance Search</span>
              <form className="rea-input-row" onSubmit={(e) => void handleSearchGuidance(e)}>
                <div className="rea-search-wrap" style={{ flex: 1 }}>
                  <SearchIcon size={13} color="var(--ink-muted)" />
                  <input className="field-input rea-search-input" aria-label="Search REA guidance" placeholder="e.g. source map, ghidra, agentenv" value={guideQuery} onChange={(e) => setGuideQuery(e.target.value)} />
                </div>
                <button type="submit" className="btn-ghost" disabled={busy || !guideQuery.trim()}>Search</button>
              </form>
              {guideMatches.length > 0 ? (
                <div className="rea-script-list">
                  {guideMatches.map((m) => (
                    <button key={m.locator} type="button" className="rea-tool-item" disabled={busy} onClick={() => void handleReadGuide(m.locator)}>
                      <span className="rea-tool-item-name">{m.heading}</span>
                      <span className="mono rea-type-tag">{m.guide}</span>
                    </button>
                  ))}
                </div>
              ) : guideSearched ? (
                <p className="rea-muted-note">No guidance sections matched that query.</p>
              ) : null}
              {guideText && <pre className="rea-pre mono">{guideText.slice(0, 16_000)}</pre>}
            </div>
          )}
        </div>
      )}

      {props.connected && props.tab === "ledger" && (
        <div className="rea-policy-block" role="tabpanel" aria-label="Evidence Ledger">
          <div className="rea-header-actions">
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleRefreshLedger(0)}>
              <ReloadIcon size={13} />
              <span>{busy ? "Loading..." : "Load session ledger"}</span>
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => void props.onImportBundle()}>Import bundle</button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => void props.onExportBundle()}>Export bundle</button>
            {ledger && (
              <span className="pill mono">
                {ledger.total} records · {ledger.links} links{ledger.unknownRevisions > 0 ? ` · ${ledger.unknownRevisions} unknown rev` : ""}
              </span>
            )}
          </div>
          {!ledger ? (
            <p className="rea-muted-note">Click Load session ledger to list retained records in this Space.</p>
          ) : ledger.records.length === 0 ? (
            <p className="rea-muted-note">No retained records in this session yet (0 returned).</p>
          ) : (
            <div className="lens-table-wrap" style={{ maxHeight: 280 }}>
              <table className="lens-table rea-mini-table">
                <thead><tr><th>Operation</th><th>Subject</th><th>Confidence</th><th>Evidence ID</th><th>Actions</th></tr></thead>
                <tbody>
                  {ledger.records.map((r) => (
                    <tr key={r.id}>
                      <td className="mono">{r.operation}</td>
                      <td className="mono">{r.subject.slice(0, 32)}</td>
                      <td className="mono">{r.confidence ?? "-"}{r.limitationCount > 0 ? ` (${r.limitationCount} lim)` : ""}</td>
                      <td className="mono" title={r.id}>{clipId(r.id, 18)}</td>
                      <td>
                        <div className="rea-header-actions">
                          <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onInspectEvidence(r.id)}>Inspect</button>
                          {props.supportsResources && (
                            <button type="button" className="btn-ghost rea-preset-btn" disabled={busy} onClick={() => void handleLoadLedgerRecord(r.id)}>
                              Load full
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {ledger && ledger.nextOffset !== null && (
            <div className="rea-header-actions">
              <span className="rea-field-help">Showing {ledger.records.length} of {ledger.total} records.</span>
              <button type="button" className="btn-ghost rea-preset-btn" disabled={busy} onClick={() => void handleRefreshLedger(ledger.nextOffset!)}>Load more</button>
            </div>
          )}
          {loadedRecord && (
            <div className="rea-confirm-box" aria-label="Loaded ledger record">
              <div className="rea-header">
                <div className="rea-meta-pills">
                  <strong className="mono">{clipId(loadedRecord.id, 26)}</strong>
                  <span className="pill mono">{loadedRecord.text.length.toLocaleString()} chars</span>
                  {(loadedRecord.redactionCount ?? 0) > 0 && <span className="pill rea-pill-ok">{loadedRecord.redactionCount} redacted</span>}
                  {loadedRecord.truncated && <span className="pill rea-pill-warn">Truncated</span>}
                  {loadedRecord.text.length > 24_000 && <span className="pill rea-pill-warn">Preview clipped (24,000 chars)</span>}
                </div>
                <div className="rea-header-actions">
                  <button type="button" className="btn-ghost rea-preset-btn" onClick={() => void copyText(loadedRecord.text).then((ok) => props.onToast?.(ok ? "Copied record." : "Copy failed."))}>Copy</button>
                  <button type="button" className="btn-ghost rea-preset-btn" onClick={() => props.onInspectEvidence(loadedRecord.id)}>Inspect view</button>
                  <button type="button" className="rail-icon-btn" aria-label="Close loaded record" onClick={() => setLoadedRecord(null)}><CloseIcon size={13} /></button>
                </div>
              </div>
              <pre className="rea-pre mono">{loadedRecord.text.slice(0, 24_000)}</pre>
            </div>
          )}
        </div>
      )}

      {props.connected && props.tab === "unknowns" && (
        <div className="rea-policy-block" role="tabpanel" aria-label="Unknowns">
          <div className="rea-header-actions">
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleRefreshUnknowns(0)}>
              <ReloadIcon size={13} />
              <span>{busy ? "Loading..." : "Refresh unknowns"}</span>
            </button>
            {props.advertisedTools.has("record_unknown") && (
              <button type="button" className="btn-ghost" onClick={() => { props.onClose(); props.onFocusTool("record_unknown"); }}>Record unknown</button>
            )}
            {props.advertisedTools.has("verify_unknown_resolution") && (
              <button type="button" className="btn-ghost" onClick={() => { props.onClose(); props.onFocusTool("verify_unknown_resolution"); }}>Verify resolution</button>
            )}
            {unknownTotal !== null && <span className="pill mono">{unknownTotal} total</span>}
          </div>
          {unknownItems.length === 0 ? (
            <p className="rea-muted-note">{unknownsLoaded ? "No residual unknowns reported in this session (0 returned)." : "Click Refresh unknowns to inspect the current session ledger."}</p>
          ) : (
            <div className="lens-table-wrap" style={{ maxHeight: 280 }}>
              <table className="lens-table rea-mini-table">
                <thead><tr><th>Status</th><th>Severity</th><th>Domain</th><th>Question</th><th>Probes</th></tr></thead>
                <tbody>
                  {unknownItems.map((u, i) => (
                    <tr key={u.id || i}>
                      <td className="mono">{u.status}{u.revision ? ` r${u.revision}` : ""}</td>
                      <td className="mono">{u.severity ?? "-"}</td>
                      <td className="mono">{u.domain ?? "-"}</td>
                      <td>{u.question}</td>
                      <td>
                        <div className="rea-header-actions">
                          {u.probes.length === 0 ? (
                            <span className="mono rea-muted-inline">{u.id.slice(0, 12) || "-"}</span>
                          ) : u.probes.slice(0, 2).map((pr, pi) => (
                            <button key={`${pr.operation}-${pi}`} type="button" className="rea-cat-pill mono" title={pr.rationale} onClick={() => { props.onClose(); props.onFocusTool(pr.operation); }}>
                              {pr.operation}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {unknownNextOffset !== null && (
            <div className="rea-header-actions">
              <span className="rea-field-help">Showing {unknownItems.length} of {unknownTotal ?? unknownItems.length} unknowns.</span>
              <button type="button" className="btn-ghost rea-preset-btn" disabled={busy} onClick={() => void handleRefreshUnknowns(unknownNextOffset)}>Load more</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

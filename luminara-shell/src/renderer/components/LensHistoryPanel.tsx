import { useEffect, useRef, useState } from "react";
import type { LiveLensTable } from "../../shared/types";
import { priceSignals } from "../lens-report";
import { triggerDownload } from "../download";
import { lensReport } from "../lens-report";

interface Props {
  spaceId: string;
  table: LiveLensTable | null;
  baseline: LiveLensTable | null;
  select: (table: LiveLensTable | null) => void;
  refresh: () => void;
  loading: boolean;
}

export function LensHistoryPanel({ spaceId, table, baseline, select, refresh, loading }: Props) {
  const [history, setHistory] = useState<LiveLensTable[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [watch, setWatch] = useState(false);
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [removing, setRemoving] = useState<number | null>(null);
  const last = useRef(new Map<string, string>());
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    let disposed = false;
    window.luminaraShell.lensHistory(spaceId, "list").then(tables => {
      if (!disposed) setHistory(tables);
    }).catch(() => {
      if (!disposed) setError("Saved history is locked or unreadable.");
    }).finally(() => { if (!disposed) setBusy(false); });
    return () => { disposed = true; };
  }, [spaceId]);

  async function update(action: "save" | "delete", timestamp: number) {
    setBusy(true);
    setError("");
    try {
      const tables = await window.luminaraShell.lensHistory(spaceId, action, timestamp);
      setHistory(tables);
      if (baseline?.saved && !tables.some(t => t.generatedAt === baseline.generatedAt)) select(null);
      setRemoving(null);
    } catch {
      setError("Could not update history. Check local encryption and storage, then refresh and retry.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    setWatch(false);
    last.current.clear();
    setConfirmed([]);
  }, [baseline]);

  useEffect(() => {
    if (!watch || !baseline || !table) {
      last.current.clear();
      setConfirmed([]);
      return;
    }
    const signals = priceSignals(table, baseline);
    setConfirmed(table.rows.filter(row => signals.has(row.tabId) &&
      last.current.get(row.tabId) === signals.get(row.tabId)).map(row => row.title));
    last.current = signals;
  }, [watch, baseline, table]);

  useEffect(() => {
    if (!watch || !baseline || loading || !table) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshRef.current();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [watch, baseline, loading, table]);

  const eligible = table?.rows.filter(row => row.captured && /^https?:\/\//i.test(row.url)).length ?? 0;
  const saved = history.some(t => t.generatedAt === table?.generatedAt);
  return (
    <section className="studio-card" aria-label="Research history">
      <div style={{display:"flex", alignItems:"center", gap:10, flexWrap:"wrap"}}>
        <div style={{flex:"1 1 240px"}}>
          <strong>Research history · {history.length}/10</strong>
          <div style={{fontSize:13, color:"var(--ink-secondary)", marginTop:4}}>
            Saves web readings and full URLs encrypted on this device. Keeps the latest 10 in this Space.
          </div>
        </div>
        <button className="btn-ghost" disabled={busy || loading || !eligible || saved}
          onClick={() => table && update("save", table.generatedAt)}>
          {saved ? "Saved" : "Save snapshot"}
        </button>
        <button className="btn-ghost" aria-pressed={watch} disabled={!baseline || (!watch && !table)}
          title="Pin or select a baseline first. Checks open tabs without reloading."
          onClick={() => setWatch(!watch)}>{watch ? "Stop watching" : "Watch prices"}</button>
      </div>
      {watch && <p role="status" style={{marginTop:10}}>
        {!table ? "Paused until refresh succeeds." : confirmed.length
          ? "Price change seen twice on " + confirmed.join(", ")
          : "Checking every 30 seconds in Live Lens. Only single prices with matching units qualify. Pages are not reloaded."}
      </p>}
      {error && <p role="alert">{error}</p>}
      {history.length > 0 && <details style={{marginTop:12}}>
        <summary style={{cursor:"pointer"}}>Review saved snapshots</summary>
        {history.map(item => <div key={item.generatedAt} style={{paddingTop:10, borderTop:"1px solid var(--hairline)"}}>
          <div style={{display:"flex", alignItems:"center", gap:8, flexWrap:"wrap"}}>
            <span style={{flex:1}}>{new Date(item.generatedAt).toLocaleString()} · {item.rows.length} pages</span>
            <button className="btn-ghost" disabled={busy} onClick={() => select(item)}>Use as baseline</button>
            <button className="btn-ghost" title="Includes full URLs" onClick={() =>
              triggerDownload("lens-" + item.generatedAt + ".json", JSON.stringify(lensReport(item, null), null, 2), "application/json")
            }>Export JSON</button>
            {removing === item.generatedAt
              ? <><button className="btn-ghost" disabled={busy} onClick={() => update("delete", item.generatedAt)}>Confirm delete</button>
                  <button className="btn-ghost" onClick={() => setRemoving(null)}>Cancel</button></>
              : <button className="btn-ghost" onClick={() => setRemoving(item.generatedAt)}>Delete</button>}
          </div>
          <details style={{fontSize:13, overflowWrap:"anywhere", margin:"6px 0 12px"}}>
            <summary style={{cursor:"pointer"}}>View readings</summary>
            {item.rows.map(row => <p key={row.tabId} style={{marginTop:6}}>
              <strong>{row.title}</strong> · {row.priceOrMetric} · {row.ratingOrSignal}<br />{row.url}
            </p>)}
          </details>
        </div>)}
      </details>}
    </section>
  );
}

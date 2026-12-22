import { RemyScreen } from "./RemyScreen";
import { describe } from "../../shared/remy-actions";
import { useEffect, useRef, useState } from "react";
import { localChoice, mergeRemyTrail, type Observation, type RemyRequest, type RemyTrailNote, type Suggestion, type Surface } from "../../shared/remy";
import type { BotMode, SettingsPublic, TabRecord } from "../../shared/types";
import { destination } from "../../shared/council";
import { triggerDownload } from "../download";
import "../styles/remy.css";

interface Props { space:string; active:TabRecord|null; settings:SettingsPublic; draft:string; mode:BotMode }
export function RemyPanel({space,active,settings,draft,mode}:Props) {
  const [surface, change] = useState<Surface>("browser");
  const [windows, list] = useState<{id:string;label:string}[]>([]);
  const [target, select] = useState("");
  const [view, show] = useState<Observation>();
  const [goal, ask] = useState(draft.slice(0,800));
  const [plan, propose] = useState<Suggestion>();
  const [message, report] = useState("");
  const [steps,limit]=useState(4);
  const [running,run]=useState(false);
  const [busy, pending] = useState(false);
  const [notes, record] = useState<RemyTrailNote[]>([]);
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const sequence = useRef(0);
  const endpoint = destination(settings);
  const cancel = () => {
    sequence.current++;
    void window.luminaraShell.remy(space,{op:"stop"}).catch(() => {});
  };
  const reset = () => {
    cancel(); pending(false); show(undefined); propose(undefined); report("");
  };
  useEffect(() => cancel,[space]);
  useEffect(() => {
    if (!view) return;
    const timer = setTimeout(() => { reset(); report("Preview expired. Inspect again."); },Math.max(0,view.expires-Date.now()));
    return () => clearTimeout(timer);
  }, [view]);
  const add = (action:string,result:string) => {
    if (view) record(old => [...old.slice(-29),{at:new Date().toISOString(), surface, title:view.title, action,result}]);
  };
  const selected = plan?.gesture ? {action:"Desktop",label:describe(plan.gesture)} : plan?.point ? { action:"Click", label:plan.point.join(", ") } :
    plan && plan.index >= 0 ? view?.choices[plan.index] : undefined;

  async function request(req:RemyRequest) {
    const seq = ++sequence.current;
    run(req.op==="research"); pending(true);
    report("");
    propose(undefined);
    if (req.op === "observe" || req.op === "windows" || req.op==="desktop") show(undefined);
    try {
      const r = await window.luminaraShell.remy(space,req);
      if (seq !== sequence.current) return;
      if (r.windows) {
        list(r.windows); select("");
        if (!r.windows.length) report("No supported desktop windows are open.");
      }
      if(req.op==="research"){
        show(undefined);
        for(const step of r.history||[]) add("Autonomous navigation",step);
      }
      if(req.op==="gesture"){
        show(undefined);
        add(req.gesture.kind==="type"?"Type literal text":describe(req.gesture),r.result||r.error||"Unconfirmed");
      }
      if (r.view) show(r.view);
      if (r.suggestion) propose(r.suggestion);
      if (req.op === "approve" && selected) {
        show(undefined);
        add(selected.action+" · "+selected.label,r.result || r.error || "Unconfirmed");
      }
      report(r.result || r.error || "");
    } catch {
      if (seq === sequence.current) { show(undefined); report("Connection lost. Check the target before retrying."); }
    } finally { if (seq === sequence.current) pending(false); }
  }
  const inspect = () => request({op:"observe",surface,target:surface==="browser" ? active?.id || "" : target});
  const matched = view ? localChoice(goal,view.choices) : -1;
  return <section className="remy-panel" aria-label="Remy controls">
    <header><strong>Remy · Research controls</strong>
      <button className="btn-danger" onClick={() => { reset(); list([]); select(""); report("Stopped. Check any step already sent."); }}>Stop</button>
    </header>
    <div className="segmented">
      {(["browser","desktop","windows","machine"] as const).map(s => <button key={s}
        className={surface===s?"active":""} aria-pressed={surface===s} onClick={() => {
          reset(); change(s); list([]); select("");
        }}>{s==="browser"?"Browser":s==="desktop"?"Desktop":s==="windows"?"Windows":"Machine"}</button>)}
    </div>
    {surface==="browser" && <div>{active ? active.title || active.url : "Open a web tab to begin."}</div>}
    {(surface==="windows" || surface==="desktop") && <>
      <div>Choose one application. Desktop windows are outside Spaces. {surface==="windows"?"Inspection reads visible Windows accessibility labels.":"Inspection captures the selected window, including private content. Avoid sign-in and sensitive apps. Requires Windows, macOS with Quartz or Linux X11."}</div>
      <button className="pill" disabled={busy} onClick={() => request(surface==="windows"?{op:"windows"}:{op:"desktop"})}>List windows</button>
      {!!windows.length && <select aria-label="Target window" disabled={busy} value={target} onChange={e => {reset();select(e.target.value);}}>
        <option value="">Choose a window</option>
        {windows.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
      </select>}
    </>}
    {surface==="machine" && <div>Start a disposable Machine in this Space first. Inspection stops Pi and displays the guest screen here.</div>}
    <button className="pill" disabled={busy || (surface==="browser" && !active) || ((surface==="windows"||surface==="desktop") && !target)}
      onClick={inspect}>{view?"Refresh preview":"Inspect locally"}</button>
    {busy && <div role="status">{running?"Research in progress · Stop to take over":"Working on one step…"}</div>}
    {message && <div role="status">{message}</div>}
    {view && <>
      <strong>{view.title}</strong>
      {view.image && <RemyScreen key={view.id} image={view.image} plan={plan} propose={propose} busy={busy}/>}
      {view.text && <details><summary>Read captured text</summary><p>{view.text}</p>
        <button className="pill" onClick={() => {
          const quote = window.getSelection()?.toString().trim() || "";
          if (!quote || quote.length > 600 || !view.text.includes(quote))
            return report("Select up to 600 characters in the captured text first.");
          if (notes.some(n => n.action === "Excerpt" && n.title === view.title && n.surface === surface && n.result === quote))
            return report("Already in the trail.");
          add("Excerpt",quote);
          report("Excerpt saved in this panel.");
        }}>Keep selected excerpt</button></details>}
      <textarea aria-label="Research goal" placeholder="What should Remy look for?" rows={3} disabled={busy} value={goal}
        maxLength={800} onChange={e => { ask(e.target.value); propose(undefined); }}/>
      <details><summary>{view.choices.length} controls · choose offline</summary>
        <div className="remy-controls">{view.choices.map((choice,index) =>
          <button key={index} disabled={busy} onClick={() => propose({index,reason:"Selected locally"})}>
            {index+1}. {choice.action} · {choice.label}</button>)}</div>
      </details>
      {matched>=0 && <button className="pill" disabled={busy} onClick={() => propose({index:matched, reason:"Local keyword match"})}>Suggest offline</button>}
      <div>Ask sends this goal, title, controls and {view.image?"window image":"captured text"} to {endpoint || "an unconfigured provider"} ({settings.model || "default model"}). Check for private data first.</div>
      <button className="btn-primary" disabled={busy || !goal.trim() || !endpoint || (!!view.image && settings.provider!=="ollama")}
        onClick={() => request({op:"suggest",id:view.id,goal,destination:endpoint})}>Ask Remy for one step</button>
      {view.image && <small>Vision needs a local Ollama vision model. No image goes to a remote provider.</small>}
      {mode==="execute" && <details className="remy-run"><summary>Autonomous research</summary>
        <p>Allow scrolling, heading navigation and opening native disclosures on this target. Each new preview goes to local Ollama. Other actions pause for review. Two minutes maximum.</p>
        <label>Step limit <select disabled={busy} value={steps} onChange={e=>limit(Number(e.target.value))}>
          {[2,4,6,8].map(n=><option key={n}>{n}</option>)}</select></label>
        {settings.provider!=="ollama"?<p>Select local Ollama in AI Setup to run.</p>:
          <button className="btn-primary" disabled={busy||!goal.trim()||!endpoint}
            onClick={()=>request({op:"research",id:view.id,goal,destination:endpoint,steps})}>Approve up to {steps} steps</button>}
      </details>}
      {plan && <div className="remy-review">
        <strong>Review · {selected ? selected.action+" · "+selected.label : "No action"}</strong>
        <p>{plan.reason}</p>
        {selected && (mode === "plan" ? <div>Plan only. Choose Execute to approve this step.</div> :
          <button className="btn-primary" disabled={busy} onClick={() => request(plan.gesture?{op:"gesture",id:view.id,gesture:plan.gesture}:{op:"approve",id:view.id,index:plan.index})}>Approve once</button>)}
        <button className="pill" disabled={busy} onClick={() => add(goal,plan.reason)}>Keep note</button>
        <button className="pill" disabled={busy} onClick={() => propose(undefined)}>Dismiss</button>
      </div>}
    </>}
    <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        if (file.size > 512 * 1024) throw new Error("Trail file is too large.");
        const text = await file.text();
        const { notes: next, added } = mergeRemyTrail(text, notesRef.current);
        record(next);
        report(`Imported ${added} trail note(s) (${next.length} in panel).`);
      } catch (err) {
        report(err instanceof Error ? err.message : "Could not read trail file.");
      }
    }} />
    <details open={notes.length > 0}><summary>Research trail · {notes.length}</summary>
      {notes.map((n,i) => <p key={i}>{n.surface} · {n.title} · {n.action} · {n.result}</p>)}
      <button className="pill" onClick={() => fileRef.current?.click()}>Import JSON</button>
      {!!notes.length && <>
        <button className="pill" onClick={() => triggerDownload("remy-research.json",JSON.stringify({schema:"luminara.remy/v1",notes},null,2),"application/json")}>Export JSON</button>
        <button className="pill" onClick={() => record([])}>Clear trail</button>
      </>}
    </details>
    <small>Each preview lasts two minutes. Closing this panel clears notes and pending steps. Export before leaving. Files may contain sensitive labels.</small>
  </section>;
}

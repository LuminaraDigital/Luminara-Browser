import React, { useEffect, useState } from "react";
import type { PiStatus } from "../../shared/pi-desktop";
import "../styles/pi-desktop.css";

import type { PiCheckpoint } from "../../shared/machine";
interface Props { persistent: boolean; memory: PiCheckpoint[]; session: number; attached: boolean; draft: string; clearDraft: () => void }

export function PiPanel({ persistent, memory, session, attached, draft, clearDraft }: Props): React.JSX.Element {
  const [resume, setResume] = useState<number>();
  const [task, setTask] = useState(draft);
  const [state, setState] = useState<PiStatus>({ session, running: false, history: [], message: "" });
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!state.running) return;
    const start = Date.now();
    const tick = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(tick);
  }, [state.running]);
  const stop = () => { void window.luminaraShell.machinePi({ session }).catch(() => undefined); };
  useEffect(() => {
    if (draft) { setResume(undefined); setTask(draft); clearDraft(); }
  }, [draft]);
  useEffect(() => {
    const off = window.luminaraShell.onMachinePi(status => {
      if (status.session === session) setState(status);
    });
    const hide = () => { if (document.hidden) stop(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") stop(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("keydown", escape);
    return () => {
      off(); stop();
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("keydown", escape);
    };
  }, [session]);
  const run = () => {
    if (!task.trim() || state.running) return;
    setElapsed(0);
    setState({ session, running: true, history: [], message: "Starting…" });
    void window.luminaraShell.machinePi({ session, resume, task: task.trim() }).catch(() =>
      setState({ session, running: false, history: [], message: "Could not start. Check the current machine." }));
  };
  return <section className="pi-desk" aria-label="Pi desktop control" data-active={state.running}>
    <form onSubmit={e => { e.preventDefault(); run(); }}>
      <strong>Pi</strong>
      <input aria-label="Task for Pi" placeholder="When the desktop is ready, ask Pi to use an app…" maxLength={600}
        value={task} disabled={state.running} onChange={e => { setResume(undefined); setTask(e.target.value); }} />
      {state.running ? <button type="button" className="btn-danger" onClick={stop}>Stop Pi</button>
        : <button className="btn-primary" type="submit" disabled={!task.trim()}>{resume ? "Resume with Pi" : "Run with Pi"}</button>}
    </form>
    <div className="pi-meta">
      <span>Local vision · Task and guest screen go to Ollama</span>
      {persistent && !state.running && <>
        {!!memory.length && <select aria-label="Previous Pi tasks" value={resume ?? ""} onChange={e => {
          const item = memory.find(t => t.at === Number(e.target.value));
          setResume(item?.at); setTask(item?.task ?? "");
        }}>
          <option value="">Previous tasks</option>
          {memory.map(t => <option key={t.at} value={t.at}>{t.file ?? t.task.slice(0,45)} · {t.result.slice(0,60)}</option>)}
        </select>}
        <button type="button" onClick={() => { setResume(undefined); setTask("Save Writer copy"); }}>Save Writer copy</button>
      </>}
      {!state.running && [attached ? "Open my file" : "Open files", "Open Writer", "Describe the screen"].map(text =>
        <button key={text} type="button" onClick={() => { setResume(undefined); setTask(text); }}>{text}</button>)}
      {state.running && <span>{elapsed}s · Esc or click the desktop to take over</span>}
    </div>
    {state.message && <div className="pi-report" role="status">
      {state.history.length > 0 && <span>{state.history.slice(-3).join(" → ")} · </span>}{state.message}
    </div>}
  </section>;
}

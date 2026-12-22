import { PiPanel } from "./PiPanel";
import React, { useEffect, useRef, useState } from "react";
import {
  formatBytes, formatLeft,
  type MachineAction, type MachineFrame, type MachineInput, type MachineReceipt, type MachineState
} from "../../shared/machine";

const LOW_MS = 5 * 60_000;
const INSTALL = navigator.userAgent.includes("Windows") ? "winget install SoftwareFreedomConservancy.QEMU"
  : navigator.userAgent.includes("Mac") ? "brew install qemu" : "sudo apt install qemu-system-x86 qemu-utils";
const plain = (error: unknown) => (error instanceof Error ? error.message : "That did not work. Try again.")
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function paint(canvas: HTMLCanvasElement, { width, height, rgb }: MachineFrame): void {
  if (canvas.width !== width || canvas.height !== height || !canvas.style.width) {
    canvas.style.width = `min(100%, ${100 * width / height}cqh)`;
  }
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const picture = new ImageData(width, height), out = picture.data;
  for (let from = 0, to = 0; from < rgb.length; from += 3, to += 4) {
    out[to] = rgb[from]; out[to + 1] = rgb[from + 1]; out[to + 2] = rgb[from + 2]; out[to + 3] = 255;
  }
  canvas.getContext("2d")?.putImageData(picture, 0, 0);
}

/** The live picture. Keys reach the machine only while this element has focus. */
function Screen({ label }: { label: string }): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  const held = useRef(new Set<string>());
  const move = useRef<MachineInput | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [focused, setFocused] = useState(false);
  const [inputError, setInputError] = useState("");
  const [stalled, setStalled] = useState(false);
  const wake = useRef(() => undefined as void);
  const send = (...inputs: MachineInput[]) => {
    void window.luminaraShell.machineInput(inputs).then(() => setInputError(""), error => setInputError(plain(error)));
    wake.current();
  };

  useEffect(() => {
    let live = true, last = "", wait = 16, misses = 0;
    void (async () => {
      while (live) {
        try {
          const frame = document.hidden ? null : await window.luminaraShell.machineFrame(last);
          if (live && misses) { misses = 0; setStalled(false); }
          if (frame && live && canvas.current) {
            paint(canvas.current, frame);
            last = frame.id;
            setDrawn(true);
          }
          // Quick while something moves or the user acts, then easing off to save power.
          wait = frame ? 16 : Math.min(150, wait * 1.5);
        } catch { wait = 600; if (live && ++misses >= 3) setStalled(true); }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, wait);
          wake.current = () => { if (wait > 16 && wait <= 150) { wait = 16; clearTimeout(timer); resolve(); } };
        });
      }
    })();
    return () => { live = false; move.current = null; releaseKeys(); };
  }, []);

  const releaseKeys = () => {
    if (held.current.size) send(...[...held.current].map(code => ({ type: "key" as const, code, down: false })));
    held.current.clear();
  };
  const keyCode = (event: React.KeyboardEvent) => {
    if (event.code && event.code !== "Unidentified") return event.code;
    if (/^[a-z]$/i.test(event.key)) return "Key" + event.key.toUpperCase();
    if (/^[0-9]$/.test(event.key)) return "Digit" + event.key;
    return event.key === " " ? "Space" : event.key;
  };
  const at = (event: React.PointerEvent): MachineInput => {
    const box = event.currentTarget.getBoundingClientRect();
    return { type: "move", x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
  };

  return (
    <div className="machine-screen">
      <div className="machine-viewport">
      <canvas
        ref={canvas} width={1024} height={768} tabIndex={0} role="application" data-drawn={drawn}
        aria-label={`${label}. Keys go to the machine. Press Control and Alt together to leave.`}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); releaseKeys(); }}
        onPointerMove={event => {
          const queued = move.current !== null;
          move.current = at(event);
          if (!queued) requestAnimationFrame(() => { if (move.current) send(move.current); move.current = null; });
        }}
        onPointerDown={event => {
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          send(at(event), { type: "button", button: event.button as 0 | 1 | 2, down: true });
        }}
        onPointerUp={event => send(at(event), { type: "button", button: event.button as 0 | 1 | 2, down: false })}
        onWheel={event => send({ type: "wheel", up: event.deltaY < 0 })}
        onContextMenu={event => event.preventDefault()}
        onKeyDown={event => {
          event.preventDefault();
          if (event.ctrlKey && event.altKey && ["Control", "Alt"].includes(event.key)) { event.currentTarget.blur(); return; }
          held.current.add(keyCode(event));
          send({ type: "key", code: keyCode(event), down: true });
        }}
        onKeyUp={event => {
          event.preventDefault();
          if (held.current.delete(keyCode(event))) send({ type: "key", code: keyCode(event), down: false });
        }}
      />
      </div>
      {!drawn && <p className="machine-wait">Waiting for the first picture</p>}
      <div className="machine-keys">
        <span role="status">{stalled ? "Display interrupted. Reconnecting…" : inputError || (focused ? "Keyboard connected · Ctrl + Alt to release" : "Click the display to type")}</span>
        {Object.entries({ ArrowUp: "↑", ArrowDown: "↓", Enter: "Enter", Escape: "Esc" }).map(([code, name]) =>
          <button key={code} className="btn-ghost" disabled={!drawn || stalled} aria-label={"Send " + code}
            onClick={() => {
              canvas.current?.focus();
              send({ type: "key", code, down: true }, { type: "key", code, down: false });
            }}>{name}</button>)}
      </div>
    </div>
  );
}

function Receipt({ receipt, onSave, onAgain }: { receipt: MachineReceipt; onSave: () => void; onAgain: () => void }): React.JSX.Element {
  const ran = Math.max(0, Date.parse(receipt.endedAt) - Date.parse(receipt.startedAt));
  const clean = receipt.workingFilesDeleted && receipt.imageUnchanged;
  const rows = [
    ["File", receipt.file ? `${receipt.file.name}, ${formatBytes(receipt.file.bytes)}` : "None"],
    ["Ran for", `${ran < 60_000 ? `${Math.max(1, Math.round(ran / 1000))}\u00a0sec` : `${Math.round(ran / 60_000)}\u00a0min`} on ${receipt.image}`],
    ["Network", "Off the whole time"],
    ["Temporary files", receipt.workingFilesDeleted ? "Deleted and checked" : "Some are still locked. They are removed at the next launch."],
    ["System image", receipt.imageUnchanged ? "Size and modification time unchanged" : "Changed or moved while the machine ran"]
  ];
  return (
    <div className="machine-receipt" role="status">
      <h2>{clean ? receipt.suspended ? "Desktop suspended · Memory and drives encrypted" : receipt.persistent ? "Drive and Pi tasks kept" : "The machine is gone" : "The machine closed with something to check"}</h2>
      <dl>{rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      <div className="machine-actions">
        <button type="button" className="btn-primary" onClick={onAgain}>{receipt.suspended ? "Back to setup" : "Set up another"}</button>
        <button type="button" className="btn-ghost" onClick={onSave}>Save receipt</button>
      </div>
    </div>
  );
}

export function MachineView({ spaceNote, draft, clearDraft }: { spaceNote: string; draft: string; clearDraft: () => void }): React.JSX.Element {
  const [state, setState] = useState<MachineState | null>(null);
  const [failure, setFailure] = useState("");
  const [wide, setWide] = useState(false);
  const [desktop, setDesktop] = useState(true);
  const [saved, setSaved] = useState(false);
  const [software, setSoftware] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [dismissed, setDismissed] = useState("");
  const [now, setNow] = useState(Date.now());
  const log = useRef<HTMLOListElement>(null);

  const act = async (action: MachineAction, value?: string) => {
    setBusy(true);
    setFailure("");
    try { setState(await window.luminaraShell.machine(action, value)); }
    catch (error) { setFailure(plain(error)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    const off = window.luminaraShell.onMachine(setState);
    void act("state");
    return off;
  }, []);
  const phase = state?.phase ?? "idle";
  useEffect(() => {
    setConfirming(false);
    if (phase !== "running") { setWide(false); return; }
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [phase]);
  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [state?.steps.length]);

  if (!state && failure) return <div className="machine"><p role="alert">{failure}</p><button className="btn-ghost" disabled={busy} onClick={() => void act("state")}>Retry</button></div>;
  if (!state) return <div className="machine" aria-busy="true"><div className="machine-chamber machine-skeleton" /></div>;

  const left = state.endsAt - now;
  const low = phase === "running" && left < LOW_MS;
  const life = phase === "running" ? Math.min(1, Math.max(0, left / Math.max(1, state.endsAt - state.startedAt))) : phase === "starting" ? 1 : 0;
  const receipt = phase === "idle" && state.receipt && state.receipt.endedBy !== "start failure" && state.receipt.endedAt !== dismissed ? state.receipt : null;
  const error = failure || state.error;
  const open = phase === "running" || phase === "starting" || phase === "closing";
  const keep = open ? state.persistent : (saved || state.suspended) && !state.file;
  const full = open ? state.full : keep && (state.suspended || (desktop && state.image?.name.toLowerCase().endsWith(".iso")));
  const title = full ? "Machine · Persistent desktop" : keep ? "Machine · Saved drive" : phase === "running" ? "Machine · Offline" : phase === "starting" ? "Getting the machine ready"
    : phase === "closing" ? "Closing and deleting" : "Disposable machine";

  return (
    <section className="machine" data-wide={wide && phase === "running"} data-phase={phase} data-low={low} aria-label={title}>
      <header className="machine-head">
        <div>
          <h1>{title}</h1>
          <p>{full ? state.checkpointing ? "Saving in the background · Keep working" : state.checkpointAt ? "Encrypted recovery point · " + new Date(state.checkpointAt).toLocaleString() : "Offline · Automatic checkpoints protect open apps and unsaved work." : keep ? "Offline · Save to LUMINARA. Other changes and open windows are temporary." : open
            ? `No network. ${state.file ? `${state.file.name} is a read-only copy.` : "Nothing from this computer is shared."}`
            : "Explore a file in an offline desktop. Closing it discards all guest changes."}</p>
        </div>
        {phase === "running" && (
          <div className="machine-actions">
            <button className="btn-ghost" aria-pressed={wide} onClick={() => setWide(!wide)}>{wide ? "Show activity" : "Expand display"}</button>
            <span className="machine-left"><span>{full ? "Suspends in" : "Closes in"}</span> <span className="mono">{formatLeft(left)}</span></span>
            <button type="button" className="btn-ghost" onClick={() => void act("extend")}>Add 15 min</button>
            <button type="button" className={full ? "btn-primary" : "btn-danger"} onClick={() => confirming ? void act("stop") : setConfirming(true)}>
              {full ? confirming ? "Confirm suspend" : "Suspend desktop" : confirming ? keep ? "Close desktop" : "Discard and close" : "Close machine"}
            </button>
          </div>
        )}
        {state.warm && <div className="machine-actions">
          <button type="button" className="btn-ghost" disabled={busy} onClick={()=>void act("stop")}>Release memory</button>
          <button type="button" className="btn-primary" disabled={busy} onClick={()=>void act("start","desktop")}>Resume desktop</button>
        </div>}
        {phase === "starting" && !state.suspended && <button type="button" className="btn-ghost" onClick={() => void act("stop")}>Cancel</button>}
      </header>

      {error && <p className="machine-error" role="alert">{error}</p>}

      {phase === "running" ? <PiPanel persistent={!!state.persistent} memory={state.memory ?? []} key={state.startedAt} session={state.startedAt} attached={Boolean(state.file)} draft={draft} clearDraft={clearDraft} />
        : draft && phase === "idle" && <p role="status">Pi has your task. Start the machine and wait for the desktop to run it. <button className="btn-ghost" onClick={clearDraft}>Dismiss</button></p>}

      <div className="machine-body">
        <div className="machine-chamber">
          <svg className="machine-seal" aria-hidden="true">
            <rect x="1.5" y="1.5" rx="18.5" pathLength="1000" className="machine-seal-track" />
            <rect x="1.5" y="1.5" rx="18.5" pathLength="1000" className="machine-seal-life" style={{ strokeDashoffset: 1000 * (1 - life), opacity: life > 0 ? 1 : 0 }} />
          </svg>

          {phase === "running" ? <Screen label={state.image?.name ?? "Machine screen"} />
            : phase === "starting" || phase === "closing" ? <p className="machine-wait" role="status">{full ? phase === "starting" ? state.warm==="ready" ? "Ready to resume · Desktop paused" : state.warm ? "Preparing recovery · Desktop paused" : state.suspended ? "Restoring desktop…" : "Starting desktop…" : "Encrypting desktop…" : phase === "starting" ? "Starting" : keep ? "Closing desktop" : "Deleting everything it wrote"}</p>
            : receipt ? <Receipt receipt={receipt} onSave={() => void act("save-receipt")} onAgain={() => setDismissed(receipt.endedAt)} />
            : phase === "elsewhere" ? (
              <div className="machine-note"><h2>A machine is open in another Space</h2><p>Only one can run at a time. Switch to that Space and close it first.</p></div>
            ) : !state.engineReady ? (
              <div className="machine-note">
                <h2>Install QEMU to use machines</h2>
                <p>QEMU is the free engine that runs them. Paste this into a terminal, then check again.</p>
                <code>{INSTALL}</code>
                <button type="button" className="btn-primary" disabled={busy} onClick={() => void act("state")}>Check again</button>
              </div>
            ) : (
              <div className="machine-bench">
                <div className="machine-spec"><b>QEMU ready</b><span>{state.resources.cpus} vCPU</span><span>{formatBytes(state.resources.memoryMb * 1048576)} RAM</span><span>{state.resources.minutes} min</span></div>
                <div className="machine-ports">
                  <button type="button" className="machine-port" disabled={busy} data-filled={Boolean(state.image)} onClick={() => void act("pick-image")}>
                    <span className="machine-port-name">System</span>
                    <strong>{state.image?.name ?? "Choose an image"}</strong>
                    <span>{state.image ? `${formatBytes(state.image.bytes)}, read-only base` : "A live Linux ISO works well"}</span>
                  </button>
                  <button type="button" className="machine-port" disabled={busy} data-filled={Boolean(state.file)} onClick={() => void act("pick-file")}>
                    <span className="machine-port-name">File</span>
                    <strong>{state.file?.name ?? "Choose a file"}</strong>
                    <span>{state.file ? `${formatBytes(state.file.bytes)}, read-only copy` : "Optional, up to 400 MB"}</span>
                  </button>
                </div>
                <label className="machine-mode"><input type="checkbox" checked={!!keep} disabled={busy || !!state.file || state.suspended} onChange={e => setSaved(e.target.checked)} /> Keep files · {state.legacy ? "64 MiB + 1 GiB STORAGE" : "1 GiB LUMINARA"} · Encrypt drives and Pi history</label>
                {keep && state.image?.name.toLowerCase().endsWith(".iso") ? <label className="machine-mode"><input type="checkbox" checked={!!full} disabled={busy || state.suspended} onChange={e => setDesktop(e.target.checked)} /> Automatically checkpoint open apps and unsaved work</label> :
                <label className="machine-mode"><input type="checkbox" checked={software} disabled={busy} onChange={e => setSoftware(e.target.checked)} /> Software boot (slower)</label>}
                <div className="machine-actions">
                  <button type="button" className="btn-primary machine-start" disabled={busy || !state.image} onClick={() => void act("start", full ? "desktop" : keep ? software ? "saved-software" : "saved" : software ? "software" : undefined)}>{full && state.suspended ? "Resume desktop" : "Start machine"}</button>
                  {state.file && <button type="button" className="machine-clear" onClick={() => void act("clear-file")}>Remove file</button>}
                </div>
              </div>
            )}
          <span className="machine-shutter" aria-hidden="true" />
        </div>

        <aside className="machine-side" aria-label="Machine activity">
          {!open && phase === "idle" && !!state.memory?.length && <section>
            <h2>Last task in this Space</h2><p>{state.memory[0].task}</p><p>{state.memory[0].result}</p>
            {!state.suspended && <button className="btn-ghost" disabled={!!state.file} onClick={() => { setSaved(true); if (receipt) setDismissed(receipt.endedAt); }}>Use saved drive</button>}
            <button className="btn-ghost" onClick={() => { if (window.confirm("Forget Pi tasks in this Space? Files on LUMINARA will stay.")) void act("forget-tasks"); }}>Forget tasks</button>
          </section>}
          {state.engineReady && phase !== "elsewhere" && <section className="machine-guide">
            <h2>Machine guide</h2>
            {(state.suspended||full&&open)&&<label className="machine-mode">
              <input type="checkbox" checked={!!state.preload} disabled={busy}
                onChange={e=>void act("preload",e.target.checked?"on":"off")} />
              Prepare recovery at launch
            </label>}
            {state.preload&&<p>When Luminara opens in this Space, reserve {state.resources.memoryMb/1024} GB for up to 10 minutes. The desktop stays paused until you resume.</p>}
            <p aria-live="polite">{full && state.suspended ? "Resume the last complete checkpoint with the same ISO and OS account. Review recent tasks before continuing. Pi waits for you." : full ? "First checkpoint after one minute, then two minutes after each save. Keep working during the save. Machine reuses unchanged blocks. Input may pause briefly at the final handoff. Close normally to save your latest changes. Recovery restores the last completed checkpoint." : low ? "Less than five minutes left. Add time before the desktop is discarded."
              : keep ? "Only start a trusted system. It can read and change everything on this drive. Eject LUMINARA in the guest before closing. Drives and Pi tasks are encrypted locally."
              : receipt ? "Save a JSON receipt to keep the activity record outside this session."
              : phase === "closing" ? "Checking the system image and clearing temporary files…"
              : open ? "At a boot menu, use the arrow keys and Enter below the screen. Choose Live mode if offered."
              : !state.image ? "Choose a trusted bootable x86-64 image. A live ISO lets you try a desktop without installing it."
              : /\.(exe|msi|msix)$/i.test(state.file?.name ?? "") ? "This looks like a Windows installer. Choose a compatible Windows system image."
              : state.file ? "Start the desktop, then open YOUR FILE in its file manager."
              : "Start with a clean desktop or choose one file to inspect. Try software boot if acceleration fails."}</p>
            {open && state.file && <p>In the guest file manager, open the USB drive called YOUR FILE.</p>}
          </section>}
          {!open && (
            <section>
              <h2>From your downloads</h2>
              {state.waiting.length === 0 ? <p>Installers, disk images and archives you download in {spaceNote} are listed here.</p> : (
                <ul className="machine-waiting">{state.waiting.map(item => (
                  <li key={item.id}>
                    <span><strong>{item.name}</strong>{item.from && <small>{item.from}</small>}</span>
                    <button type="button" className="btn-ghost" disabled={busy} aria-label={`Use ${item.name}`} onClick={() => { if (receipt) setDismissed(receipt.endedAt); void act("use-waiting", item.id); }}>Use</button>
                  </li>
                ))}</ul>
              )}
            </section>
          )}
          {(open || state.steps.length > 0) && (
            <section className="machine-history">
              <h2>What happened</h2>
              <ol ref={log} aria-live="polite" tabIndex={0} aria-label="Steps">{state.steps.map((step, index) => (
                <li key={`${step.at}-${index}`} data-tone={step.tone}><time className="mono">{clock(step.at)}</time><span>{step.text}</span></li>
              ))}</ol>
            </section>
          )}
        </aside>
      </div>
    </section>
  );
}

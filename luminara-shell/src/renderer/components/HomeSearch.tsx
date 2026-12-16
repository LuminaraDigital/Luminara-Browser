import { useRef, useState } from "react";
import { HOME_SCENES, MAX_CHAT_SOURCES, type HomeScene } from "../../shared/types";
import { recallPages, sourceHost } from "../recall";
import { triggerDownload } from "../download";
import { DownloadIcon, SearchIcon, SettingsIcon, SparklesIcon, TableIcon } from "./Icons";
import { LuminaraLogo } from "./LuminaraLogo";
import type { StageViewsProps } from "./StageViews";

const shortcuts = [
  ["DuckDuckGo", "duckduckgo.com"], ["Hacker News", "news.ycombinator.com"],
  ["Wikipedia", "en.wikipedia.org"], ["GitHub", "github.com"]
];
function Scenery({ initial }: { initial: HomeScene }) {
  const [scene, setScene] = useState(initial);
  const [temporary, setTemporary] = useState(false);
  // Re-enter the same point in the 46-second cycle when Home remounts.
  const [animationDelay] = useState(() => -(performance.now() % 46000) + "ms");
  return <>
    <div className="scenery" data-scene={scene} aria-hidden="true">
      <div style={{ animationDelay }} /><div style={{ animationDelay }} />
    </div>
    <div className="scene-switch" role="group" aria-label="Background">
      {HOME_SCENES.map(name => <button key={name} type="button" aria-pressed={scene === name}
        title={name === "Drift" ? "Alternate landscapes when motion is allowed" : "Stop motion · " + name}
        onClick={async () => {
          setScene(name);
          try { await window.luminaraShell.updateSettings({ homeScene: name }); setTemporary(false); }
          catch { setTemporary(true); }
        }}><i aria-hidden="true" />{name}</button>)}
      {temporary && <small role="status">Session only</small>}
    </div>
  </>;
}

const agentPrefix = /^(ask|compare|research|summarize|summarise|explain|plan)\b/i;
const modes = ["Auto", "Web", "Ask", "Recall"] as const;

export function HomeSearch(props: StageViewsProps) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<typeof modes[number]>("Auto");
  const [sources, setSources] = useState<string[]>([]);
  const [confirmExport, setConfirmExport] = useState(false);
  const [selectedId, selectPage] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const text = query.trim();
  const ask = mode === "Ask" || (mode === "Auto" && agentPrefix.test(text));
  const recall = mode === "Recall";
  const tabs = props.tabs.filter(t => t.spaceId === props.activeSpace.id);
  const memories = props.memories.filter(m => m.spaceId === props.activeSpace.id);
  const available = tabs.filter(t => !t.hibernated);
  const selected = available.filter(t => sources.includes(t.id)).map(t => t.id);
  const settings = props.homeSettings;
  const memoryStatus = settings.memoriesLocked ? "Memory locked" :
    !settings.encryptionAvailable ? "Secure storage unavailable" :
    settings.rememberPages ? "Saving pages" : "Saving off";
  const pages = recallPages(tabs, memories, recall ? text : "");
  const current = Math.max(0, pages.findIndex(page => page.id === selectedId));
  const openPage = (page: typeof pages[number]) =>
    page.tab ? props.onActivateTab(page.id) : props.onOpenUrl(page.url);
  const switchMode = (name: typeof mode) => {
    setMode(name);
    selectPage("");
    setSources([]);
    setConfirmExport(false);
    input.current?.focus();
  };
  const navigateResults = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!recall || event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && !query) switchMode("Auto");
    if (!pages.length || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const next = (current + (event.key === "ArrowDown" ? 1 : -1) + pages.length) % pages.length;
    selectPage(pages[next].id);
    document.getElementById("recall-" + next)?.scrollIntoView({ block: "nearest" });
  };
  const hour = new Date().getHours();
  const destination = ask ? (props.agent.busy ? "Working…" : "Ask " + props.agent.name) :
    recall ? "Open" : "Go";
  const disabled = recall ? !pages.length : !text || (ask && props.agent.busy);
  return <div className="horizon">
    <Scenery initial={settings.homeScene} />
    <div className="home-scroll">
      <div className="home-content" data-recall={recall}>
        <header className="welcome">
          <LuminaraLogo size={48} variant="hero" interactive animated={props.coPresenceActive}
            coPresenceActive={props.coPresenceActive} onClick={props.onReplaySplash}
            title="Replay welcome animation" ariaLabel="Replay welcome animation" />
          <div>
            <span>{props.activeSpace.name} Space</span>
            <h1>Good {hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"}</h1>
          </div>
        </header>
        <form className="intent-shell" onSubmit={event => {
          event.preventDefault();
          if (disabled) return;
          if (recall) { openPage(pages[current]); return; }
          if (ask) props.onAsk(text, selected);
          else props.onOpenUrl(text);
          setQuery("");
          setSources([]);
        }}>
          <div className="query-line">
            {ask ? <SparklesIcon size={21} /> : <SearchIcon size={21} />}
            <input type="search" className="intent-input" ref={input} autoFocus
              aria-label={recall ? "Find in this Space" : "Search or ask"}
              aria-describedby={recall ? "recall-status" : undefined} onKeyDown={navigateResults}
              placeholder={recall ? "Find tabs and saved pages" : ask ? "Ask " + props.agent.name + "…" :
                mode === "Auto" ? "Search, enter a URL or ask your team" : "Search the web or enter a URL"}
              value={query} onChange={e => {
                selectPage("");
                setQuery(e.target.value);
                if (mode === "Auto" && !agentPrefix.test(e.target.value.trim())) setSources([]);
              }} />
            <button className="launch" disabled={disabled}>{destination} ↗</button>
          </div>
          <div className="routes" role="group" aria-label="Search destination">
            {modes.map(name => <button type="button" key={name} aria-pressed={mode === name}
              onClick={() => switchMode(name)}>{name}</button>)}
            {tabs.length >= 2 && <button type="button" className="compare-home"
              onClick={() => props.onOpenStage("lens")}><TableIcon /> Compare tabs</button>}
          </div>
          {ask && <div className="ask-options">
            <select aria-label="Agent mode" value={props.agent.mode} disabled={props.agent.busy}
              onChange={e => props.onAgentMode(e.target.value === "plan" ? "plan" : "execute")}>
              <option value="plan">Plan</option><option value="execute">Execute</option>
            </select>
            <details>
              <summary>Share tabs · {selected.length}/{MAX_CHAT_SOURCES}</summary>
              {!available.length && <span>No live tabs in this Space</span>}
              {available.map(tab => <label key={tab.id}>
                <input type="checkbox" checked={selected.includes(tab.id)}
                  disabled={selected.length >= MAX_CHAT_SOURCES && !selected.includes(tab.id)}
                  onChange={e => setSources(e.target.checked ? [...selected, tab.id] : selected.filter(id => id !== tab.id))} />
                <span>{tab.title || "Untitled"}</span><small>{sourceHost(tab.url)}</small>
              </label>)}
            </details>
          </div>}
        </form>
        {props.pendingApprovals.length > 0 &&
          <button className="review-home" onClick={() => props.onOpenStage("inbox")}>
            Review pending approvals ({props.pendingApprovals.length}) →
          </button>}
        {!recall && <nav className="shortcut-dock" aria-label="Quick launch">
          {shortcuts.map(([name, domain]) => <button key={domain} onClick={() => props.onOpenUrl("https://" + domain)}>
            <b aria-hidden="true">{name === "Hacker News" ? "Y" : name[0]}</b>{name}
          </button>)}
        </nav>}
        {(recall || pages.length > 0) && <section className="recents">
          <div className="recall-head">
            <strong>{recall ? pages.length + " in this Space" : "Continue"}</strong>
            {recall ? <>
              <button onClick={props.onSettings}><SettingsIcon size={14} />{memoryStatus}</button>
              {memories.length > 0 && <button onClick={() => setConfirmExport(!confirmExport)}>
                <DownloadIcon size={14} />Export</button>}
            </> : <button onClick={() => switchMode("Recall")}>View all →</button>}
          </div>
          {confirmExport && recall && <div className="export-notice">
            Save all {memories.length} saved pages in {props.activeSpace.name}, including excerpts and URLs, as unencrypted JSON?
            <button onClick={() => {
              triggerDownload("space-pages.json", JSON.stringify({version: 1, pages: memories}, null, 2), "application/json");
              setConfirmExport(false);
            }}>Save JSON</button>
            <button onClick={() => setConfirmExport(false)}>Cancel</button>
          </div>}
          {recall && <p id="recall-status" aria-live="polite">
            {pages.length ? <>↑ ↓ to choose · Enter to open · {current + 1} of {pages.length}
              <span className="sr-only"> {pages[current].title} {pages[current].note}</span></>
              : text ? "No matches. Recall only searches this Space." : "No open tabs or saved pages in this Space."}
          </p>}
          <div key={recall ? query : ""} className="page-list" data-expanded={recall}>
            {pages.slice(0, recall ? pages.length : 4).map((page, index) =>
              <button key={page.id} id={"recall-" + index} aria-current={recall && index === current}
                title={page.title + " · " + page.note} onClick={() => openPage(page)}>
                <span>{page.title}</span><small>{page.note}</small>
                {recall && page.snippet && <small>{page.snippet}</small>}
              </button>)}
          </div>
        </section>}
      </div>
    </div>
  </div>;
}

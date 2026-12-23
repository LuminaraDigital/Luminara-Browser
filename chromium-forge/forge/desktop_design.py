"""Navigation and visual rules for Luminara's Chromium surfaces."""

from __future__ import annotations

import html

_ICONS = {
    "workspace": "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    "tabs": "M3 6h18v15H3zM6 3h12M3 11h18",
    "tasks": "M3 6l2 2 4-5M3 16l2 2 4-5M12 6h9m-9 10h9",
    "inbox": "M2 14l4-10h12l4 10v6H2zM2 14h6l2 3h4l2-3h6",
    "lens": "M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-1 5 6 6M7 10h6m-3-3v6",
    "vault": "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
    "activity": "M3 10a9 9 0 1 1 1 7M3 4v6h6m3-3v6l4 2",
    "settings": "M3 6h4m4 0h10M3 17h10m4 0h4M11 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0zm6 11a2 2 0 1 1-4 0 2 2 0 1 1 4 0z",
    "providers": "M6 10h12v9H6zM9 14v1m6-1v1M12 10V5m-2 0h4M3 13v3m18-3v3",
    "developer": "M8 6l-6 6 6 6M16 6l6 6-6 6m-3-14-3 16",
    "home": "M3 10l9-8 9 8v11h-6v-7H9v7H3z",
    "pi": "M10 4Q10 13 2 13Q10 13 10 22Q10 13 18 13Q10 13 10 4ZM19 2v6m-3-3h6",
    "back": "M20 12H4m7-7-7 7 7 7",
}


def icon(name: str) -> str:
    return (f'<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" '
            f'stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
            f'<path d="{_ICONS[name]}"/></svg>')


def workspace_nav(logo: str, workspace_uri: str) -> str:
    entries = [
        ("workspace", "Overview"), ("tabs", "Live tabs"), ("tasks", "Tasks & routines"),
        ("inbox", "Approvals"), ("lens", "Live Lens"), ("vault", "Vault & playbooks"),
        ("activity", "Activity"), ("settings", "Settings"), ("providers", "AI providers"),
        ("developer", "Developer"),
    ]
    links = []
    options = []
    for key, label in entries:
        options.append(f'<option value="{key}">{html.escape(label)}</option>')
        if key == "lens":
            links.append(f'<a href="{html.escape(workspace_uri)}#view=comparison">{icon(key)}{label}</a>')
        else:
            links.append(f'<button type="button" data-page="{key}">{icon(key)}{html.escape(label)}</button>')
    return f"""
    <nav id="deskNav" aria-label="Workspace">
      <button id="returnHome" type="button" title="Back to new tab"><img src="{logo}" alt="">Luminara</button>
      <div id="destinations">{''.join(links)}</div>
      <select aria-label="Workspace page" id="compactPage">{''.join(options)}</select>
      <div id="connection"></div>
    </nav>
    <div id="deskBar">
      <button id="backHome" type="button">{icon('back')} New tab</button>
      <div id="deskActions"></div>
    </div>"""


WORKSPACE_STYLE = """
#compactPage,#deskNav,#deskBar,#deskTitle { display:none }
body.tools {
  --nav-width:236px;
  background:var(--bg-0); padding:0 0 48px var(--nav-width); min-height:100dvh;
}
.tools #homeActions,.tools header,.tools footer,.tools #favorites,.tools #greetingTitle,
.tools #devDrawer>summary { display:none }
.tools #deskNav {
  position:fixed; inset:0 auto 0 0; width:var(--nav-width); overflow:auto;
  background:var(--bg-rail); border-right:1px solid var(--hairline);
  padding:16px 12px; display:flex; flex-direction:column; gap:22px;
}
#deskNav button,#deskNav a,#deskBar button {
  color:var(--ink-1); font:500 14px/1.35 var(--font-sans); display:flex; gap:12px;
  align-items:center; padding:10px 14px; background:none; border:0; border-radius:9px;
  text-decoration:none; cursor:pointer; text-align:left; white-space:nowrap;
}
#deskNav #returnHome { color:var(--ink-0); font-weight:600; font-size:19px; letter-spacing:-.7px; padding:4px 12px }
#returnHome img { width:30px }
#destinations { display:grid; gap:3px }
#destinations [data-page=vault],#destinations [data-page=settings] { margin-top:18px; position:relative }
#destinations [data-page=vault]::before,#destinations [data-page=settings]::before {
  content:""; position:absolute; top:-11px; left:12px; right:12px; border-top:1px solid var(--hairline)
}
#deskNav :is(button,a):hover,#deskBar button:hover { background:var(--bg-2); color:var(--ink-0) }
#deskNav button[aria-current=page] { background:var(--selection); color:var(--accent); font-weight:600 }
#connection { margin-top:auto; padding:8px 10px }
#connection .status-chip { background:none; border:0; padding:0; white-space:normal }
.tools #deskBar { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 24px; background:var(--bg-1); border-bottom:1px solid var(--hairline) }
#deskBar button { font-size:13px; gap:8px; padding:7px 12px }
#deskBar #askPi { color:var(--accent); background:var(--selection); border-radius:22px; font-weight:600 }
#deskActions { display:flex; align-items:center; gap:10px }
#deskActions #btnOpenPalette { border:1px solid var(--hairline) }
.tools main { width:min(920px,calc(100% - 72px)); gap:20px }
.tools #deskTitle { display:grid; gap:7px; margin:34px 0 6px }
#deskTitle h2 { font-size:28px; letter-spacing:-.9px; font-weight:600; line-height:1.2 }
#deskTitle p,.setting-note { color:var(--ink-1); font-size:14px; line-height:1.5 }
.tools .hero-stage { width:100%; padding:0; gap:14px }
.tools #omniForm { background:var(--bg-1); border:1px solid var(--hairline); padding:12px 16px; gap:12px; border-radius:16px; box-shadow:var(--card-shadow) }
.tools .omni-row { padding:0; background:transparent; color:var(--ink-1); box-shadow:none }
.tools #omniInput { background:transparent; color:var(--ink-0) }
.tools #omniInput::placeholder { color:var(--ink-2) }
.tools #openPi { background:transparent; color:var(--accent) }
.tools #omniForm:focus-within { border-color:var(--accent) }
.tools .omni-pills { border-radius:0; padding:10px 0 0; border-top:1px solid var(--hairline) }
.tools .mode-pill { border:0; padding:5px 11px; background:none }
.tools .mode-pill.active { background:var(--selection); color:var(--accent) }
.tools .card,.tools .dev-drawer,.tools #appearance { border-radius:14px; padding:20px 22px; gap:16px; background:var(--bg-1); border:1px solid var(--hairline); box-shadow:var(--card-shadow) }
.tools .card-title { font-size:16px; letter-spacing:-.25px }
.tools .list-scroll { gap:0; max-height:52dvh; overflow-wrap:anywhere }
.tools .row-item { padding:14px 0; background:none; border:0; border-radius:0 }
.tools .list-scroll .row-item+.row-item,.tools #preferences .row-item+.row-item { border-top:1px solid var(--hairline) }
.tools .row-item input[type=checkbox] { width:18px; height:18px; accent-color:var(--accent) }
.tools .dev-body { margin:0 }
.tools #preferences { gap:0!important }
.tools #preferences .row-item { font-size:14px }
#wallRow { display:grid; grid-template-columns:92px 1fr auto; gap:14px; align-items:center }
#wallRow::before { content:""; aspect-ratio:1.8; border-radius:8px; background:var(--bg-0) url("./lake.png") center/cover; border:1px solid var(--hairline) }
#appearance #wall,.tools .row-item #cfgShowHud {
  width:40px; height:23px; padding:3px; border:0; background:var(--ink-2); border-radius:20px; appearance:none;
  cursor:pointer; color:transparent; display:block; font-size:0; min-height:0; transition:none
}
#appearance #wall::before,#cfgShowHud::before { content:""; width:17px; height:17px; display:block; border-radius:50%; background:white }
#appearance #wall[aria-pressed=true],.tools .row-item #cfgShowHud:checked { background:var(--accent) }
#appearance #wall[aria-pressed=true]::before,#cfgShowHud:checked::before { margin-left:auto }
#deskTitle:focus { outline:0 }
#btnOpenPalette kbd { padding:2px 5px; font:12px var(--font-sans); color:var(--ink-1); background:var(--bg-rail); border-radius:5px }
.tools #btnSaveSettings,.tools #btnSaveLlm,.tools #btnAddTodo { color:var(--accent-ink); background:var(--accent); border-color:var(--accent) }
.tools #appearance { display:grid }
#appearance .theme-seg { justify-self:start; padding:4px; gap:4px }
#appearance .theme-seg button { min-width:72px; padding:8px 14px; font-size:13px }
#appearance .row-item { padding:0; font-size:14px }

#browserPreferences { justify-self:start }
#providerIntro { max-width:560px; margin-top:6px }
.tools #onboardingCard>.card-head { align-items:start }
.tools #onboardLlmForm .field-stack { min-width:min(100%,170px) }
.tools #onboardLlmForm { row-gap:16px!important }
.tools #onboardingCard { border-left:1px solid var(--hairline) }
.tools #routinesSection { grid-template-columns:1fr }
.tools #todoForm { gap:9px!important }
.tools .approval-card { background:var(--bg-1); border-left:3px solid var(--amber); padding:16px }
.tools #inboxSection { order:-1 }
.tools #deskTitle { order:-2 }
.tools [hidden],#deskNav[hidden],#onboardingCard[hidden],#appearance[hidden] { display:none!important }
#shareDialog { background:var(--bg-1); color:var(--ink-0); border:1px solid var(--hairline); border-radius:16px; box-shadow:0 20px 65px #10263030; max-height:90dvh; overflow:auto }
@media(max-width:860px) {
  body.tools { padding-left:0 }
  .tools #deskNav { position:static; width:100%; padding:8px; gap:8px; border:0; overflow:visible; display:grid; grid-template-columns:1fr auto }
  #deskNav #returnHome { font-size:16px }
  #destinations { display:none }
  #compactPage { display:block; width:100%; grid-column:1/-1; padding:10px; border:1px solid var(--hairline); border-radius:8px; background:var(--bg-1); color:var(--ink-0); font:500 14px var(--font-sans) }
  #destinations [data-page] { margin:0 }
  #destinations button::before { display:none }
  #destinations :is(button,a) { font-size:13px; padding:7px 10px; gap:6px }
  #connection { grid-column:2; grid-row:1; margin:0 }
  .tools #deskBar { padding:7px 10px }
  .tools main { width:calc(100% - 28px); gap:14px }
  .tools #deskTitle { margin:20px 0 4px }
  .tools #deskTitle h2 { font-size:24px }
  .tools .card,.tools .dev-drawer,.tools #appearance { padding:15px }
  .tools #preferences .row-item { flex-wrap:wrap }
}
@media(max-width:520px) {
  #wallRow { grid-template-columns:1fr auto }
  #wallRow::before { display:none }
  #deskBar button { padding:7px; font-size:12px }
  #deskActions { gap:3px }
  #deskBar svg { display:none }
  #connection { max-width:155px }
  #appearance .theme-seg button { min-width:0 }
  .tools .omni-pills .pill-group { flex-wrap:wrap }
}
"""


WORKSPACE_SCRIPT = """
const byId = id => document.getElementById(id);
const destinations = {
  workspace: ['Agent workspace', 'Ask your team, compare pages or continue with a live tab.'],
  tabs: ['Live tabs', 'Focus a tab, share read-only access or compare pages in Live Lens.'],
  tasks: ['Tasks & routines', 'Track personal tasks and check scheduled work.'],
  inbox: ['Approvals', 'Review each request before an agent continues.'],
  vault: ['Vault & playbooks', 'Manage site credentials and replay saved workflows.'],
  activity: ['Activity', 'Review receipts for recent agent actions.'],
  settings: ['Settings', 'Personalize this browser and control how agents work with you.'],
  providers: ['AI providers', 'Configure a model for local agent workflows. Ask Pi works without a personal key.'],
  developer: ['Developer', 'Connect an MCP client to this browser.']
};
const navButtons = [...document.querySelectorAll('#destinations [data-page]')];
const workspaceTitle = byId('deskTitle');
const homeActions = byId('homeActions');
const deskActions = byId('deskActions');
const searchStage = document.querySelector('.hero-stage');
const settingsPanel = byId('appearance');
const drawer = byId('devDrawer');
const setup = byId('onboardingCard');
byId('connection').append(document.querySelector('.status-chip'));
byId('themeSlot').append(document.querySelector('.theme-seg'));
byId('browserPreferences').hidden = !globalThis.chrome?.tabs?.create;
byId('browserPreferences').onclick = () => chrome.tabs.create({url:'chrome://settings/'});
deskActions.append(byId('btnOpenPalette'));
byId('btnOpenPalette').replaceChildren('Commands',el('kbd','','Alt+K'));
const views = {settings:'preferences', vault:'vaultTools', activity:'ledgerTools', developer:'mcpTools'};
let activePage = '';
function showPage(page) {
  const open = Object.hasOwn(destinations, page);
  document.body.classList.toggle('tools',open);
  tools.setAttribute('aria-expanded',String(open));
  const previous = activePage;
  activePage = open ? page : '';
  if (open) {
    byId('compactPage').value = page;
    const [title, subtitle] = destinations[page];
    workspaceTitle.replaceChildren(el('h2','',title), el('p','',subtitle));
    deskActions.append(byId('askPi'));
    byId('wallSlot').append(wall);
    document.title = title + ' · Luminara';
  } else {
    homeActions.append(wall,byId('askPi'));
    document.title = BRAND;
  }
  navButtons.forEach(b => {
    if (b.dataset.page === activePage) b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');
  });
  searchStage.hidden = open && page !== 'workspace';
  byId('tabsSection').hidden = !['workspace','tabs'].includes(page);
  byId('routinesSection').hidden = page !== 'tasks';
  settingsPanel.hidden = page !== 'settings';
  drawer.hidden = !Object.hasOwn(views,page);
  drawer.open = !drawer.hidden;
  for (const [dest,id] of Object.entries(views)) byId(id).hidden = page !== dest;
  if (page === 'vault' && previous !== page) syncVaultAndPlaybooks();
  setup.hidden = page !== 'providers';
  if (page === 'providers' && previous !== page) {
    setup.classList.add('visible');
    syncOnboarding(true);
  }
  wallpaper(loadSettings().wallpaper !== false);
  forceShowInbox = page === 'inbox';
  if (forceShowInbox) byId('inboxSection').classList.add('visible');
  if (forceShowInbox || previous === 'inbox') syncDaemon();
  if (!open && !activeAbort) {
    setOmniMode('auto');
    byId('omniInput').placeholder = 'Search the web or enter a URL';
  }
  if (page === 'workspace') setOmniMode(omniMode);
  window.scrollTo(0,0);
  if (open) workspaceTitle.focus({preventScroll:true});
  else byId('omniInput').focus({preventScroll:true});
}
navButtons.forEach(b=>b.onclick=()=>showPage(b.dataset.page));
byId('compactPage').onchange = event => {
  if (event.target.value === 'lens') {
    event.target.value = activePage;
    document.querySelector('#destinations a').click();
  } else showPage(event.target.value);
};
tools.onclick = () => showPage('workspace');
byId('openSettings').onclick = () => showPage('settings');
byId('returnHome').onclick = byId('backHome').onclick = () => showPage('');
byId('btnDismissOnboard').onclick = () => showPage('settings');
byId('btnDevAiSetup').onclick = byId('btnReplySetup').onclick = () => showPage('providers');

showPage('');
"""

PANEL_STYLE = """
body { background:var(--bg-1); padding:0 14px 12px; gap:14px; height:100dvh }
.panel-head { border:0; border-bottom:1px solid var(--hairline); border-radius:0; box-shadow:none; padding:16px 0 12px; gap:12px }
.brand-row { font-size:16px; letter-spacing:-.35px }
.brand-row img { width:23px }
.status-pill { background:var(--bg-rail); font-size:12px }
.bot-bar { gap:4px; padding:3px; border-radius:11px; background:var(--bg-rail) }
.bot-pill { flex:auto; justify-content:center; border:0; padding:7px 6px; border-radius:8px; background:transparent; gap:5px }
.bot-pill.active { background:var(--bg-1); box-shadow:0 1px 4px #122c3820; color:var(--accent) }
.bot-swatch { width:6px; height:6px }
.seg { border:0; background:var(--bg-rail) }
.seg button { padding:4px 8px }
.seg button.active { color:var(--accent) }
.chips { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px }
.chip { justify-content:start; border-radius:9px; padding:9px; font-size:12px; min-height:36px; gap:8px; text-align:left }
.chip svg { flex:none; width:15px; color:var(--accent) }
#askPi { background:var(--selection); border-color:transparent; color:var(--accent); font-weight:600 }
#btnTakeoverTop { color:var(--ink-0); font-weight:600 }
.timeline { gap:16px; min-height:116px; padding:0 2px }
.bubble { max-width:100%; padding:8px 2px; border:0; background:none; box-shadow:none; line-height:1.6; flex:none }
.bubble.user,.bubble.err { padding:12px 14px; background:var(--bg-rail); max-width:94% }
.bubble.err { border-left:3px solid var(--danger); color:var(--danger) }
.bubble-head,.bubble-who { font-size:12px }
.composer { flex:none; padding:12px; gap:10px; border-radius:15px; border-color:var(--border-control); box-shadow:0 3px 12px #10263008 }
.composer:focus-within { border-color:var(--accent); box-shadow:0 0 0 2px var(--selection) }
.composer textarea { background:transparent; border:0; padding:2px 4px; outline:none; font-size:14px }
.composer-foot { flex-wrap:nowrap }
#modeHint { line-height:1.4 }
#btnSend { white-space:nowrap; border-radius:18px }
details.power-drawer { border:none; padding:4px 2px }
details.power-drawer summary { font-size:13px }
.power-grid .btn { min-height:36px }
#piPanel textarea { background:var(--bg-0); color:var(--ink-0); border:1px solid var(--border-control) }
@media(max-width:360px) {
 .seg button { padding-inline:5px }
 .bot-swatch { display:none }
 .chip { padding:7px; gap:5px }
}
"""

LENS_STYLE = """
body { background:var(--bg-0); padding:28px clamp(16px,4vw,64px); gap:20px; grid-template-columns:minmax(0,1fr) }
header { align-items:center }
#wsTitle { font:600 25px/1.35 var(--font-sans); letter-spacing:-.65px; overflow-wrap:anywhere }
.lens-brand { display:flex; align-items:center; gap:12px; min-width:0 }
.lens-brand svg { width:40px; height:40px; padding:10px; background:var(--selection); color:var(--accent); border-radius:12px; flex:none }
.toolbar { display:grid; grid-template-columns:minmax(0,1fr); justify-items:stretch; background:none; border:0; border-radius:0; box-shadow:none; padding:0; gap:20px }
#wsTabList { width:100%; border-bottom:1px solid var(--hairline); gap:18px!important }
#wsTabList button { border-radius:0; box-shadow:none; border:0; border-bottom:2px solid transparent; padding:12px 4px; color:var(--ink-1); font-size:14px; background:transparent }
#wsTabList button.active,#wsTabList button[aria-selected=true] { color:var(--accent); border-color:currentColor }
#entityToolsGroup { width:100%; row-gap:10px!important }
#wsSearch { margin-right:auto; padding-inline:14px; border-radius:18px; width:min(100%,320px); min-height:36px; background:var(--bg-1) }
#entityToolsGroup .btn { min-height:34px }
.btn[disabled] { opacity:.6 }
#wsStatus { line-height:1.6 }
.kpi-bar:empty { display:none }
.kpi-card { padding:14px 18px; gap:4px }
.kpi-label,.tele-kicker,.tele-field label { font:500 13px/1.4 var(--font-sans); text-transform:none; letter-spacing:0; color:var(--ink-1) }
.tele-kicker { color:var(--ink-0); font-size:16px; font-weight:600 }
.kpi-val { font:600 23px/1.35 var(--font-sans); font-variant-numeric:tabular-nums }
.ent-card,.tele-pane { padding:20px; box-shadow:var(--card-shadow); border-radius:14px }
.tele-form-stack { background:var(--bg-rail); border:0; padding:16px }
.tele-field :is(input,select) { background:var(--bg-1); font-family:var(--font-sans) }
#viewContainer>.ent-card:only-child { min-height:220px; align-content:center; text-align:center; gap:8px }
.ent-title { font-size:17px }
.grid-cards { grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr)) }
.attr-row { padding:6px 8px; gap:8px; background:var(--bg-rail); flex-wrap:wrap }
.attr-row .attr-val { flex:1 1 170px; font-family:var(--font-sans); font-size:13px }
#viewContainer .ent-card { align-content:start }
#viewContainer .ent-card:only-child { align-content:center }
.table-wrap { background:var(--bg-1) }
td,th { padding:12px 16px; font-size:13px }
tr:hover td { background:var(--bg-rail) }
@media(max-width:680px) {
 #wsTabList { gap:8px!important }
 #wsTabList button { font-size:12px; padding-inline:1px }
 #wsSearch { width:100% }
 #entityToolsGroup .btn { padding-inline:8px }
 .grid-cards { grid-template-columns:1fr }
 .tele-pane { padding:12px }
}
"""

SHIELD_STYLE = """
body { width:350px; padding:18px; gap:14px; background:var(--bg-1) }
.brand { font-size:16px; letter-spacing:-.35px }
.brand svg { width:23px; height:23px }
.badge { background:var(--selection); font:600 12px var(--font-sans); padding:6px 12px }
.badge.paused { background:var(--bg-2) }
.card { border:0; border-top:1px solid var(--hairline); border-radius:0; box-shadow:none; padding:14px 0 0; gap:14px }
.domain { font-size:15px; overflow-wrap:anywhere; max-width:170px }
.muted,.mono { font:400 13px/1.45 var(--font-sans) }
.mono { font-weight:500; color:var(--ink-0) }
.btn { min-height:34px; flex:none }
.grid-2 { border-top:1px solid var(--hairline); padding-top:14px }
#shieldMsg:empty { display:none }
"""

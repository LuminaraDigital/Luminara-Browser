"""Local Chromium home layout and explicit message-only hosted Pi panel."""

HOME_STYLE = """
body { padding:16px 20px; background:#dce7ec url('./lake.png') center/cover fixed; gap:0 }
body.plain { background:var(--bg-0) }
body:not(.tools) header,body:not(.tools) footer,body:not(.tools) #tabsSection,
body:not(.tools) #routinesSection,body:not(.tools) #devDrawer,
body:not(.tools) .omni-pills,body:not(.tools) #favorites .card-title { display:none }
#homeActions { display:flex; gap:8px; justify-content:flex-end }
#homeActions button,#btnToggleDialForm { background:#ffffffed; color:#134f47; border:0; border-radius:24px; min-height:34px; padding:0 15px }
#homeActions button:hover,#btnToggleDialForm:hover { background:#def3eb }
body.tools header,body.tools footer { background:var(--bg-1); padding:12px; border-radius:14px; margin:12px auto; width:min(100%,1100px) }
main { width:min(100%,1100px); margin:0 auto; grid-template-columns:minmax(0,1fr) }
.hero-stage,#favorites { width:min(100%,680px); justify-self:center; grid-template-columns:minmax(0,1fr) }
body:not(.tools) .hero-stage { padding-top:clamp(20px,calc(17vh - 50px),200px); gap:32px }
#greetingTitle { display:flex; align-items:center; justify-content:center; gap:.25em; color:#132e35; font:600 clamp(40px,5vw,66px)/1.2 'Segoe UI',sans-serif; letter-spacing:-.056em; margin:0 }
.plain #greetingTitle { color:var(--ink-0) }
#greetingTitle img { width:1em }
#omniForm { border:0; background:transparent; box-shadow:none; padding:0 }
.omni-row { padding:7px 10px 7px 22px; flex-wrap:nowrap; background:white; color:#20383c; border-radius:36px; box-shadow:0 5px 24px #1a303525,0 1px 4px #182e351c }
.omni-row:focus-within { box-shadow:0 0 0 2px #096452 }
#omniInput { padding:0 8px; border:0; outline:none; color:#192d34; background:white; font:400 16px 'Segoe UI',sans-serif }
#omniInput::placeholder { color:#62747d }
#omniSubmit { border:0; min-height:38px; border-radius:22px; min-width:38px; font-size:18px; padding:0 9px }
#omniSubmit.primary { background:#096452; color:white }
#openPi { background:white; border:0; color:#096452; font-size:23px; cursor:pointer; padding:3px 9px }
.omni-pills { background:var(--bg-1); border-radius:16px; padding:8px }
#favorites { display:flex; flex-direction:column }
#favorites>.card-head { order:2; justify-content:center; margin-top:18px }
#dialForm { order:3 }
.dial-grid { display:flex; justify-content:center; flex-wrap:wrap; gap:4px }
.dial-tile { width:98px; position:relative; flex-direction:column; padding:10px 0; color:white; background:transparent; border:none; box-shadow:none }
.dial-tile:hover { background:#ffffff30 }
.dial-label { max-width:100%; text-shadow:0 1px 5px black,0 1px 2px black }
.plain .dial-label { color:var(--ink-0); text-shadow:none }
.dial-badge { width:48px; height:48px; color:#164237; background:#fffffff2; border-radius:50%; font:600 15px 'Segoe UI',sans-serif; box-shadow:0 2px 8px #102a341a }
.dial-del { position:absolute; top:2px; right:2px; background:var(--bg-1); opacity:0 }
.dial-tile:hover .dial-del,.dial-tile:focus-within .dial-del { opacity:1 }
@media(max-width:500px) { body {padding:10px} .dial-tile {width:22%} .omni-row svg {display:none} #omniInput {font-size:14px} }
"""

PI_STYLE = """
#piPanel { position:fixed; inset:0 0 0 auto; width:min(100vw,380px); max-width:100vw; height:100dvh; max-height:100dvh; margin:0; border:none; box-shadow:-5px 0 32px #16323422; padding:20px; background:var(--bg-1); color:var(--ink-0) }
#piPanel[open] { display:flex; flex-direction:column; gap:15px }
#piPanel .card-head { display:flex; align-items:center; gap:8px }
#piPanel strong { margin-right:auto; color:var(--accent); font-size:18px }
#piPanel .btn { border-radius:20px; padding:6px 14px }
#piPanel #clearPi { background:transparent; border-color:transparent }
#piForm { display:grid; justify-items:end }
#piForm textarea { border-radius:14px; min-height:100px }
#piPanel::backdrop { background:#10223420 }
#piLog { flex:1; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere }
#piLog p { padding:10px; margin:0 0 10px; border-radius:14px }
#piLog .question { background:var(--bg-2) }
#piLog a { display:block; margin-top:12px; color:var(--accent) }
#piForm textarea { display:block; width:100%; resize:vertical; padding:12px; font:inherit; margin:0 0 10px }
#piPanel small { color:var(--ink-1) }
"""

HOME_ACTIONS = """
<div id="homeActions">
  <button class="btn" id="toggleTools" aria-expanded="false">Workspace</button>
  <button class="btn" id="wall" aria-pressed="true">Wallpaper</button>
  <button class="btn" id="askPi">✧ Ask Pi</button>
</div>
"""

PI_PANEL = """
<dialog id="piPanel" aria-label="Ask Pi">
  <div class="card-head"><strong>✧ Pi</strong><button class="btn" id="clearPi">Clear</button><button class="btn" id="closePi">Close</button></div>
  <div id="piLog" role="log"></div>
  <form id="piForm">
    <textarea class="inp-sm" rows="3" maxlength="4000" required placeholder="Ask Pi anything…" aria-label="Message Pi"></textarea>
    <button class="btn primary" type="submit">Send</button>
  </form>
  <small>Only your submitted message goes to Groq or NVIDIA NIM. Pi may retry with the other provider. Each question is independent.</small>
</dialog>
"""

PI_SCRIPT = """
const tools = document.getElementById('toggleTools');
function setTools(open) {
  document.body.classList.toggle('tools', open);
  tools.setAttribute('aria-expanded', String(open));
  tools.textContent = open ? 'Hide workspace' : 'Workspace';
}
tools.onclick = () => setTools(!document.body.classList.contains('tools'));
const wall = document.getElementById('wall');
function wallpaper(on) {
  document.body.classList.toggle('plain', !on);
  wall.setAttribute('aria-pressed', String(on));
}
wallpaper(loadSettings().wallpaper !== false);
wall.onclick = () => {
  const on = document.body.classList.contains('plain');
  wallpaper(on);
  saveSettingsPatch({wallpaper:on});
};
"""

PI_CHAT = """
const panel = document.getElementById('piPanel'), log = document.getElementById('piLog');
const piForm = document.getElementById('piForm'), draft = piForm.querySelector('textarea');
const send = piForm.querySelector('button');
let pendingPi;
function openPi() {
  if (location.protocol !== 'chrome-extension:') {
    window.open('https://browser.luminarasuite.com/#pi', '_blank', 'noopener,noreferrer');
    return;
  }
  panel.showModal();
  draft.focus();
}
document.getElementById('askPi').onclick = openPi;
document.getElementById('openPi')?.addEventListener('click', () => {
  const input = document.getElementById('omniInput');
  if (input.value && location.protocol === 'chrome-extension:') draft.value = input.value;
  openPi();
});
document.getElementById('closePi').onclick = () => panel.close();
document.getElementById('clearPi').onclick = () => {
  pendingPi?.abort();
  log.replaceChildren();
  draft.value = '';
  draft.focus();
};
draft.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    piForm.requestSubmit();
  }
};
piForm.onsubmit = async event => {
  event.preventDefault();
  const message = draft.value.trim();
  if (!message || pendingPi) return;
  const ctrl = pendingPi = new AbortController();
  const answer = el('p', '', 'Thinking…');
  log.append(el('p','question',message), answer);
  log.scrollTop = log.scrollHeight;
  send.disabled = true;
  draft.value = '';
  try {
    const response = await fetch('https://browser.luminarasuite.com/api/pi', {
      method:'POST', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
      signal:AbortSignal.any([ctrl.signal, AbortSignal.timeout(40000)]),
      headers:{'Content-Type':'application/json','X-Luminara-Client':'newtab'},
      body:JSON.stringify({message})
    });
    const data = await response.json();
    if (!response.ok || !data.answer) {
      answer.textContent = data.error || 'Pi is unavailable.';
    } else {
      answer.replaceChildren(el('small','',data.provider || 'Pi'), el('div','',data.answer));
      for (const query of data.searches || []) {
        const link = el('a','',query);
        link.href = SEARCH_TPL.replace('{searchTerms}',encodeURIComponent(query));
        link.target = '_blank';
        link.rel = 'noreferrer';
        answer.append(link);
      }
      return;
    }
  } catch {
    if (ctrl.signal.aborted) return;
    answer.textContent = 'Pi is offline. Check your connection.';
  } finally {
    pendingPi = null;
    send.disabled = false;
    log.scrollTop = log.scrollHeight;
  }
  answer.append(mkBtn('btn','Restore message',()=>{draft.value=message;draft.focus()}));
};
"""


def search_stage(favicon_uri: str) -> str:
    return f"""    <section class="hero-stage" aria-label="Intent bar">
      <h1 id="greetingTitle"><img src="{favicon_uri}" alt="" />Luminara</h1>
      <form class="omni-shell" id="omniForm">
        <div class="omni-row">
          <label class="sr-only" for="omniInput">Search the web, enter a website, or ask your AI team</label>
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
          <input class="omni-input" id="omniInput" type="text" placeholder="Search the web or enter a URL" autofocus autocomplete="off" />
          <button type="button" id="openPi" title="Ask Pi about this search">✧</button>
          <button class="btn primary" type="submit" id="omniSubmit" aria-label="Go">→</button>
        </div>
        <div class="omni-pills">
          <div class="pill-group" role="tablist" aria-label="Intent mode">
            <button type="button" class="mode-pill active" role="tab" aria-selected="true" data-mode="auto">Smart Auto</button>
            <button type="button" class="mode-pill" role="tab" aria-selected="false" data-mode="team">Ask Team</button>
            <button type="button" class="mode-pill" role="tab" aria-selected="false" data-mode="bulk">Compare URLs</button>
          </div>
          <span style="font-size:12px;color:var(--ink-2);" id="omniStatus" role="status" aria-live="polite">Private search · Local-first team</span>
        </div>
      </form>

      <article class="card reply-card" id="teamReplyCard" aria-live="polite">
        <div class="card-head">
          <span class="card-title" id="teamReplySender">Research Team</span>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn subtle" id="btnReplySetup" style="display:none;">Connect AI Provider →</button>
            <button type="button" class="btn subtle" id="btnCloseReply">Dismiss</button>
          </div>
        </div>
        <div id="teamReplyText" style="white-space:pre-wrap;"></div>
        <details id="teamReplyReceipt" style="display:none;font-size:12px;color:var(--ink-2);">
          <summary style="cursor:pointer;" id="teamReplyReceiptSummary">Work receipt</summary>
          <div id="teamReplyReceiptBody" class="mono" style="margin-top:6px;"></div>
        </details>
      </article>
    </section>"""

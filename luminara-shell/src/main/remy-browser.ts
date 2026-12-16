import type { WebContents } from "electron";
import type { Choice } from "../shared/remy";

// Runs in a separate JS world. A second evaluation must see the very same DOM nodes.
function inspect(id: string, url: string, index: number) {
  if (location.href !== url || document.visibilityState !== "visible" ||
      document.querySelector('input[type=password],input[autocomplete=one-time-code],iframe[src*="captcha" i]'))
    throw Error("Use this page manually");
  const state = globalThis as unknown as { remy?: { id: string; stamp: string; targets: Element[]; clear: () => void } };
  const targets: Element[] = [];
  const choices: Choice[] = [];
  const destinations: string[] = [];
  const add = (el: Element, action: string, label: string, href = "") => {
    choices.push({ action, label });
    targets.push(el);
    destinations.push(href);
  };
  const root = document.scrollingElement || document.documentElement;
  if (scrollY > 0) add(root, "Scroll up", "Previous screen");
  if (root.scrollHeight > scrollY + innerHeight) add(root, "Scroll down", "Next screen");
  for (const el of Array.from(document.querySelectorAll("a[href],summary,h1,h2,h3,h4,button,[role=heading]")).slice(0,500)) {
    if (choices.length >= 80) break;
    if (!(el instanceof HTMLElement) || !el.getClientRects().length ||
        el.closest("form,[inert],[hidden],[aria-hidden=true],[contenteditable],[aria-disabled=true]") ||
        el.matches(":disabled") || getComputedStyle(el).visibility !== "visible") continue;
    const label = (el.innerText || el.getAttribute("aria-label") || "").replace(/\s+/g," ").trim().slice(0,160);
    if (!label) continue;
    if (el instanceof HTMLAnchorElement) {
      if (!/^https?:$/.test(el.protocol) || el.username || el.password || el.hasAttribute("download")) continue;
      add(el,"Open in new tab",label + " · " + el.origin + el.pathname.slice(0,100),el.href);
    } else if (el.tagName === "SUMMARY" && el.parentElement instanceof HTMLDetailsElement)
      add(el, el.parentElement.open ? "Collapse" : "Expand", label);
    else if (el instanceof HTMLButtonElement && !el.form && el.hasAttribute("aria-expanded"))
      add(el, el.getAttribute("aria-expanded") === "true" ? "Collapse" : "Expand", label);
    else if (!(el instanceof HTMLButtonElement)) add(el,"Show heading",label);
  }
  const visible = Array.from(document.querySelectorAll("p,li,h1,h2,h3,h4,summary,td,blockquote")).slice(0,1200)
    .filter(el=>{const r=el.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight&&r.width>0;})
    .map(el=>(el as HTMLElement).innerText).join("\n");
  const text = (scrollY && visible || document.body?.innerText || "").slice(0,3000);
  const stamp = JSON.stringify([choices,destinations,text,scrollY,innerWidth,innerHeight]);
  if (index < 0) {
    state.remy?.clear();
    const controller = new AbortController();
    const clear = () => {
      controller.abort();
      clearTimeout(timer);
      if (state.remy?.id === id) delete state.remy;
    };
    const timer = setTimeout(clear,120000);
    for (const name of ["pointerdown","keydown","wheel","input","pagehide","visibilitychange"])
      window.addEventListener(name,clear,{capture:true,signal:controller.signal});
    state.remy = { id, stamp, targets, clear };
    return { position:scrollY, disclosures:targets.map(el=>el.tagName==="SUMMARY"), title: document.title.slice(0,160) + " · " + location.origin, text, choices };
  }
  const prior = state.remy;
  prior?.clear();
  const el = targets[index];
  if (!el || !prior || prior.id !== id || prior.stamp !== stamp || prior.targets[index] !== el)
    throw Error("Page changed");
  if (destinations[index]) return { link: destinations[index] };
  const action = choices[index].action;
  let verified = false;
  if (action.startsWith("Scroll")) {
    const before = scrollY;
    scrollBy({ top: (action === "Scroll up" ? -1 : 1)*innerHeight*0.8, behavior: "instant" });
    verified = before !== scrollY;
  } else if (action === "Show heading") {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    verified = rect.top < innerHeight && rect.bottom > 0;
  } else if (el instanceof HTMLElement) {
    if(el.tagName==="SUMMARY" && el.parentElement instanceof HTMLDetailsElement)
      el.parentElement.open=action==="Expand";
    else el.click();
    const open = el.parentElement instanceof HTMLDetailsElement ? el.parentElement.open : el.getAttribute("aria-expanded") === "true";
    verified = el.isConnected && open === (action === "Expand");
  }
  return { result: verified ? "Verified on page" : "Sent · change unconfirmed" };
}

export function browserStep(wc: WebContents, id: string, url: string, index = -1): Promise<ReturnType<typeof inspect>> {
  const args = [id,url,index].map(v => JSON.stringify(v)).join(",");
  return wc.executeJavaScriptInIsolatedWorld(1026, [{ code: "(" + inspect.toString() + ")(" + args + ")" }]);
}

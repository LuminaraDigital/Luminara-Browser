import type { WebContents } from "electron";
import { socialTarget } from "../shared/social";

// Executed in an isolated world without page-defined JS. Never read editable fields.
export function collectSocial(selector: string, kind: string, selection = false) {
  const visible = (el: Element) =>
    !el.closest("script,style,form,textarea,select,input,[contenteditable],[hidden],[inert],[aria-hidden=true],nav,aside") &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const text = (root: Element, limit: number, range?: Range) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let out = "";
    for (let i = 0; i < 5000 && out.length < limit; i++) {
      const n = walker.nextNode();
      if (!n) break;
      if (!n.parentElement || !visible(n.parentElement) || (range && !range.intersectsNode(n))) continue;
      const start = range?.startContainer === n ? range.startOffset : 0;
      const end = range?.endContainer === n ? range.endOffset : start + limit;
      out += " " + n.textContent?.slice(start, Math.min(end, start + limit)).trim();
    }
    return out.trim().replace(/\s+/g, " ").slice(0, limit);
  };
  const container = document.querySelector("main,[role=main]") ?? document.body;
  const links: string[] = [];
  const prompt = document.querySelector('[role=dialog][aria-modal=true],dialog[open],iframe[src*="captcha"]');
  if (
    container.closest("[aria-hidden=true],[inert],[hidden]") ||
    (prompt && !prompt.contains(container) && visible(prompt))
  ) {
    return {
      url: location.href,
      title: document.title.slice(0, 240),
      textExcerpt: "",
      notice: "",
      links,
      captured: true,
      blocked: true,
    };
  }
  if (selection) {
    const selected = window.getSelection();
    const range = selected?.rangeCount === 1 && !selected.isCollapsed ? selected.getRangeAt(0) : null;
    const root = range?.commonAncestorContainer;
    const element = root instanceof Element ? root : root?.parentElement;
    const excerpt = range && element && container.contains(element) ? text(element, 1400, range) : "";
    const notice = text(document.querySelector("[role=dialog]") ?? container, 320);
    return { url: location.href, title: document.title.slice(0, 240), textExcerpt: excerpt, notice, links, captured: true };
  }
  for (const a of Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href]")).slice(0, 200)) {
    if (visible(a) && a.href.length < 2048) links.push(a.href);
  }
  let excerpt = "";
  const selectors = selector.split(",").map((s) => s.trim());
  if (kind === "profile") {
    const bio = selectors.filter((s) => /bio|user-info|UserDescription|top-card|description-preview|channel-header/.test(s));
    selectors.splice(0, selectors.length, ...bio, "header", "h1");
    if (selector.includes("UserDescription")) selectors.unshift('[class*="--profile-avatar-size"] > .whitespace-pre-wrap');
  }
  for (const pick of selectors) {
    const blocks = Array.from(container.querySelectorAll(pick)).slice(0, 24).filter(visible);
    if (!blocks.length) continue;
    if (kind === "post" && pick === "[data-testid=tweetText]" && blocks.length > 1) {
      const selected = blocks.find((el) =>
        Array.from(el.closest("article")?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? []).some(
          (a) => a.origin === location.origin && a.pathname === location.pathname && a.querySelector("time"),
        ),
      );
      if (!selected) break;
      blocks.splice(0, blocks.length, selected);
    }
    const parts = blocks.slice(0, kind === "search" ? 8 : 1).map((el) => text(el, kind === "search" ? 174 : 1400));
    if (parts.join("").length >= 12) {
      excerpt = parts.join("\n").slice(0, 1400);
      break;
    }
  }
  const notice = text(document.querySelector("[role=dialog]") ?? container, 320);
  return { url: location.href, title: document.title.slice(0, 240), textExcerpt: excerpt, notice, links, captured: true };
}
export async function readSocial(wc: WebContents, url: string, selection: boolean, current: () => boolean, budget: number) {
  const target = socialTarget(new URL(url));
  if (!target || wc.isDestroyed() || wc.getURL() !== url) return null;
  const args = JSON.stringify([target.site.selector, target.kind, selection]);
  const code = "(" + collectSocial.toString() + ")(..." + args + ")";
  const frame = wc.mainFrame;
  const end = performance.now() + budget;
  // Retry only a blank render, checking the live grant and document on each pass.
  const valid = () => current() && !wc.isDestroyed() && wc.mainFrame === frame && wc.getURL() === url;
  while (valid()) {
    const result = (await wc.executeJavaScriptInIsolatedWorld(1004, [{ code }])) as ReturnType<typeof collectSocial>;
    if (!result || !valid() || result.url !== url) return null;
    if (selection || result.blocked || result.textExcerpt || result.notice || performance.now() + 400 >= end) return result;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return null;
}

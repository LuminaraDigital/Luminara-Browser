import { createHash, randomUUID } from "node:crypto";
import type { ShellRuntimeContext } from "./ipc-handlers";
import { socialTarget, related } from "../shared/social";
import { readSocial } from "./social-capture";
import { webAddress, type Reading, type Target } from "../shared/board";

export function observe(
  url: string,
  title: string,
  text: string,
  gap = "",
  notice = "",
  links: string[] = [],
  selection = false,
): Reading {
  const u = new URL(url);
  const social = socialTarget(u);
  const adapter = social
    ? social.site.name + " " + (social.kind ?? "page") + (selection ? " selection v1" : " v3")
    : "Page text v1";
  let excerpt = text.trim().slice(0, 1400);
  if (!gap && social) {
    const message = notice || excerpt;
    if (/log in to (see|continue|view)|sign (up|in) to (see|continue|view)|登录后|请先登录/i.test(message))
      gap = "Sign in yourself to continue";
    else if (/try again later|too many requests|rate limit exceeded|操作频繁|访问过于频繁/i.test(message))
      gap = "Rate limited. Try later";
    else if (
      /page isn't available|post has been removed|(?:page|post|content|video|account) (?:is )?(?:currently )?not available|内容已删除|页面不存在/i.test(
        message,
      ) ||
      (!excerpt && /^not available\b/i.test(message))
    )
      gap = "Source unavailable";
    else if (selection && excerpt.length < 12) gap = "Highlight at least 12 visible characters outside editable fields";
    else if (!excerpt && /验证码|安全验证|访问验证|captcha|verify (?:you|that)|unusual traffic/i.test(title + " " + message))
      gap = "Verification required. Review the source tab and retry";
    else if (!excerpt && !message) gap = "No visible text loaded. Open the source tab and retry when ready";
    else if (!social.kind || excerpt.length < 12)
      gap = "Could not identify public content. Open a post, profile or results page.";
  }
  if (!gap && !excerpt) gap = "No readable text";
  if (gap) excerpt = "";
  const hash = createHash("sha256")
    .update(JSON.stringify([adapter, url, title, excerpt]))
    .digest("hex");
  return {
    title: (title || u.hostname).slice(0, 240),
    excerpt,
    adapter,
    gap,
    hash,
    at: new Date().toISOString(),
    links: gap ? [] : related(url, links),
  };
}

export class BoardReads {
  private grants = new Map<string, { epoch: number; space: string; until: number; targets: Target[] }>();
  private cooling = new Map<string, number>();
  private busy = new Set<string>();
  constructor(
    private ctx: ShellRuntimeContext,
    private now = Date.now,
  ) {}
  grant(space: string, targets: Target[]) {
    const state = this.ctx.getState();
    const tabs = this.ctx.getTabManager().listTabs();
    if (
      space !== state.activeSpaceId ||
      !Array.isArray(targets) ||
      !targets.length ||
      targets.length > 5 ||
      new Set(targets.map((t) => t.url)).size !== targets.length ||
      targets.some(
        (t) => !webAddress(t.url) || !tabs.some((tab) => tab.spaceId === space && tab.id === t.id && tab.url === t.url),
      )
    )
      throw Error("Invalid targets");
    this.grants.clear();
    const id = randomUUID();
    this.grants.set(id, { epoch: state.spaceEpoch, space, until: this.now() + 30000, targets: targets.slice() });
    return id;
  }
  revoke(id: string) {
    this.grants.delete(id);
  }
  purgeSpace(space: string) {
    for (const [id, g] of this.grants) {
      if (g.space === space) this.grants.delete(id);
    }
    const prefix = `${JSON.stringify(space)},`;
    for (const key of this.cooling.keys()) {
      if (key.slice(1).startsWith(prefix)) this.cooling.delete(key);
    }
  }
  async read(id: string, tabId: string) {
    const g = this.grants.get(id);
    const valid = () =>
      g &&
      this.grants.get(id) === g &&
      this.now() < g.until &&
      this.ctx.getState().spaceEpoch === g.epoch &&
      this.ctx.getState().activeSpaceId === g.space;
    const target = g?.targets.find((t) => t.id === tabId);
    if (!g || !target || !valid() || this.busy.size >= 2 || this.busy.has(tabId)) throw Error("Read unavailable");
    const { url } = target;
    const key = JSON.stringify([g.space, new URL(url).origin]);
    const gap = (reason: string) => observe(url, "", "", reason);
    const tabs = this.ctx.getTabManager();
    const available = () =>
      tabs.listTabs().some((t) => t.spaceId === g.space && t.id === tabId && t.url === url && !t.loading && !t.hibernated);
    g.targets = g.targets.filter((t) => t !== target);
    if ((this.cooling.get(key) ?? 0) > this.now()) return gap("Rate limited. Try later");
    if (!available()) return gap("Page changed, sleeping or closed");
    this.busy.add(tabId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const wc = tabs.getTabWebContents?.(tabId);
      const selection = target.selection === true;
      const social = socialTarget(new URL(url));
      const slow = !selection && social && ["YouTube", "WeChat"].includes(social.site.name);
      const budget = Math.min(slow ? 17000 : 8000, g.until - this.now());
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budget);
      });
      if (selection && (!wc || !social?.kind)) return gap("Selection unavailable");
      const read =
        wc && social
          ? readSocial(
              wc,
              url,
              selection,
              () => !!timer && !!valid() && available(),
              Math.min(budget - 500, slow ? 15000 : 3200),
            )
          : tabs.readTabSnapshot(tabId);
      const snap = await Promise.race([read.catch(() => null), timeout]);
      if (!valid()) throw Error("Read revoked");
      if (!available() || !snap?.captured || snap.url !== url) return gap("Page unavailable. Reopen and retry");
      if ("blocked" in snap && snap.blocked) return gap("Page hidden behind a prompt. Review the source tab and retry");
      const result =
        "notice" in snap
          ? observe(url, snap.title, snap.textExcerpt, "", snap.notice, snap.links, selection)
          : observe(url, snap.title, snap.textExcerpt);
      if (result.gap.startsWith("Rate limited")) this.cooling.set(key, this.now() + 60000);
      return result;
    } finally {
      clearTimeout(timer);
      timer = undefined;
      this.busy.delete(tabId);
    }
  }
}

type Site = {
  name: string;
  hosts: string[];
  post: RegExp;
  profile: RegExp;
  discovery: RegExp;
  search: string;
  selector: string;
};
export const sites: Site[] = [
  {
    name: "Instagram",
    hosts: ["instagram.com"],
    post: /^\/(?:p|reel|tv)\/[\w-]+\/?$/,
    profile: /^\/(?!accounts|direct|explore|settings|reels|stories)[\w.]+\/?$/,
    discovery: /^\/explore(?:\/|$)/,
    search: "https://www.instagram.com/explore/search/keyword/?q=",
    selector: "article h1, article [dir=auto], article",
  },
  {
    name: "X",
    hosts: ["x.com", "twitter.com"],
    post: /^\/(?:[\w]+|i\/web)\/status\/\d+\/?$/,
    profile: /^\/(?!i$|messages|settings|compose|home|notifications|login|search|explore)\w+\/?$/,
    discovery: /^\/(?:search|hashtag|explore)(?:\/|$)/,
    search: "https://x.com/search?q=",
    selector: "[data-testid=tweetText], [data-testid=UserDescription], article",
  },
  {
    name: "LinkedIn",
    hosts: ["linkedin.com"],
    post: /^\/(?:posts|feed\/update|pulse|articles)\/[^/]+/,
    profile: /^\/(?:in|company|school)\/[^/]+\/?$/,
    discovery: /^\/search\/results\//,
    search: "https://www.linkedin.com/search/results/content/?keywords=",
    selector: ".update-components-text, .feed-shared-update-v2, .top-card-layout, article",
  },
  {
    name: "TikTok",
    hosts: ["tiktok.com"],
    post: /^\/@[^/]+\/(?:video|photo)\/\d+/,
    profile: /^\/@[^/]+\/?$/,
    discovery: /^\/(?:search|tag)(?:\/|$)/,
    search: "https://www.tiktok.com/search?q=",
    selector: "[data-e2e=video-desc], [data-e2e=user-bio], [data-e2e=search-card-desc], article",
  },
  {
    name: "Douyin",
    hosts: ["douyin.com"],
    post: /^\/(?:video|note)\/\d+/,
    profile: /^\/user\/[^/]+/,
    discovery: /^\/search\//,
    search: "https://www.douyin.com/search/",
    selector: "[data-e2e=video-desc], [data-e2e=user-info], article",
  },
  {
    name: "Xiaohongshu",
    hosts: ["xiaohongshu.com"],
    post: /^\/(?:explore|discovery\/item)\/[\w-]+/,
    profile: /^\/user\/profile\/[\w-]+/,
    discovery: /^\/(?:search_result|explore)\/?$/,
    search: "https://www.xiaohongshu.com/search_result?keyword=",
    selector: "#detail-desc, .note-content, .user-info, .note-item",
  },
  {
    name: "WeChat",
    hosts: ["mp.weixin.qq.com", "weixin.sogou.com"],
    post: /^\/s(?:\/|$)/,
    profile: /^\/mp\/profile_ext/,
    discovery: /^\/weixin/,
    search: "https://weixin.sogou.com/weixin?type=2&query=",
    selector: "#js_content, #activity-name, .news-list .txt-box, .news-box",
  },
  {
    name: "YouTube",
    hosts: ["youtube.com"],
    post: /^\/(?:watch$|shorts\/|live\/)/,
    profile: /^\/(?:@|channel\/|c\/)/,
    discovery: /^\/results/,
    search: "https://www.youtube.com/results?search_query=",
    selector: "#description-inline-expander, #description, ytd-video-renderer, yt-description-preview-view-model, #channel-header",
  },
  {
    name: "GitHub",
    hosts: ["github.com"],
    post: /^\/[\w.-]+\/[\w.-]+(?:\/(?:issues|pull|discussions)\/\d+)?\/?$/,
    profile: /^\/[\w-]+\/?$/,
    discovery: /^\/search/,
    search: "https://github.com/search?q=",
    selector: "article.markdown-body, .comment-body, .user-profile-bio",
  },
  {
    name: "Podcasts",
    hosts: ["podcasts.apple.com", "bidclub.ai"],
    post: /\/(?:podcast|episode)\//,
    profile: /\/(?:artist|channel)\//,
    discovery: /\/search/,
    search: "https://podcasts.apple.com/us/search?term=",
    selector: ".show-info__description, [data-testid=description], .product-description, article",
  },
];
export function socialTarget(url: URL) {
  const site = sites.find((s) =>
    s.hosts.some((h) => url.hostname === h || url.hostname === "www." + h || url.hostname === "m." + h),
  );
  if (!site) return null;
  const p = url.pathname;
  if (
    site.name === "GitHub" &&
    /^\/(?:settings|notifications|login|logout|sessions|account|dashboard|orgs|marketplace|explore|new|codespaces|copilot|inbox|pulls|issues)(?:\/|$)/i.test(
      p,
    )
  )
    return { site, kind: null };
  const kind = site.discovery.test(p) ? "search" : site.post.test(p) ? "post" : site.profile.test(p) ? "profile" : null;
  return { site, kind };
}
export function related(source: string, urls: string[]) {
  const parent = new URL(source);
  const site = socialTarget(parent)?.site;
  if (!site) return [];
  const result = new Set<string>();
  for (const raw of urls.slice(0, 80)) {
    try {
      const url = new URL(raw);
      const match = socialTarget(url);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        match?.site !== site ||
        !match.kind ||
        match.kind === "search"
      )
        continue;
      const keep = new URLSearchParams();
      for (const key of ["v", "i", "__biz", "mid", "idx", "sn"]) {
        const value = url.searchParams.get(key);
        if (value && /^[\w=-]{1,128}$/.test(value)) keep.set(key, value);
      }
      url.search = keep.toString();
      url.hash = "";
      if (url.pathname === parent.pathname && url.search === parent.search) continue;
      if (url.href.length <= 512) result.add(url.href);
      if (result.size === 8) break;
    } catch {
      continue;
    }
  }
  return [...result];
}

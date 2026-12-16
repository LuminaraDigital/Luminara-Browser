import type { MemoryEntry, TabRecord } from "../shared/types";

export function sourceHost(url: string) {
  try { return new URL(url).host || "Local page"; }
  catch { return "Unknown site"; }
}

// Merge only exact addresses. Query strings and fragments may identify different documents.
export function recallPages(tabs: TabRecord[], memories: MemoryEntry[], query: string) {
  const saved = new Map(memories.map(page => [page.url, page]));
  const open = new Set(tabs.map(tab => tab.url));
  const words = query.toLowerCase().trim().split(/\s+/);
  const rows = [
    ...tabs.map(tab => ({
      id: tab.id, tab: true, url: tab.url, title: tab.title || sourceHost(tab.url),
      note: (tab.hibernated ? "Sleeping · " : "Open · ") + sourceHost(tab.url),
      snippet: saved.get(tab.url)?.snippet ?? "", savedTitle: saved.get(tab.url)?.title
    })),
    ...memories.filter(page => !open.has(page.url)).map(page => ({
      id: page.id, tab: false, url: page.url, title: page.title || page.domain,
      note: page.domain, snippet: page.snippet, savedTitle: page.title
    }))
  ];
  return rows.filter(page => {
    const index = [page.title, page.url, page.note, page.savedTitle, page.snippet].join(" ").toLowerCase();
    return words.every(word => index.includes(word));
  });
}

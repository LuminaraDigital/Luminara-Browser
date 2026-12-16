import type { SearchEngine } from "./types";

// Always send a search query, even when the question looks like a URL.
export function researchSearchUrl(trimmed: string, engine: SearchEngine): string {
  const encoded = encodeURIComponent(trimmed);
  switch (engine) {
    case "kagi":
      return `https://kagi.com/search?q=${encoded}`;
    case "brave":
      return `https://search.brave.com/search?q=${encoded}`;
    case "google":
      return `https://www.google.com/search?q=${encoded}`;
    default:
      return `https://duckduckgo.com/?q=${encoded}`;
  }
}

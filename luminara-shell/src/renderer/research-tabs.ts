import type { TabRecord } from "../shared/types";

export function buildWorktreeUrls(activeTab: TabRecord | null, spaceName: string): string[] {
  const topic = activeTab?.title
    ? activeTab.title.replace(/\s[-|â€“â€”].*$/, "").trim().slice(0, 60)
    : `${spaceName} overview`;
  return [`${topic} comparison pricing`, `${topic} independent reviews`];
}

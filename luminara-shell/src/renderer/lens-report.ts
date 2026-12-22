import type { LiveLensRow, LiveLensTable } from "../shared/types";

const fields = ["title", "prices", "ratings", "summary", "wordCount", "webMcpTools"] as const;

function observations(row: LiveLensRow) {
  if (!row.captured) return null;
  return {
    title: row.title, prices: row.prices, ratings: row.ratings, summary: row.summary,
    wordCount: row.wordCount, webMcpTools: row.webMcpTools
  };
}

function uniqueUrls(rows: LiveLensRow[]) {
  const urls = new Map<string, LiveLensRow | null>();
  for (const row of rows) urls.set(row.url, urls.has(row.url) ? null : row);
  return urls;
}

export function lensReport(table: LiveLensTable, pinned: LiveLensTable | null) {
  const baseline = pinned?.spaceId === table.spaceId ? pinned : null;
  const previous = new Map(baseline?.rows.map(row => [row.tabId, row]));
  const savedUrls = uniqueUrls(baseline?.saved ? baseline.rows : []);
  const currentUrls = uniqueUrls(table.rows);
  const results = table.rows.map(row => {
    const old = previous.get(row.tabId) ?? (currentUrls.get(row.url) && savedUrls.get(row.url));
    const before = old?.url === row.url ? observations(old) : null;
    const current = observations(row);
    const changes = before && current ? fields.filter(key =>
      JSON.stringify(Array.isArray(before[key]) ? [...before[key]].sort() : before[key]) !==
      JSON.stringify(Array.isArray(current[key]) ? [...current[key]].sort() : current[key])
    ).map(key => ({ field: key, before: before[key], after: current[key] })) : [];
    const status = row.hibernated ? "Sleeping" : !current ? "Unavailable"
      : !baseline ? "Captured" : !old ? "New tab" : old.url !== row.url ? "Navigated"
      : !before ? "No prior reading" : changes.length ? "Changed" : "Unchanged";
    return { tabId: row.tabId, url: row.url, status, current, changes };
  });
  return {
    schema: "luminara.lens/v1",
    generatedAt: new Date(table.generatedAt).toISOString(),
    baselineAt: baseline ? new Date(baseline.generatedAt).toISOString() : null,
    results
  };
}

// Keep gaps and unfamiliar states visible. Only a comparable reading can be skipped.
export function lensReview(report: ReturnType<typeof lensReport>, hideUnchanged: boolean) {
  const review = report.baselineAt ? report.results.filter(result => result.status !== "Unchanged") : report.results;
  return {
    unchangedCount: report.results.length - review.length,
    results: hideUnchanged ? review : report.results
  };
}

export function priceSignals(table: LiveLensTable, baseline: LiveLensTable) {
  const signals = new Map<string, string>();
  for (const result of lensReport(table, baseline).results) {
    const price = result.changes.find(change => change.field === "prices");
    if (!price || !Array.isArray(price.before) || !Array.isArray(price.after) ||
        price.before.length !== 1 || price.after.length !== 1) continue;
    const unit = (value: string) => value.replace(/[0-9,.]+/, "#").replace(/\s/g, "");
    if (unit(price.before[0]) === unit(price.after[0])) {
      signals.set(result.tabId, JSON.stringify([result.url, price.before, price.after]));
    }
  }
  return signals;
}

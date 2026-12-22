import { useState } from "react";
import { sites } from "../../shared/social";

export function SocialSearch({ space }: { space: string }) {
  const [query, setQuery] = useState("");
  const [site, choose] = useState(sites[0]);
  const [status, say] = useState("");
  return (
    <details>
      <summary>Find social posts, profiles and podcasts</summary>
      <div className="work-row">
        <select
          aria-label="Search platform"
          value={site.name}
          onChange={(e) => choose(sites.find((s) => s.name === e.target.value)!)}
        >
          {sites.map((s) => (
            <option key={s.name}>{s.name}</option>
          ))}
        </select>
        <input
          aria-label="Public search terms"
          className="field-input"
          maxLength={240}
          placeholder="Search terms"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          className="btn-ghost"
          disabled={!query.trim()}
          onClick={async () => {
            try {
              await window.luminaraShell.openTab(space, site.search + encodeURIComponent(query.trim()), null, true);
              say("Search opened in a background tab. Select the page below once it loads.");
            } catch {
              say("Could not open this search.");
            }
          }}
        >
          Search {site.name} in a new tab
        </button>
      </div>
      <small>The selected site receives these terms in this Space. Your research question stays here.</small>
      <div role="status">{status}</div>
    </details>
  );
}

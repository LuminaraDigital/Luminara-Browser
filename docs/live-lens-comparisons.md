# Comparing research across visits

Open **Compare tabs**, select **Pin baseline**, then revisit the open pages. Return to Live Lens or select **Refresh** to read their current state. Refresh does not reload websites. JSON exports only visible rows, including full URLs which may contain sensitive parameters. Inspect the file before sharing.

The pinned baseline includes all rows, even when filtered. Clearing it, changing Spaces or restarting the shell discards the active selection. A URL change in the same tab breaks the comparison. Missing reads and sleeping tabs have no current observations.

**Save snapshot** stores all successfully read HTTP and HTTPS tabs, including full URLs, under the current Space. Local OS encryption must be available. Each Space keeps up to ten snapshots within 4 MiB. Saving an eleventh replaces the oldest. Open **Review saved snapshots** to inspect, export or delete them offline. Choose **Use as baseline** to compare a reopened page when its exact URL appears once in both sets. Duplicate URLs require matching tab IDs.

**Watch prices** checks visible Live Lens sessions every 30 seconds. A message appears after two consecutive readings show the same change from the selected baseline. Each reading must have a single price with matching currency and billing units. Manual refreshes also count. Leaving Live Lens or selecting another baseline stops the watch. Static pages need a reload by the user. The watch sends no notifications outside Live Lens.

## Design review through 2036

The reference workflow submits many pages for one structured result. Luminara already reads open tabs. The extra user task is answering “which values changed since I checked?” without saving and manually joining two spreadsheets.

The local comparison uses no model or extra page requests. An engine replacement needs to provide the same observations. The v1 JSON report carries capture times, source URLs, current observations and before/after values for changed fields. Keep a v1 reader or converter when introducing incompatible formats. Import is future work.

The extractor samples the first 60,000 characters of rendered body text, up to six distinct price matches and four rating matches. If visible price patterns are absent it looks for product metadata with currency codes. The table labels these values. Reordering detected prices alone does not count. A redesign can move a value outside the sample. “Unchanged” covers only the compared fields. A missing match does not establish that an offer ended.

Before adding automatic alerts, benchmark against labelled page pairs with rearranged content, missing readings and real price changes. Require zero false price alerts for unreadable or navigated tabs and measure review time against manually comparing two CSV exports.

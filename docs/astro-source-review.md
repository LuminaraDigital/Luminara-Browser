# Checking an answer against selected tabs

Reviewed 16 December 2026 with a horizon through 2036. Repeat annually and whenever the engine, provider interface, extractor or export format changes.

## What we learned from Astro

Astro's [README](https://github.com/Blueturboguy07/Astro/tree/ee47bcdf51c1176c2148c8a9599d3755fe88079a) describes research with citations and multiple models sharing search results. We did not run Astro or benchmark those claims. Its [citation parser](https://github.com/Blueturboguy07/Astro/blob/ee47bcdf51c1176c2148c8a9599d3755fe88079a/packages/browseros-agent/apps/app/screens/simplicity/MessageRenderer/citationParser.ts) deduplicates valid numeric indices within a group and discards out-of-range ones. The [root license](https://github.com/Blueturboguy07/Astro/blob/ee47bcdf51c1176c2148c8a9599d3755fe88079a/LICENSE) is AGPL v3. We reused no code, prompts, assets or dependencies.

Luminara already offers multi-tab research. A second research drawer would duplicate tab selection. The gap was that a list of titles couldn't tell a reader what the model saw before a page changed or closed.

## Try it

Select pages in Team chat, ask a question and expand **Work receipt**. Open a row to see the text prepared for that turn. Compare it with the answer, even after closing the original tab. Skipped selections and unknown markers appear beside the receipt. Re-select and retry if an important page was missing.

Only literal markers like `[S1]` count. Numbers restart each turn. A quoted marker, a stale reference from history or a misleading page can produce a match. A match establishes only that an input exists. A provider may ignore the format. “No marker” means the answer lacks that label. Local fallback can use additional snapshot fields beyond the displayed model context.

## Durability and control

- Engine changes only require an adapter for the existing page snapshot fields. Missing, sleeping and failed captures contribute no source text. A redesigned page can still produce incomplete text. The excerpt covers at most 700 characters and a successful capture does not establish completeness.
- Without a provider the on-device reader still works on loaded pages. Reviewing existing answers and exporting require no network. No extra page requests, permissions, approval changes or model calls were added.
- The existing Space filter and six-tab limit apply before processing. Receipts stay in renderer memory with each Space and bot's chat until the shell reloads or exits. Closing tabs or switching Spaces does not erase them. Chat history sends message content without receipt objects. Existing provider retention still applies.
- **Export sources and answer** saves one turn as `luminara.chat-sources/v1` JSON. The file includes preparation time, answer, labeled context, marker flags, skipped count and unmatched markers. URL labels omit credentials, queries and fragments. Paths, titles, text and answers may still contain secrets. Delete exported copies separately. Read offline with any JSON reader. Preserve a v1 converter for future formats. There is no re-import.

## Evidence and next decision

Offline regression tests cover unavailable and sleeping pages, URL minimization, excerpt limits and fallback numbering. Electron fixtures exercise six of seven selected pages, duplicate unknown markers, ordinary bracketed numbers and receipt expansion. The native save dialog and third-party model behavior remain unverified.

Benchmark 30 paired tasks against title-only receipts, including duplicate titles, changed pages and missing sources. Measure median time to locate the supporting passage and the fraction of unsupported claims accepted. Expand to inline navigation only if lookup is at least 25% faster without lower accuracy. Retire marker badges if unsupported claims are accepted more often, keeping the original input text accessible. These are proposed thresholds, not measured gains.

## Second review, 16 December 2026

Astro's [deep research tool](https://github.com/Blueturboguy07/Astro/blob/ee47bcdf51c1176c2148c8a9599d3755fe88079a/packages/browseros-agent/apps/server/src/tools/search/deep-research.ts) skips previously seen normalized URLs. Selected tabs can show different prices at the same URL or repeat text across domains. Luminara preserves every selection and flags exact matches among the first 700 characters of captured text. I chose a minimum trimmed length of 40 to skip short labels. Shared menus can match. Changes in layout or extraction can hide matches. This cannot establish independent corroboration.

The optional v1 matchingExcerpts field contains groups of markers only. The same offline, Space, export and deletion rules apply. No additional storage, requests or permissions. Test with syndicated stories, distinct prices and common navigation. Keep grouping if reviewers spot repeated passages at least 20% faster across 30 tasks without misclassifying more distinct articles. Otherwise move it out of the summary and reassess the threshold.

### Candidates for later trials

- [Council](https://github.com/Blueturboguy07/Astro/blob/ee47bcdf51c1176c2148c8a9599d3755fe88079a/packages/browseros-agent/apps/server/src/lib/simplicity/agents/council/index.ts) shares retrieval across models and isolates failures. Test an explicit second opinion on the same frozen input. Require a preview and user choice before sharing with a second provider. Keep each answer exportable if the other fails. Expand only if users catch more errors per minute than with one answer.
- [Idle handling](https://github.com/Blueturboguy07/Astro/blob/ee47bcdf51c1176c2148c8a9599d3755fe88079a/packages/browseros-agent/apps/server/src/lib/simplicity/agents/council/idle-limit.ts) limits waits between stream events. Luminara currently waits for whole replies. Trial a user-selected deadline with local recovery, separate from Stop. Require all simulated stalls to recover within two seconds of the deadline with no retries or late overwrites.

These trials are proposals. Only source inspection was performed upstream. The same licensing review applies.

## Model Council implementation, 16 December 2026

The first trials above are now implemented in the Team drawer. Luminara already had parallel tab worktrees and chat with selected pages. Council addresses a different task. Can the reader spot a conflict, identify the words each reviewer used and revisit the claim after adding evidence?

1. Open **Model Council**. Capture selected HTTP or HTTPS tabs in this Space or import a research JSON file. Review the displayed titles, paths, timestamps and first 1,400 characters. This is a separate snapshot from ordinary chat. Each row is frozen. Unavailable captures are skipped.
2. Ask one yes/no question. Enter two or three different model IDs from the configured provider. Confirm the destination and deadline. **Send** makes one independent request per ID with the same numbered evidence. No earlier answer, chat transcript or bot history goes along. The provider may charge per call and may route aliases to one underlying model. IDs alone cannot establish independence.
3. Compare each stance and reason. An opposing yes and no takes precedence over abstentions or failures. Two matching votes with a missing or uncertain third give partial agreement. One decisive answer alone stays unresolved. Malformed replies remain readable without voting. Exact quotes of 12 or more characters must occur in the referenced excerpt from that round. This checks the text only. Opposing answers that quote identical words deserve particular scrutiny.
4. **Use follow-up** loads a proposed question for editing. **Investigate locally** shows up to three sentences ranked by distinct question words. Repeated excerpts count once. Its simple word splitting has limited coverage across languages. The separate search button sends the edited question to the chosen search engine. Review suggested wording for private details before searching. Reopen Council and add relevant tabs. Each round needs a new send action. There is no unattended web crawling.
5. **Revisit question** repeats the wording. For an identical question and provider label, compare the latest earlier round and highlight changed positions by model ID. The number of excerpts identifies the evidence prefix for each round. A change does not establish why an answer moved. Provider labels can span different endpoints or model revisions.

### Failure, privacy and portability

The existing trusted shell IPC, active Space checks and provider client handle capture and review. No page action privileges or automatic alternate provider were added. Configuration changes that alter the destination require a fresh send. Provider retention and billing may continue after cancellation. A deadline of 15, 45, 90 or 180 seconds applies separately to each whole reply. The default is 45 seconds. Closing Council or changing tabs stops unfinished calls. Completed answers and frozen excerpts remain in renderer memory per Space. Offline keyword matches appear after failures. There is no automatic retry or partial token recovery.

Export before clearing or reloading. Clear session removes Council's in-memory copy and question draft. It leaves ordinary chat, external provider records and exported copies alone. Delete exported files separately. A reload or restart drops unsaved sessions. Each Space holds one session of up to six sources and ten rounds. These initial bounds limit request size and memory. To import into an occupied Space, export and clear first.

The plain JSON schema luminara.research/v1 contains ordered sources, questions, times, provider labels, model IDs, statuses and reply text. Pending imports become stopped. Imports are untrusted, limited to 4 MB and never initiate calls. The user can deliberately transfer a file to another Space. Imported data can be edited and has no authenticity guarantee. Queries, fragments and URL credentials are stripped from captured locations. Paths, page text, questions and replies can still contain private data. No provider settings are restored. Preserve the v1 reader or ship a converter before a breaking change.

The extraction adapter can change with the browser engine. Site redesigns can replace useful passages with menus. Inspect the captured text and recapture as necessary. Offline review and export survive provider loss and changes to the original pages. A future adapter must preserve source order and the answer format or keep unstructured responses visible.

### Verification and rollout

Electron fixtures exercise capture, missing provider response, disagreement, follow-up, stop with a completed sibling, JSON bytes through the file input, clearing and Space isolation. Unit tests cover uncertainty, malformed responses, wrong-round citations, repeated excerpts, identical quotes and changed votes. A separate loopback stall returned timeout after 15.004 seconds with one request. Inactive Space and stale destination requests were rejected. The operating system save dialog, commercial models, billing and real search results were not exercised.

Before adding automatic research or paid cross-provider routing, compare 30 blinded questions against single-model chat. Require at least 20% more correctly identified unsupported claims per minute, no increase in accepted false claims and zero unapproved calls. Retire the agreement headline if it makes users more likely to accept false claims. Retain individual replies and quotes. Reassess annually and after engine, model or schema changes.

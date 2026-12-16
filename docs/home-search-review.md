# Home search and motion review, December 2026 through December 2036

The task is to resume work in the right Space, choose a destination before submitting and control what the selected agent can read. Previously Home showed four recent items, dispatched certain prefixes silently and offered no source picker. The command palette already searches across Spaces. Keep that intentional cross-Space path separate.

## Source register

I inspected the supplied 21st.dev preview frames and exposed controls with computer use on 16 December 2026. The links below use each supplied preview path. Observations describe rendered demos. Labels such as Live and Generating are demo claims. They establish no actual agent execution, privacy, speed or compatibility. Source code and individual licenses were not verified. No component code, package, screenshot, or artwork was imported. The two landscapes were generated for this project and encoded locally as WebP.

| Demo | Observed | Decision for Luminara |
| --- | --- | --- |
| [Jahed prompt box](https://21st.dev/@jahed/components/ai-prompt-box) | Dark two-row field with utilities and separate action | Place destinations below the text and action. Omit file and microphone permissions. |
| [Anark input](https://21st.dev/@anark17r/components/ai-thiking-orb-and-input) | Fine multicolor rim and arrow. Could not confirm the thinking transition. | Delineate keyboard focus and identify the receiving agent before sending. |
| [AI loader](https://21st.dev/@beratberkayg/components/ai-loader) | Blue ring around generating text | Show motion alongside the actual pending request and retain Stop. |
| [HextaUI chat](https://21st.dev/@preetsuthar17/components/ai-chat-input) | Single light field with trailing microphone and action | Keep a single-line Enter path. Use explicit tab selection for context. |
| [AI planning](https://21st.dev/@arunjdass/components/ai-planning) | Connected tasks with elapsed times and expanded active detail | Reuse Team mode and real receipts. No estimated steps or invented timings. |
| [3D globe](https://21st.dev/@manuarora700/components/3d-globe) | Earth with portrait markers | No geographic browsing task. Use local scenery without geolocation or map infrastructure. |
| [Orb avatar](https://21st.dev/@odysseyui/components/components-primitives-avatar) | Small blue face with a halo | Keep the interactive emblem. A second mascot duplicates identity. |
| [Domain Stack](https://21st.dev/@ziegfiroyt/components/browser28) | Overlapping domain bars | Keep readable rows for simultaneous comparison and tab activation. No decorative lock signal. |
| [Dock](https://21st.dev/@ibelick/components/dock) | Compact grouped round shortcuts | Preserve all four quick launches with labels and pointer or keyboard feedback. |
| [Wireframe globe](https://21st.dev/@moazamtrade/components/wireframe-dotted-globe) | Dot map and rotation and zoom hints | Preserve normal scrolling. Drift pans in opposing directions behind the content. |
| [Limelight](https://21st.dev/@jahed/components/limelight-nav) | Spotlight aligned to selected icon | Anchor the rail selection with a colored edge and expose pressed states on Home. |
| [Tubes](https://21st.dev/@jod49034/components/tubes-curor) | Pointer motion produced luminous trails | Keep pointer feedback on controls to avoid obscuring content. |
| [Live orb](https://21st.dev/@radiumcoders/components/live-orb) | Three faces and customization controls including a WebGL variant | Use a small CSS status light backed by request state. Avoid a persistent WebGL context. |
| [Computer View](https://21st.dev/@aadixc0de/components/computer-view) | Step thumbnails, scrubber and takeover label | Preserve existing takeover, approvals and receipts. Recording screens would create new sensitive data. |
| [Searchbar](https://21st.dev/@goosen-x/components/gooseui-searchbar) | Compact city search field. Filtering unconfirmed. | Search local titles, URLs and saved excerpts with unordered words and an explicit empty state. |

## Failure and migration checks

* Engine change. Home uses packaged files and CSS. Missing images leave a dark base. A missing animation or reduced motion leaves Fjord visible. Plain removes the images. Scene choice is the validated profile setting homeScene. Select Drift to reset. Missing or unknown values default to Drift. Storage failure shows Session only. Recheck the shell file origin and encryption APIs at each Electron upgrade.
* Provider loss. Recall, tab switching, backgrounds and JSON export operate locally with unlocked data. Web navigation and remote generation need connectivity. The existing Team drawer reports errors or local fallback. A provider outage must never send Recall text to a provider. Plan and Execute reuse the existing request mode and confer no new tool authority.
* Site redesign. Recall reads stored metadata and needs no page selectors. An old excerpt can still match after a redesign. Opening a changed URL can fail or load different content. The underlying site and live tool discovery remain external dependencies.
* Portability. Recall exports all saved records of the active Space in version 1 JSON, independent of the filter, with original fields including savedAt, domain, title, snippet and URL. Users can parse pages in another tool. No importer or chat archive was added. Exports are plaintext and must be deleted separately.
* Retention. LocalStore defaults page capture off, requires encryption, strips URL query and fragment, limits snippets to 220 characters and keeps the newest 80 entries across the profile. Disabling capture leaves existing records. Settings clears saved page memory across all Spaces after confirmation. Home does not persist searches, draft source IDs or screenshots. Normal navigation and chat follow their existing retention paths. Switching Spaces remounts Home.

## Evidence and next decision

The isolated Electron smoke flow exercises the two background references, static choice, scoped excerpt matching, no-match submission, export bytes, Web override, source selection reset and agent requests without implicit tabs. The existing suite covers encryption, restart recovery, failure states, Live Lens and shared control. Visual checks used the test profile's rendered markup at 1280 × 720 with both panels open. Automated model tests use fixtures. Future engines, real provider withdrawal, changed sites, import interoperability and performance on battery remain unverified.

Revisit annually and at engine, storage, provider or permission changes. Compare 20 known-page retrieval tasks with the existing palette. Expand Recall if median time falls by at least 20% with zero wrong-Space results. Block release on any scope leak. Default to static imagery if Drift adds over 16 ms to p95 input latency on the slowest supported device. These are proposed gates, not measured gains.


## Desktop follow-up, 16 December 2026

Computer use reproduced two identical Example Domain labels and four Home entries for two distinct sites. Home now shows the host and combines exact matches while retaining the searchable saved excerpt. Different query strings and fragments stay distinct. Arrow keys choose a result and Enter opens it. In a new profile the second keyboard selection opened example.org. Remy used one selected tab via local Ollama and returned a cited answer in 18.883 seconds on that run. This is a single observation.

The first background selection did not survive exit because the shell uses an in-memory partition. After moving the choice to LocalStore, Ember survived immediate close and restart. Both encrypted excerpts and a two-page Live Lens snapshot also survived restart. Work showed no Research results. The settings footer stayed visible after provider discovery. No cloud credentials or real virtual machine were needed. The Machine screen reported missing QEMU. Real guest execution remains untested.

# Luminara web start page

The original portal is preserved at /about. The hosted page adds a direct search field and a one-click transfer from search to Pi. Workspace tabs hold separate drafts and responses in this document. They have no access to native tabs, desktop Spaces or their approvals. Navigating leaves the document. Use the Windows download for native browsing.

## Provider setup

Run cloudflare/Connect-Pi.ps1 in PowerShell with the Cloudflare deployment environment. Supply fresh credentials in the masked fields. Saving changes production secrets immediately. The separate publication checkbox runs Wrangler from this working tree. Either GROQ_API_KEY or NVIDIA_API_KEY is sufficient. Optional model overrides are GROQ_MODEL and NVIDIA_MODEL. Never put keys in public assets, source control, shell arguments or logs.

The orchestrator uses the [Groq chat interface](https://console.groq.com/docs/openai) and [NVIDIA NIM chat interface](https://docs.api.nvidia.com/nim/reference/meta-llama-3_3-70b-instruct-infer). It sends only the submitted message and fixed instructions. One fallback attempt can send the message to both providers. Provider retention is governed by their accounts. Only search links explicitly selected by the visitor open DuckDuckGo. No third-party Chromium source, icons or styles were copied. The wallpaper was generated for this project.

## Recovery and ten-year review

* Browser engine changes may affect popovers. Retest keyboard access, search and the panel with each engine release. No external page selectors or iframe dependencies are used.
* Removing one provider leaves the other usable. Without a provider or connection the loaded page can still edit shortcuts, export JSON and restore failed prompts. Reloading offline is not guaranteed. Each request is independent. Close a workspace tab or clear Pi to drop its in-memory messages.
* Shortcut names, URLs and display settings live in origin-local storage, shared across this origin in the same browser profile. Remove individual shortcuts in Customize or clear site data. Export JSON before moving profiles. Never save confidential URLs.
* The Worker does not persist messages. One bounded usage record stores daily salted client hashes and counts, overwritten on the next metered UTC day. Limits are 10 requests per IP and 100 total per day, including failed calls. The origin check is not authentication. Revisit these limits before increasing public traffic.
* Verification uses cloudflare/tests/start_page.py, node --test cloudflare/tests/*.test.mjs and the two portal contract tests. Simulated provider responses establish failover behavior only. Recheck quarterly and after model changes. Expand suggested searches only if at least 8 of 10 usability trials reach a useful result in two clicks from a typed query. Retire the separate tab strip if it increases mistaken navigation compared with the host browser alone.

## Native Chromium

Launch-Luminara-Browser.cmd starts the portable Rust supervisor. Its normal home target is chrome://newtab. The generated MV3 override keeps Chromium's real tab strip and navigation and bundles the wallpaper locally. Workspace exposes the previous local controls. Ask Pi is available on New Tab and in the companion side panel. The separate local automation workflow retains its approvals. Hosted Pi receives no tab context or agent tokens. Non-extension copies link to the hosted Pi page. The extra extension host permission is scoped to the browser production origin.

Verified the direct Groq and NVIDIA endpoints with sample questions. Verified live Groq answers via the deployed Worker, portable Chromium New Tab, and the side panel document in an isolated profile. Automatic failover was exercised with simulated upstream responses. The native frame color is supplied by the bundled theme. Whether Chromium applies it in an existing profile depends on the active user theme.

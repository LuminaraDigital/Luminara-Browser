# Luminara Browser 5.3.0

Tag-ready release notes for `v5.3.0`. All workspace packages (`pyproject.toml`, `chromium-forge/forge/mcp_specs.py`, `luminara-shell/package.json`, `desktop/Cargo.toml`, `wrangler.toml`, and `wrangler.staging.toml`) are aligned on `5.3.0`.

## What 5.3.0 adds

- **REA Inspector 7.2.0 Studio (`luminara-shell/`)**: Expands the scoped single-tab CDP proxy and MCP bridge from 207 to 288 tools across 19 families and 6 guided workflow prompts, with lazy `ReaLazyView` chunk splitting, `ReaStudioDrawer` (`Workflows`, inline `rea://evidence/<id>` `Ledger` viewing, and clickable `Unknowns` recommended probes), one-click retained-evidence comparison (`compare_web_captures` and `compare_artifacts`), and 30 verified upstream provider keys.
- **Research Board, Social Capture, and Local MCP Selection Share (`luminara-shell/`)**: Adds question-driven selected-tab evidence boards (`Lens -> Research Board`), social and podcast visible-passage adapters with highlighted-text recovery, routine summary fingerprint reuse, and time-limited Streamable HTTP MCP selection sharing (`search_selection`, `read_selection`, `read_many`, and optional `propose_reply`).
- **Controlled Mail (`luminara-shell/`)**: Adds a Space-scoped conversation reader with sample mail, Gmail and Outlook loopback PKCE OAuth, read-only TLS IMAP with 25-second socket reuse, waiting-for-reply triage, quote-verified local AI draft assistance, and one-use Approval Inbox reply review (`reviewed` flag required before delivery).
- **Pi Virtual Desktop and Encrypted Checkpoints (`luminara-shell/`)**: Adds supervised local Ollama (`qwen3.5:4b`) guest automation (`PiPanel`, `/machine`), LUKS-encrypted 1 GiB Space drives, mutually authenticated loopback TLS live migration, dirty-bitmap block deduplication, parallel 6-worker authenticated recovery, and pre-prepared blank overlay reserves.
- **Saved Logins, Tab/Session Restore, Space Deletion, and Rich Agent Markdown (`luminara-shell/`)**: Adds OS-encrypted per-Space multi-account HTTPS login storage, encrypted sleeping-tab and eligible root `Secure`+`HttpOnly` session-cookie restore, full non-last Space deletion (`spaces:delete`) purging Space-scoped files/logins/drives/memories/routines and Electron session partitions, syntax-highlighted `AgentMarkdown` with `SourceCheck` citation checks, and offline `luminara.remy/v1` research trail JSON import in `RemyPanel`.
- **Goal Agents Live CDP Read Binding (`chromium-forge/forge/goal_agents.py`)**: Wires `build_browser_goal_executor` so `read` steps extract live external HTTP(S) tab context via CDP (filtering out internal daemon, extension, and dynamic loopback ports), enforce `SequenceGuard` `423` blocks on `act`, and fall back cleanly offline while preserving Approval Inbox and human-handoff gates.
- **Packaging and Security Hardening**: Terminates full QEMU process trees via `taskkill /T /F` on Windows crash or abandon, enforces owner-only exclusive DACLs on Windows private frame pipes, enforces the 8 GiB overlay limit, bundles `checkpoint-worker.js`, `MAIL-NOTICES.txt`, `docs/saved-logins.md`, and `docs/tab-session-restore.md` in `scripts/package-windows.py`, and opts GitHub Actions workflows into `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24=true`.

## Tagging the signed Windows release

Configure the seven Azure Artifact Signing repository variables documented in `docs/windows-signing.md` (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `WINDOWS_SIGNING_ENDPOINT`, `WINDOWS_SIGNING_ACCOUNT`, `WINDOWS_SIGNING_PROFILE`, `WINDOWS_PUBLISHER_SUBJECT`), then tag `main`:

```bash
git checkout main
git pull --ff-only origin main
git tag -a v5.3.0 -F docs/RELEASE_NOTES_v5.3.0.md
git push origin v5.3.0
```

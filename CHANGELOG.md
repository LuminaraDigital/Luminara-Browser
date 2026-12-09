# Changelog

## Unreleased

- Preserve unreadable or locked profile data across visits and failed writes, and report settings failures in the app.
- Validate each recorded replay step against the current page. Take wheel stops replay and accurate progress distinguishes completed and interrupted runs.
- Keep unsent AI drafts by Space and bot. Home chat defaults to zero live page sources, and receipts match the six-source limit.
- Reopen saved memories in their original Space and clear the previous Space's split view.
- Keep desktop toolbar controls reachable at minimum window width and require the trusted top-level shell for privileged IPC.
- Keep one desktop shell process per profile and restore working Forge help for Windows install and uninstall commands.
- Add Windows Electron regressions and CI lint and dependency-audit gates.

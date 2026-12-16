# Sidebar dock review, December 2026 to December 2036

The task is to switch views and return to a tab while keeping the page wide.
The [21st.dev preview](https://21st.dev/community/components?preview=%2F%40ibelick%2Fcomponents%2Fdock&q=task+bar)
was unavailable for direct inspection. The author's [Motion Primitives source](https://raw.githubusercontent.com/ibelick/motion-primitives/main/components/core/dock.tsx)
uses pointer distance and springs to resize a horizontal dock. The [repository](https://github.com/ibelick/motion-primitives)
lists MIT. Exact preview parity is unknown. No upstream code, artwork or dependencies were imported.

SpaceRail already routes five views through App and has search, Space selection and tab management.
A separate launcher would duplicate those routes. The same five destinations now occupy one row
when expanded. Small CSS transforms lift icons and their neighbours inside fixed buttons.
In the 56px rail, a visible tab takes one click instead of expanding and selecting it.
The existing activation handler still controls wake-up. Only tabs from the active Space are listed.
Inbox opens the existing approval view and never grants approval. No new permission or IPC surface.

The controls work offline from shell state. Sites and provider-backed tools retain their existing
availability and error handling. A provider loss or page redesign cannot change navigation routing.
A broken favicon falls back to a title initial, with a native title and accessible name.
Sleeping tabs use a snowflake. An engine without neighbour selectors loses the secondary motion.
Retest focus, overflow, reduced motion and native view bounds at engine changes.
No new stored data. Removing a tab removes its entry on the next snapshot. Failed icon flags live
only in component memory. The existing profile owns tabs and collapse preference, so migration
uses the same profile workflow and has no dock-specific records to export or delete.

Run `node scripts/test-rail.cjs` from luminara-shell. An isolated Electron fixture checks five routes,
Space filtering, sleeping tab activation callback, badge overflow, collapse and scrolling 60 tabs.
Light and dark samples were visually reviewed. Live site wake-up and time savings remain unmeasured.
Revisit annually and after navigation changes. Before adding more shortcuts, compare 20 matched
tab switches per layout. Expand if median time falls at least 15% without more wrong selections.
Retire magnification if it increases selection errors. Keep direct tab access independent of animation.

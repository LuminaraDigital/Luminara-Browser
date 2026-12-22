# Reopening Spaces and tabs

Starting with the first launch of this build, each Luminara v4 profile keeps one encrypted
open-tabs.bin in its own user data folder. Earlier builds held tabs only in memory. Save any
important links in those windows before closing them. No earlier session can be inferred from
browsing history.

The main process batches changes for 350 ms and saves once more before disposing of tabs.
An abrupt exit can lose the last batch. Closing a tab removes it on the next save. Closing
all tabs removes the session file. This is separate from the optional page memory setting.
Only normal web addresses without embedded login credentials and about:blank qualify.
The saved URL can contain sensitive query parameters. Titles, tab and Space IDs, order,
focus ranks, split selection and bot attribution are local to the profile. No page content,
form edits, navigation history, approvals, live sharing connections or automation jobs are
restored. System encryption must be available. An unreadable version stays untouched and
the browser warns that saving is paused. With Luminara closed, moving that file aside
allows a new session on the next launch.

The sidebar can list sleeping tabs offline. Only visible pages reload automatically, using
the existing partition for each Space. A page may require a connection or fresh sign-in.
A changed site or missing model provider does not affect the tab list. Copy links from
the address bar to move them to another browser. The encrypted file is not a portable
export. Future engine changes should migrate the versioned records independently of
native views and rerun npm run build followed by npm run test:tabs.

Review after engine and profile changes and annually through 2036. Require zero missing
eligible tabs and zero cross-Space selections in restart fixtures. Before adding background
preloading, measure time to first usable tab with 100 sleeping tabs and verify that no
background page is requested without selection.

## Resuming sign-ins in each Space

AI & Settings includes **Resume sign-ins for open tabs in each Space**, enabled by
default. Sign in once in the updated build. Leave the site open and close Luminara
normally. On the next launch, the browser can resume eligible sessions before the
first page request. Each Space retains its own account, even on the same site.
Signing out on a site ends that session. Disabling this option stops the additional
session restore. It does not delete cookies the site already asked the browser to keep.

Electron's [cookie API](https://www.electronjs.org/docs/latest/api/cookies) distinguishes
session cookies from persistent cookies. Luminara flushes the native stores on close.
For open HTTPS origins, the main process also includes eligible session cookies in
the existing OS-encrypted tab checkpoint. Only Secure, HttpOnly, host-only cookies
at the root path qualify. This excludes many cross-domain sign-ins. No passwords,
page storage, or session material go to a model provider, renderer API or export.

The browser consumes the extra checkpoint before navigation and declines to restore
it after seven days or if the Space or site is missing. The encrypted file can remain
on disk until the next launch. A crash does not produce a new sign-in checkpoint.
Persistent cookies keep their own expiry. Sites can revoke access, change their
sign-in flow or require verification. Use the site's login flow when moving devices.
The sidebar remains available offline, but server sign-in requires connectivity.

Run npm run test:tabs after building. The synthetic same-site accounts exercise
separation, sign-out, the opt-out and the first page request after restart. Repeat
on engine upgrades. Require zero account transfers across Spaces. Retire the extra
checkpoint if native session restore passes those same tests.

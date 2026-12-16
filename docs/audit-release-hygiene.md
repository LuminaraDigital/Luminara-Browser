# Security audit: release hygiene and hosted console

Scope: brand profiles, the tag notes, and `/console.html`. No production deploy and no git tag were created.

## Brand profiles

Profile ids are lowercase slugs. `start_url` must be `https`. `apply_brand` changes `brand_name`, `slug`, and `channel_tag` on a copy of `ForkProfile` and leaves `chromium_version` alone. `write-fork` writes `fork.json` in the forge root you pass. It does not upload the file.

`LUMINARA_BRAND_PROFILE` selects the daemon summary. Unknown ids raise. The default is `luminara`.

## Hosted console

The page posts only to the same origin `/v1/search`. The API key is kept in `sessionStorage` and is not written into the page source. The script uses `textContent` and does not assign `innerHTML`. It does not call a third-party host.

## Secrets and tags

`RELEASE_NOTES_v5.0.0.md` tells the owner to set Wrangler secrets with `wrangler secret put`. It does not contain secret values. No tag was pushed.

## Not proven

- The console was not opened in a mobile browser on this run. The file is linked from the portal and covered by the architecture ratchet's `innerHTML` scan once the assets are reachable.
- Package versions outside the Worker still say `4.0.0`. The notes name them. They were not bumped, because tests assert that daemon version.

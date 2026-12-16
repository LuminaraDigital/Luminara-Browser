# Luminara Browser 5.0.0

Tag-ready notes. Do not create the git tag until the owner accepts the open pull requests. This file is the note body for that tag. It does not claim a latency target, a production deploy, or a Windows signing run.

## What 5.0.0 adds

v5 is already merged to `main` and was not tagged. It adds the protocol firewall, WebMCP, adaptive MCP, zero-key search, cognitive memory, local swarm research, drop-in Exa and Tavily routes on the local daemon, and the Cloudflare OAuth remote MCP gateway.

The release candidate on top of that adds:

- A hosted `/v1` search, contents, findSimilar, crawl, extract, and websets API on the Worker, with per-tenant keys, quotas, signed citations, SSRF checks, robots.txt, and per-host rate limits. The same tools are on `/mcp`. LSI and Suite can run `integrations/lsi_suite_harness/harness.py` against staging.
- A visible-plan goal runner for Pi, Remy, Dana, and the Research Team. Send and spend wait for an Approval Inbox card. Login and payment pause for the person. CAPTCHA bypass is refused. Steps carry signed receipts.
- Runtime brand profiles for LSI and Luminara Suite (`chromium-forge/profiles/`). They change the fork name and slug without a Chromium rebuild.
- A hosted console at `/console.html` so a phone or a non-Windows browser can call the hosted API in the same origin. The API key stays in `sessionStorage` on that device.

## Version labels before you tag

The edge Worker `APP_VERSION` is `5.0.0`. These packages still say `4.0.0` and should be aligned in the tagging change, not guessed here:

- `pyproject.toml`
- `chromium-forge/forge/mcp_specs.py` (`APP_VERSION`)
- `luminara-shell/package.json`
- `desktop/Cargo.toml`

Tests still assert the desktop daemon version string `4.0.0`. Bump those together with the tests when you tag.

## How to tag, when you are ready

```bash
git checkout main
git pull
git tag -a v5.0.0 -F docs/RELEASE_NOTES_v5.0.0.md
git push origin v5.0.0
```

Pushing the tag is the owner's action. It can start the Windows release workflow. Do that only after the hosted API, goal-agent, and hygiene pull requests are merged and you have set staging secrets yourself.

## Deploy

Do not deploy `wrangler.toml` to `browser.luminarasuite.com` from these pull requests. Staging, if you want it, is:

```bash
npx wrangler secret put LUMINARA_ADMIN_SECRET --config wrangler.staging.toml
npx wrangler secret put LUMINARA_CITATION_SECRET --config wrangler.staging.toml
npx wrangler deploy --config wrangler.staging.toml
```

Then point the harness at the staging host. The harness refuses the production hosts.

## Not in this tag by itself

- A proven Cloudflare colo latency number. Local mock measurements are in the hosted API pull request and are not an SLO.
- A signed Windows installer exercised end to end.
- CAPTCHA solving, residential-proxy evasion, or login automation. Those stay refused.

# Hosted Search, Crawl, and Extract API

The edge Worker serves a metered API for LSI and Luminara Suite. Search uses the public Wikipedia, arXiv, GitHub, and Crossref APIs. Contents, crawl, extract, and findSimilar fetch only URLs that pass SSRF checks and robots.txt.

This document does not set a latency target. See `docs/hosted-api-load.md`.

## Auth

`POST /v1/admin/keys` with `Authorization: Bearer $LUMINARA_ADMIN_SECRET` returns an API key once. The key looks like `lb_<16 hex>.<64 hex>`. Only the hash is stored. Send it as `Authorization: Bearer` or `X-Api-Key`.

Each key belongs to one tenant. Jobs, websets, quotas, and robots decision logs are stored under that tenant id. Another tenant receives 404 for those records.

If `LUMINARA_ADMIN_SECRET` or `LUMINARA_CITATION_SECRET` is missing, the related route fails closed with 503. Do not commit either value.

## Routes

| Method and path | Role |
| --- | --- |
| POST /v1/search and POST /v1/exa/search | Exa-shaped search |
| POST /v1/contents and POST /v1/exa/contents | Fetch public URLs |
| POST /v1/findSimilar and POST /v1/exa/findSimilar | Similar pages |
| POST /v1/crawl | Start a same-origin crawl |
| GET /v1/crawl/:id?cursor= | Continue a crawl |
| POST /v1/extract | JSON schema extraction |
| POST /v1/websets and GET /v1/websets/:id | Saved search sets |
| GET /v1/usage | This tenant's quota |
| GET /v1/policy/robots-log | This tenant's robots decisions |
| POST /v1/citations/verify | Check a LUM-SIG-V2 envelope |

Search responses include `requestId`, `resolvedSearchType`, `results[]` with `id`, `url`, `title`, `text`, `highlights`, `score`, and `citation_envelope`. `type` accepts `auto`, `neural`, `keyword`, `fast`, `lite`, `deep`, and `deep-reasoning`. Retrieval is the same zero-key public API set for every type. `resolvedSearchType` records the requested class. It is not a claim that a private neural index ran.

MCP clients send the same API key to `POST /mcp`. Adaptive profile keeps `discover_tools` and `execute_tool`. `execute_tool` can call `search`, `contents`, `findSimilar`, `crawl`, `extract`, and `websets`. OAuth tokens still work for the older edge tools. An OAuth caller is metered as tenant `oauth:<client_id>`.

## Policy

- Private, loopback, link-local, CGNAT, and benchmarking (`198.18.0.0/15`) addresses return 403 `SSRF_BLOCKED`. DNS answers are checked the same way, including redirects.
- `LuminaraBrowser` is the crawler user agent. A matching robots group beats `User-agent: *`. The longest matching Allow or Disallow wins. `Disallow: /` blocks the host.
- A 404 robots.txt allows the fetch. A 401 or 403 robots.txt denies it. Any other failure, including a network error, denies the fetch (`ROBOTS_UNAVAILABLE`). The decision is written to the tenant log and to Workers logs as JSON `event: robots_decision`. The log stores host and path, not the API key.
- `Crawl-delay` and `HOSTED_HOST_RATE_MAX` (default 30 per 60 seconds per host) return 429.
- `HOSTED_QUOTA_LIMIT` (default 1000 per `HOSTED_QUOTA_WINDOW_MS`, default 24 hours) returns 429 `QUOTA_EXCEEDED`.
- Citations use HMAC `LUM-SIG-V2`. Changing any signed field makes verification fail.

Crawl stays on the seed origin, skips other origins, and returns `nextCursor` while the queue remains. Pass that cursor back. A wrong cursor is 409. A different tenant gets 404.

## One-way doors

- Applying the Wrangler migration tag `v3-hosted-api-do` creates the `HostedApiDO` class on that Cloudflare account. This repository does not deploy it. The account owner applies migrations.
- The API key format is a client contract for LSI and Suite.
- Failing closed when robots.txt cannot be read will block pages during a robots outage. Changing that later is a policy change, not a data migration.

## Staging config

`wrangler.staging.toml` names the Worker `luminara-browser-staging` and has no custom domain. Production `wrangler.toml` still lists `browser.luminarasuite.com`. Do not deploy that file from this change set. A staging deploy, when the owner chooses to run one, is:

```bash
npx wrangler deploy --config wrangler.staging.toml
```

Set `LUMINARA_ADMIN_SECRET` and `LUMINARA_CITATION_SECRET` with `wrangler secret put` on the staging Worker only.

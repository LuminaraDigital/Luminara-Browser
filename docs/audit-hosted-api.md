# Security audit: hosted API

Scope: `cloudflare/src/hosted_api.js`, `hosted_do.js`, `policy.js`, the `/v1` route in `worker.js`, and the MCP tools that call the same functions. Date of this review: 2026-12-14. This is a code and test audit. It is not a third-party penetration test, and it did not deploy to production.

## SSRF

`assertHostedUrl` reuses the edge block for private, loopback, link-local, metadata, CGNAT, and `198.18.0.0/15`, then rejects abbreviated numeric hosts such as `127.1`. `assertResolvedPublic` requires every DNS answer to pass the same check. Redirects are manual and rechecked. Userinfo URLs and non-http schemes are rejected. Tests cover literals, DNS rebinding fixtures, and a redirect to `127.0.0.1`. Official search calls go only to Wikipedia, arXiv, GitHub, and Crossref.

## Auth

Tenant routes require `Authorization: Bearer` or `X-Api-Key`. The Durable Object stores a SHA-256 of the secret half and compares it in constant time, including a dummy hash when the key id is missing. Admin issuance uses `LUMINARA_ADMIN_SECRET` via a SHA-256 digest compare and returns 503 when the secret is unset. The plaintext key is returned once and is not written to robots logs.

## Tenant isolation

Storage keys include the tenant id for jobs, websets, quotas, and robots logs. A get from another tenant is a different key and returns 404. Tests mint two keys and check webset, crawl, and robots log isolation.

## Secrets

No production secret is in the repo. Tests use obvious non-production strings. Citation signing returns 503 without `LUMINARA_CITATION_SECRET`. Responses in the round-trip test do not echo the admin secret or the caller's API key. Workers logs for robots decisions omit the key.

## Rate limits

Per-host windows and robots `Crawl-delay` return 429 with `Retry-After`. Tenant quotas return 429 `QUOTA_EXCEEDED`. MCP sessions keep their existing Durable Object limiter. Authenticated calls are metered before the upstream fetch, so blocked SSRF attempts still count.

## What this audit does not prove

- A Cloudflare-hosted staging deployment. No API token was available, and production deploy is out of scope. The end-to-end check is a real HTTP client against a local preview of this Worker.
- DNS resolution of every public site from a Cloudflare colo. Tests inject a resolver. The default resolver is DNS-over-HTTPS to `cloudflare-dns.com` and fails closed on an empty answer.
- Abuse of the single `HostedApiDO` shard under high concurrency. It serializes tenants in one object. That is a scaling limit, not a cross-tenant read.

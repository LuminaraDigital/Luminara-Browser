# Hosted API load measurement

There is no latency or throughput target in this repository. The owner sets one. The script below records what a run measured.

```bash
node cloudflare/tests/hosted_load.mjs
```

That command starts a local preview on 127.0.0.1. It is not a Cloudflare deployment. Set `LUMINARA_API_KEY` to a key from `POST /v1/admin/keys` on that preview, and optionally `LUMINARA_LOAD_N` (default 20).

The JSON report has `samples`, `p50_ms`, `p95_ms`, `min_ms`, `max_ms`, and `statuses`. Those numbers describe that run. They are not a pass bar and they are not a production benchmark. A mock network on the local preview is faster than a deployed Worker talking to Wikipedia, arXiv, GitHub, and Crossref.

`cloudflare/tests/hosted_api.test.mjs` runs 12 in-process searches through the same preview and checks that the report has those fields. It does not assert a millisecond ceiling.

To measure a staging Worker the owner has deployed:

```bash
LUMINARA_API_BASE=https://luminara-browser-staging.<account>.workers.dev \
LUMINARA_API_KEY=lb_... \
python3 integrations/lsi_suite_harness/harness.py
```

The harness checks behavior, not latency. Time it with whatever tool the owner prefers, and keep the raw output with the target the owner chose.

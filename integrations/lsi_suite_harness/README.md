# LSI and Suite hosted API harness

LSI and Luminara Suite can run this against a staging Worker. It refuses the production hosts `browser.luminarasuite.com` and `luminara-browser.sparkling-fog-be2d.workers.dev`.

```bash
LUMINARA_API_BASE=https://luminara-browser-staging.<account>.workers.dev \
LUMINARA_API_KEY=lb_... \
LUMINARA_CONTENTS_URL=https://example.org/ \
python3 integrations/lsi_suite_harness/harness.py
```

The process prints one JSON report. It does not print the API key. `ok` is true only when search returns results, a loopback URL is rejected with 403, and MCP `search` returns 200.

A workers.dev host must contain `staging` unless `LUMINARA_ALLOW_NON_STAGING=1` is set for a tunnel. Local `127.0.0.1` previews are allowed.

This harness does not deploy anything.

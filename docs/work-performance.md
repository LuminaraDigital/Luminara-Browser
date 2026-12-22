# Desktop research and mail measurements

17 December 2026 · Windows x64 · Node 24.15.0 · [Setup](research-and-mail.md) · [Original acceptance criteria and source review](research-and-mail-plan.md)

## What got faster

Each row uses two warm-up pairs and ten measured pairs with alternating order. The two time columns show elapsed medians in milliseconds. The ratio is the median of individual paired ratios. Every pair checked equality of returned results. A win means lower elapsed time. These are controlled local operations on synthetic data. They exclude human review, model inference, real account latency and rendering.

| Workload | Baseline ms | New ms | Paired ratio | Wins |
|---|---:|---:|---:|---:|
| Local MCP, 20 consecutive reads vs one batch | 28.40 | 1.87 | 15.13× | 10/10 |
| Mail, 13 successive searches and filters | 42.88 | 8.12 | 4.82× | 10/10 |
| Mail, one search including setup | 3.28 | 3.78 | 0.97× | 5/10 |
| TLS IMAP, 100 unchanged messages | 45.56 | 17.66 | 2.50× | 10/10 |
| TLS IMAP, 100 cached and five new | 43.69 | 18.90 | 2.40× | 10/10 |
| Simulated IMAP, 500 unchanged | 4.53 | 2.64 | 1.66× | 10/10 |
| Simulated IMAP, five replacements in 500 | 4.70 | 2.68 | 1.87× | 9/10 |
| Simulated IMAP, all 500 replaced | 4.56 | 4.93 | 0.98× | 5/10 |

The largest reduction came from removing 19 HTTP round trips. Both variants used the same authenticated server and decoded the same 20 excerpts. Mail used 1,500 messages across 500 threads. The baseline rebuilt conversations for each input, while the new implementation reuses conversations and normalizes text on demand. One search and complete mailbox replacement showed no reliable improvement. The gains depend on reuse.

The TLS test ran the actual IMAP client against an isolated local server, including a new connection per run. Caching reduced FETCH commands from six to zero or two. The separate simulated server counted 29 commands for a full read versus 3, 5 and 29 respectively. SMTP was tested for delivery to a local sink only. These measurements do not establish a 1,000× application speedup, cost savings or faster verified social research.

## Social passage recovery

The [Electron comparison](social-benchmark.json) used ten synthetic post templates and four layouts each. A fixed sentence appeared alone, after short navigation, after long navigation or in unfamiliar markup. The existing Lens page script and the social reader each retained it in 30 of 40 cases. The generic 1,400-character excerpt missed ten long-navigation cases. The focused reader returned explicit gaps on all ten unfamiliar layouts. Among the 20 shared hits, the excerpts totaled 3,020 characters for the generic script and 540 for the focused one, an 82% reduction. This measures excerpt length only. It does not count related links, indicate actual token cost or establish live site recall. The sample deliberately balances these failure modes.

## Reproduce

Run from luminara-shell with installed dependencies. The second command uses OpenSSL from Git for Windows or the path in OPENSSL_BIN. The third uses an isolated Electron profile with in-memory pages. Each command replaces its own recorded data. Run them separately on an idle machine.

```powershell
node scripts/benchmark-work.mjs --record
node scripts/test-mail-wire.mjs --record
node scripts/test-social.cjs --record
```

Inspect [workload samples, hashes and p95](work-benchmark.json) and [TLS samples and FETCH counts](mail-tls-benchmark.json). Ten trials are too few to estimate tail latency precisely. Rerun on supported desktop targets before making product claims.

## Integration review through December 2036

Revisit each December and on changes to the engine, site, model, protocol or package license. The [Socai site manifests](https://github.com/socai-io/socai/tree/284b84fa73f8/core/src/sites) informed the coverage. The implementations here use original selectors and local state. See the [repository review](research-and-mail-plan.md) for the other sources and [mail notices](../luminara-shell/MAIL-NOTICES.txt) for installed licenses.

| Work | Existing gap and result | Recovery and decision |
|---|---|---|
| Social search and evidence | Lens had one Instagram pilot. Ten adapter groups now return candidate passages and same-site leads. Electron fixtures exercised rendering, wrong-post selection on X, hidden inputs, login, throttling and layout changes. | Keep saved evidence available offline if an engine change breaks extraction. Disable an adapter on wrong-source attribution. Before claiming live parity, halve median time to a verified shortlist with no recall loss on 30 labeled tasks. |
| External agents | Shared tabs did not support a small cross-document selection. Local MCP provides search, batch reads and one optional proposal. Tests exercised authentication, Space validity, expiry, navigation, proposal limits and stop. | Loss of an agent or model leaves local drafts and boards usable. Reconnect by selecting again. No grants in exports. Retire access on any out-of-scope result. Retain batching if it at least halves median time with identical outputs. |
| Mail | IMAP supports servers beyond the two OAuth providers. The TLS fixture checked read-only opening and preview retrieval. Mock providers exercised Outlook and SMTP approval, replay and changed state. | Keep normalized copies, drafts and portable exports if a provider disappears. Drop cache reuse on UID generation change. Require complete equality and no unintended writes before wider release. Test real provider reconnection, delivery and interrupted dispatch in controlled accounts before enabling sends. |

Manual quotation and drafting work without a model. A site redesign can still yield a plausible incorrect passage, so review the source before copying. Disconnect deletes the local mailbox and credentials. Deleting a board does not erase independently copied quotes, client records or exports.

# Live desktop workflow checks

17 December 2026 · Windows · [Setup and release gates](research-and-mail.md) · [Local test comparisons](work-performance.md)

## Follow-up on IMAP performance

The original comparison below changed the UID cache and included a new connection for every sync. The [new comparison](live-mail-reuse.json) isolates connection reuse. Both modes start each trial with a cold connection and use the same UID cache rules within the trial. The control closes the socket between read, approval and verification. The second mode keeps one authenticated IMAP socket idle for up to 25 seconds. It still queries the server before sending and again for receipt verification. A different Space, Space revision, host, account or password prevents reuse. Cancel and disconnect close the idle socket. A dropped connection may retry one read. SMTP never retries automatically.

| Ethereal trial | Initial read median | Approval and SMTP median | Verification median | Total median |
|---|---:|---:|---:|---:|
| Reconnect | 11.61 s | 13.68 s | 11.59 s | 36.93 s |
| Reuse | 11.84 s | 8.48 s | 8.22 s | 28.56 s |

All four replies were read back exactly once with matching thread reference. Repeated approval failed each time. The two reuse runs took 25.40 s and 31.72 s versus 37.47 s and 36.39 s for reconnecting. The median fell 22.7%. These four live observations do not predict typical user time, particularly if human approval takes longer than 25 seconds. The scripted client uses deterministic text and immediate approval. Initial account provisioning, test seeding and human interaction are excluded. The browser's regular delivery flags were unchanged.

Use the [controlled mailbox walkthrough](controlled-mail-setup.md) for Google and Microsoft. Only the isolated Outlook launcher pins the loopback port. Public discovery, local PKCE, simulated denial and mismatched sender and recipient tests passed. Consented OAuth login and independent mailbox delivery remain outstanding.

## Public capture follow-up

An empty render now gets a bounded wait within the original grant. The reader checks Space, tab, frame, URL and revocation before each retry. Highlighted text, hidden content and modal prompts stop immediately. YouTube and WeChat receive up to 15 seconds for blank content. New selectors cover channel descriptions and article previews. The extractor version changed so existing evidence is reviewed again on refresh.

The [first recheck](live-social-recheck-first.json) captured 6 of 12 pages. The [final recheck](live-social-recheck.json) captured 5 of 12 in 56.21 seconds of overall acquisition time. Three GitHub projects, Apple Podcasts and X returned text. TikTok timed out after working earlier. Instagram and LinkedIn showed prompts, Xiaohongshu redirected, Douyin lacked identifiable content, WeChat search was blank and the YouTube navigation changed. No protected pages were bypassed. In the [first direct article check](live-social-articles-first.json) and [repeat](live-social-articles.json), the GitHub YouTube channel and one direct WeChat article succeeded. The video and second WeChat article failed. These sets overlap. Do not sum them or claim improved coverage.

The final paired test used the four already-open pages passing the keyword check. X was excluded. Sequential reads and MCP retrieval took 53.39 ms at the median versus 35.50 ms batched, a 33.5% decrease. All ten pairs had identical results and favored batching. These timings exclude navigation, sign-in and model inference. The set changed from the original five pages. Compare variants within a run only.

## Original Research Board baseline

The [first pass](live-social-initial.json) returned excerpts on 3 of 12 pages. The [second pass](live-social-results.json) returned 6. These are individual observations on changing sites. They do not measure platform-wide accuracy. The first pass measured MCP reads in isolation. Only the second pass measures the complete already-open tab workflow below.

| Observed page | Outcome |
|---|---|
| Apple Podcasts, TED Talks Daily | Added support for the rendered show description. |
| GitHub, Electron, VS Code and Node.js | All three returned text. A generic unavailability phrase in unrelated UI had incorrectly rejected Node.js. |
| X, GitHub profile | Added a profile description selector. The excerpt lacked the benchmark keyword, so it was excluded from timing. |
| TikTok profile | Returned a short tagline. This is weak evidence for most research questions. |
| Instagram and LinkedIn | The main content was marked hidden. The app now asks the user to review the prompt and retry. |
| Douyin and Xiaohongshu | Sign-in required or redirected. No account actions taken. |
| YouTube and WeChat search | No usable visible text during the test. These remain unverified. |

Loading the 12 public pages in fresh Electron sessions took 107.24 seconds in aggregate wall time with two workers. A slow Douyin test dominated this run. Browser startup, site changes, login and network variance can dominate the downstream savings.

The five retained pages comprised Apple Podcasts, TikTok and the three GitHub projects. Each run granted a fresh read, captured visible passages, built and serialized a board, validated the restored board, started a local MCP session, negotiated tools, searched the selection, retrieved all five items and revoked access. The baseline read pages and items sequentially. The optimized path read two pages at a time and retrieved the items in a single batch.

After two warm-up pairs, all ten alternating pairs returned identical records. Median elapsed time went from **59.42 ms to 44.20 ms**, a 25.6% reduction. The median paired ratio was 1.32×. This excludes navigation, human judgments, model inference and UI rendering. The harness uses a scripted client and in-memory board serialization. It does not measure time to a verified conclusion.

## Controlled mail

The original outgoing connection could not reach the test service over port 465. Port 587 with required STARTTLS succeeded. [Ethereal](https://nodemailer.com/guides/testing-with-ethereal) is a remote capture service. It never forwards the test messages to their addressed recipients. The [first verified round trip](live-mail-results.json) took 38.61 seconds excluding provisioning and seeding.

The [four-run benchmark](live-mail-benchmark.json) used a separate temporary mailbox and a unique synthetic message per run. Each run read the message over IMAP, granted a single-message MCP session to a deterministic reply client, reviewed the generated text and exact recipient in the test harness, saved a draft, invoked the one-use approval handler, synchronized again, submitted the reply over SMTP, tested replay rejection, and read the reply back over IMAP. The check required one matching body, sender, recipient and thread reference. All four passed. The test emulated the decision in an isolated process with an in-memory store. Production approvals remain required.

| Initial mailbox state | Run times | Median |
|---|---|---|
| Fresh connection | 39.683 s, 37.753 s | 38.718 s |
| Cached connection | 44.858 s, 36.713 s | 40.786 s |

Caching was 5.3% slower at the median here. Each trial had new mail to fetch and the mailbox grew over time. With two samples per mode and variable network latency, no reliable speed advantage was demonstrated. Agent calls took 21 to 84 ms. Mail connections and synchronization accounted for nearly all elapsed time. Before changing approval-time synchronization, repeat against larger stable mailboxes and measure network stages separately. Never skip the fresh recipient and thread checks.

## OAuth and remaining evidence

Both live issuer discovery documents matched the application's authorization and token endpoints. Local tests checked S256 verifier binding, loopback callbacks and separation of read and send scopes. Microsoft omitted the challenge-method metadata. Token responses in this check were local fixtures. No Google or Microsoft client configuration or approved account pair was available. Live consent, token renewal, delivery to an independent receiving inbox and authenticated social access remain unverified.

## Reproduce

Run these opt-in commands from luminara-shell. The social test visits public pages and records status, length and timing. The mail commands provision temporary remote Ethereal accounts. Only synthetic test content is allowed in that harness. Credentials remain in memory and local connection state is cleared. Remote capture retention is controlled by Ethereal. The tests overwrite the corresponding latest result files. The initial measurements remain in separate files.

```powershell
npm run test:oauth:discovery
npm run test:social:live
npm run test:mail:live
npm run test:mail:live -- --benchmark
$env:LUMINARA_ARTICLE_CHECK="1"
npm run test:social:live
Remove-Item Env:LUMINARA_ARTICLE_CHECK
```

For a real provider trial, use dedicated sender and recipient accounts in a disposable Space. Confirm read-only consent and renewal first. From the receiving account, send a unique test question to the sender. Check the proposed reply, deny it once, then request fresh approval. Verify one copy in the receiving inbox with the matching reply reference. Record only durations and status. Disconnect the mailbox, revoke grants and remove test data after verification.

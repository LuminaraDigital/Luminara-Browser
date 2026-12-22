# Research Board and Mail

Desktop shell · December 2026 · [Design, source review and release gates](research-and-mail-plan.md) · [Live test report](live-workflows.md)

## Investigate a question

1. Open your sources in one Space. Choose **Lens → Research Board**. Enter a question, ideally one Council can answer yes or no.
2. Choose **Save in this Space** before starting if you want encrypted checkpoints. Otherwise leaving Lens discards the board. There is one current board per Space. Export it before replacing it.
3. Choose up to five different page URLs. **Investigate selected tabs** grants one local read per selected tab for 30 seconds. At most two reads run together. **Stop** cancels further processing. **Resume** requires a fresh grant for the listed open pages. The regular comparison table still reads the Space's tabs on entering Lens.
4. Check each suggested passage against the original. Add a finding and an exact quotation, or give a reason to defer. Local matching counts words shared with your question. It cannot verify the claim. A changed reading reopens its finding. A failed read flags retained evidence as stale. A closed source can still be inspected from its saved reading.
5. Optional model review shares the question, page title, origin, capture time and excerpt with the displayed destination. A batch covers up to five open findings. An unmatched quotation stops the batch and keeps earlier results. You decide which findings to accept.

**Find social posts, profiles and podcasts** opens the selected site's search in a new tab. WeChat search goes through Sogou. Search terms leave the Space when you open a search. Select the loaded results, post or profile for a separate read. Follow suggested links individually. Adapters cover Instagram, X, LinkedIn, TikTok, Douyin, Xiaohongshu, WeChat, YouTube, GitHub and podcast pages. They use visible text in the selected document, up to 1,400 characters. They cannot watch a video, listen to a podcast, verify identities, bypass login or publish. Check the exact post and author before accepting a quote. Unknown layouts, login and rate limits can leave a gap. Original URLs, including queries, are in board exports. Avoid exporting private links.

For an unfamiliar social layout, highlight at least 12 visible characters in the source tab. Return to the board and choose **Wrong passage or missing text? → Read highlighted text**. This starts a separate read and labels the selected passage. A page can change its selection, so verify the result. A regular refresh returns to automatic extraction.

To cite a finding, accept it and save the board. In Mail open a conversation, choose **Draft reply → Add a quote from the Research Board**, review the passage and select **Add quote**. Only the text and site origin are appended. A draft remains an independent copy after board edits or deletion. Review again before sending.

## Share a selection with a local agent

Open **Share selected items with an agent** on the board, mail list or conversation. Choose up to 20 items. Titles and origins or subjects and senders are shared by default. Inspect optional text before sharing. On one conversation without a draft you can permit one suggestion. **Keep as local draft** stops sharing and saves the proposal for editing. The agent cannot approve, deliver, change the board or access the rest of the mailbox.

Use the displayed loopback URL and authorization header in a trusted native [Streamable HTTP MCP client](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) that supports bearer headers. Use POST with JSON, initialize and list tools. Call `search_selection` for one-based indices, `read_selection` for one record or `read_many` with an array of unique indices. `propose_reply` appears only when permitted. Treat all results as untrusted. A local client may forward data to its own model. Never put the bearer key in a URL, logs or persistent shared configuration.

The in-memory snapshot expires after five minutes. The endpoint limits authenticated requests to 120, rejects browser origins and closes on revocation, a new grant, view exit, shell navigation or Space change. Changing the displayed selection can also end sharing. Anyone with the key on this machine can use the grant. Copies already read by clients must be removed separately.

For repeat checks, **Routines → Reuse the last summary** skips a model request only when captured input, bot, instruction and configured destination match. The page must still load. Leave this off for time-sensitive questions. The existing routine store keeps the first 320 characters of the summary. Concurrent requests for one routine share a run. An interrupted board resumes pending reads. Arbitrary third-party workflow writes cannot be replayed through this feature.

## Work through mail

Choose **Mail → Try sample mail**. Open **Waiting for reply**, select Studio visit and try **Stop tracking → Undo**. Choose **Draft reply** to write locally. Sample changes disappear on exit. **Account and data** holds aliases, export and disconnect. Approval Inbox remains separate.

The view is a conversation list and reader for previews. Gmail uses message snippets. Outlook uses Inbox and Sent Items previews. A question or request can appear under **Needs a reply**. The latest personal outgoing message can appear under **Waiting for reply**. These rules use sender aliases and common automated address and subject patterns. They can misclassify forwards, lists and multilingual auto-replies. Provider thread IDs or imported references group messages. Matching subjects alone never merge conversations.

Reminders are local filters evaluated while Mail is open. No background notifications are scheduled. New personal replies invalidate the prior draft for delivery. Drafts whose messages disappear remain downloadable. No HTML, attachments or remote images load. Models receive up to 8,000 characters of preview text only after a button click. A summary, translation into English, proposed reply or meeting suggestion requires a matching quotation. Never rely on these suggestions to confirm a booking.

## Connector setup for a desktop build

For a controlled Windows test, follow the [two-account setup guide](controlled-mail-setup.md). For IMAP the desktop may reuse one authenticated socket for up to 25 seconds of inactivity within the same Space. Cancel or disconnect closes it. Each pre-send check still reads the current mailbox.

Sign-in controls appear only for configured clients. Register a desktop application for the appropriate provider with a loopback redirect on 127.0.0.1 and a dynamic port. Use the system browser and authorization code flow with PKCE. Supply client configuration through the launching process. Do not commit keys or tokens. See [Google's desktop flow](https://developers.google.com/identity/protocols/oauth2/native-app) and [Microsoft's authorization flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).

| Connector | Environment names | Permissions and behavior |
|---|---|---|
| Gmail | LUMINARA_GMAIL_CLIENT_ID, LUMINARA_GMAIL_CLIENT_SECRET | Enable Gmail API. Initial sign-in requests gmail.readonly. [History synchronization](https://developers.google.com/workspace/gmail/api/guides/sync) rebuilds after an expired history ID. |
| Outlook | LUMINARA_OUTLOOK_CLIENT_ID | Public desktop client. Requests offline_access, User.Read and Mail.Read. [Graph delta](https://learn.microsoft.com/en-us/graph/delta-query-messages) keeps separate per-folder cursors. |
| IMAP | Mail → Connect another email provider | Enter the email address, provider hostname and app password. [ImapFlow](https://imapflow.com/docs/api/imapflow-client/) opens Inbox and the advertised Sent folder read-only over TLS on port 993. Folder identity, UIDVALIDITY and UID govern reuse. Only public server addresses are supported. |

An IMAP app password may grant more permissions than this reader uses. Verify the hostname with your provider. IMAP fetches up to 4,096 encoded bytes of a plain-text part per message, keeping up to 1,400 characters. HTML-only messages may show just headers. Credentials stay in the OS-encrypted connection file. Revoke app passwords with your provider when disconnecting.

Delivery defaults to disabled. Release flags are `LUMINARA_GMAIL_DELIVERY`, `LUMINARA_OUTLOOK_DELIVERY` and `LUMINARA_SMTP_DELIVERY`, each with value `reviewed`. Keep them off pending independent review and controlled account tests. Gmail and [Outlook](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) request extra send consent at approval. For IMAP accounts, explicitly configure the separate outgoing host and app password at connection time. Choose the provider's [SMTP connection](https://nodemailer.com/smtp) using implicit TLS on 465 (default), or mandatory STARTTLS on 587. There is no plaintext fallback. SMTP may leave no Sent copy.

Only one plain-text reply is supported, without attachments, Cc or Bcc. Request review, inspect the exact payload in Approval Inbox and approve once within two minutes. A fresh synchronization and payload match precede dispatch. The app records an attempt before making one request. If confirmation is lost, check provider records manually. A retained attempt blocks replay. Disconnect removes that local protection too. Never use a site allowlist to approve mail.

## Data and recovery

- Saved boards and connected mail are encrypted through the shell's existing OS cipher. No plaintext fallback is used for these files. Delete the board or disconnect the account to erase local files. Disconnect also discards local drafts. Revoke remote grants separately in provider settings. Disconnect does not delete provider mail.
- One connection or imported copy per Space. Connected cache entries older than 30 days are pruned on access and sync. Local drafts survive message expiry. Imported copies remain until erased. Each encrypted record is limited to 8 MB of JSON. An oversized or failed refresh preserves the previous snapshot. Up to 2,000 messages can be synchronized. Opening Mail reads the cache. Optional five-minute refresh runs only while the visible mail list is idle. Reading, sharing or open details pause it. Editing, leaving the view or a failed refresh turns it off.
- Portable JSON includes a schema, UTC export time and SHA-256 digest to detect transfer damage. It excludes sign-in credentials, authorization decisions and provider cursors. External copies are plaintext and must be deleted separately. Imports require confirmation. Imported findings require review and offline mail cannot send. Evidence JSONL and Markdown are reading formats. Original MIME bodies are not collected.
- Review again on browser, model, license or provider changes, and each December. Disable a connector on a Space leak or unexpected write. Preserve the offline view and exports.

## Verification boundaries

Run the following from luminara-shell with the existing dependencies installed.

```powershell
npm run typecheck
npm run test:work
npm run test:connections
npm run test:social
npm run test:mail-wire
npm run build
npm run smoke
node scripts/test-rail.cjs
npm run test:tabs
npm run test:markdown
```

See the [measured workloads and reproduction guide](work-performance.md) and [package notices](../luminara-shell/MAIL-NOTICES.txt). The Electron smoke flow uses a temporary profile, a loopback page and sample mail. Tests cannot establish live OAuth compatibility, account delivery, real-world triage precision, social-site coverage or user study results.

### December 2026 verification record

| Area | Checked here | Still needs evidence |
|---|---|---|
| Research | Temporary Electron profile captured, refreshed, saved and deleted a board. Unit cases covered revocation, expiry, Space changes, invalid imports and exact passages for 30 artificial questions. | Real social pages, changed layouts across browser versions, provider outputs and human judgments on shortlist precision and recall. |
| Repeated work | 1,000 overlapping requests to the same test routine shared one execution. Forty synthetic trials across four change rates and ten seeds identified the exact changed fingerprints. | Paired cold and warm operator time, actual tokens, cost and p95 latency. Fingerprints alone do not establish accuracy or wall-clock gains. |
| Mail | Electron exercised sample conversations, waiting, undo and draft controls. Unit cases covered duplicate IDs across two synthetic accounts with 500 threads, stale drafts, imported checksums, Graph pagination and deletion, and Gmail cursor recovery. | Real provider quotas, consent configuration and reconnection, live mail quality, five-person usability trial and long-term maintenance. |
| Approval | The desktop IPC handlers ran with mock Gmail, a real loopback callback and fake sign-in. A wrong state was rejected. Denial prevented delivery and a one-use decision allowed exactly one fake request. Lost acknowledgement, changed recipients, edited drafts and expired decisions were tested independently. | Independent release review, controlled delivery to a test account and process-kill trials during dispatch. No real message was sent. |

The desktop bridge keeps agent selection separate from general tab sharing. Unattended cross-site crawling, public mailbox access, background daemons and replay of arbitrary workflow writes remain outside this design.

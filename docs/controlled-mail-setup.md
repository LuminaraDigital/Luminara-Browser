# Controlled Gmail and Outlook trials on Windows

Use two dedicated mailboxes you control, A and B. A connects to Luminara. B sends a question and receives the reply. Use unique passwords, multifactor authentication and empty inboxes with no forwarding, rules, auto-replies or real correspondence. Store recovery codes in your password manager. Keep client secrets, credential files, authorization links, tokens and verification codes out of chat, source control and screenshots.

## 1. Register one desktop client

**Gmail.** Create a separate Google Cloud project and [enable the Gmail API](https://developers.google.com/workspace/gmail/api/quickstart/python). In Google Auth Platform configure Branding and Audience. For an external test app keep it in Testing and add A under Test users. In Data Access add `https://www.googleapis.com/auth/gmail.readonly`. Reserve `https://www.googleapis.com/auth/gmail.send` for the reviewed dispatch test. Only A needs to authorize the client. Under Clients choose Create client and Desktop app. Keep the client ID and client secret in a password manager. Luminara opens a temporary IPv4 loopback listener for this [desktop flow](https://developers.google.com/identity/protocols/oauth2/native-app). See [consent and test users](https://developers.google.com/workspace/guides/configure-oauth-consent) and [desktop clients](https://developers.google.com/workspace/guides/create-credentials).

**Outlook.** In [Entra App registrations](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) register a dedicated public desktop app supporting the account type of A. For the app's common endpoint use the multitenant and personal Microsoft accounts option if permitted by your organization. In Authentication choose Mobile and desktop applications. The trial launcher uses exactly `http://127.0.0.1:53682/`. For the HTTP loopback IP use the manifest editor as described in [Microsoft's redirect guidance](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url). In the Microsoft Graph manifest append that URI to [publicClient.redirectUris](https://learn.microsoft.com/en-us/graph/api/resources/publicclientapplication?view=graph-rest-1.0). Preserve existing entries. If the port is busy, close the other trial instance. Under API permissions choose Microsoft Graph delegated `User.Read`, `Mail.Read` and `offline_access`. Reserve delegated `Mail.Send` for the reviewed dispatch test. Use the Application (client) ID. No client secret, application permissions or tenant-wide consent are needed by this launcher. Follow organizational consent requirements.

## 2. Start read-only

Close other trial sessions. In PowerShell run the commands below from the checkout. Use one provider per session. Replace Gmail with Outlook to test Microsoft. Run the build before entering credentials.

```powershell
Set-Location "$HOME\Desktop\Luminara-Browser\luminara-shell"
npm run build
.\scripts\start-mail-trial.ps1 -Provider Gmail
```

Supply A's primary address, B's primary address and the desktop client ID. Gmail also prompts for its client secret with hidden input. The launcher passes configuration only to the new process, which removes the Google secret from its environment on loading the auth module. Run on a trusted computer. The app needs the secret in memory. Keep the printed trial profile path for cleanup. Each launch uses a new folder under `%LOCALAPPDATA%\Luminara-Trials`. The system browser may still have your usual sessions, so check the account chooser carefully.

## 3. Confirm the read path

From B send A a synthetic question with a unique subject, such as “Trial 0427 · Can you confirm Tuesday?” In Luminara open Mail, choose the matching provider and sign in as A in the system browser. Check client name and requested scopes. Stop on an unexpected publisher, account or permission. Complete MFA yourself. The app checks the primary address before reading messages. A wrong choice can still grant the provider consent, so revoke an accidental grant immediately.

Refresh Mail, open the question, check the sender and create a local draft. Refresh once more to exercise token renewal. Confirm no outgoing message appeared in B. Disconnect and close the app.

## 4. Verify a single reply after release review

Use an independently reviewed test build with the existing matching provider delivery flag supplied by the release process. The launcher refuses delivery without that flag. Add `-Delivery` to the launch command, reenter A and B, reconnect and recreate the draft. Check the exact From, To, subject and body in Approval Inbox. Deny once. Check B, then request a new review and approve once. Authorize only the extra provider send scope for A. Verify one matching threaded reply in B. Check Sent and B before taking any action on an ambiguous result. Never retry an uncertain send automatically.

## 5. Clean up

Disconnect in Mail, quit the isolated app and revoke the OAuth grant in A's provider account. Remove the specific printed trial profile and any downloaded OAuth JSON from this device. Delete the test messages from both mailboxes and retire the test clients when finished. Share only provider, step, elapsed time and sanitized success or error details.

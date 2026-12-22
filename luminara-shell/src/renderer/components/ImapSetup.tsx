import { useState } from "react";
import type { MailCommand } from "../../shared/mail";

export function ImapSetup({ smtp, connect }: { smtp: boolean; connect: (cmd: MailCommand) => void }) {
  const [outgoing, enable] = useState(false);
  return (
    <details className="work">
      <summary>Connect another email provider</summary>
      <p>
        Use the server name and app password supplied by your mail provider. Luminara reads Inbox and the Sent folder if
        available. It keeps headers and short plain-text previews on this device.
      </p>
      <form
        className="work"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          const values = new FormData(e.currentTarget);
          const field = (name: string) => String(values.get(name) ?? "");
          const login = {
            user: field("address").trim(),
            host: field("incoming").trim(),
            password: field("secret"),
            ...(outgoing
              ? {
                  smtpHost: field("outgoing").trim(),
                  smtpPassword: field("outsecret"),
                  smtpPort: field("port") === "587" ? (587 as const) : (465 as const),
                }
              : {}),
          };
          e.currentTarget.reset();
          connect({ action: "connect", service: "imap", login });
        }}
      >
        <label>
          Email address
          <input required name="address" className="field-input" autoComplete="off" type="email" maxLength={254} />
        </label>
        <label>
          Incoming server · IMAP over TLS, port 993
          <input required name="incoming" className="field-input" placeholder="imap.example.com" maxLength={253} />
        </label>
        <label>
          App password
          <input
            required
            name="secret"
            className="field-input"
            type="password"
            autoComplete="new-password"
            maxLength={1024}
          />
        </label>
        {smtp && (
          <label>
            <input type="checkbox" checked={outgoing} onChange={(e) => enable(e.target.checked)} /> Set up outgoing mail with
            individual approvals
          </label>
        )}
        {outgoing && (
          <>
            <label>
              Outgoing server
              <input required name="outgoing" className="field-input" placeholder="smtp.example.com" maxLength={253} />
            </label>
            <label>
              Connection recommended by your provider
              <select name="port" className="field-input">
                <option value="465">TLS from the start (465)</option>
                <option value="587">Require STARTTLS (587)</option>
              </select>
            </label>
            <label>
              Outgoing app password
              <input
                required
                name="outsecret"
                className="field-input"
                type="password"
                autoComplete="new-password"
                maxLength={1024}
              />
            </label>
            <small>Outgoing credentials will be used only after approval. Some servers do not save a Sent copy.</small>
          </>
        )}
        <small>
          Check the server names before connecting. Each server receives the credentials entered for it. Passwords are
          encrypted on this device and excluded from exports.
        </small>
        <button className="btn-primary">Connect and read mail</button>
      </form>
    </details>
  );
}

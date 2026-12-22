import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { shell } from "electron";
import type { Service } from "../shared/mail";

const googleSecret = process.env.LUMINARA_GMAIL_CLIENT_SECRET;
if (process.env.LUMINARA_MAIL_TRIAL === "1") delete process.env.LUMINARA_GMAIL_CLIENT_SECRET;

function config(service: Service) {
  if (service === "gmail")
    return {
      id: process.env.LUMINARA_GMAIL_CLIENT_ID,
      secret: googleSecret,
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      scope: "https://www.googleapis.com/auth/gmail.readonly",
    };
  if (service !== "outlook") throw Error("Invalid service");
  const base = "https://login.microsoftonline.com/common/oauth2/v2.0/";
  return {
    id: process.env.LUMINARA_OUTLOOK_CLIENT_ID,
    secret: undefined,
    authorize: base + "authorize",
    token: base + "token",
    scope: "offline_access User.Read Mail.Read",
  };
}
export function configured() {
  return (["gmail", "outlook"] as const).filter(
    (service) => !!config(service).id && (service === "outlook" || !!config(service).secret),
  );
}
async function exchange(service: Service, params: Record<string, string>, signal: AbortSignal, deliveryOnly = false) {
  const c = config(service);
  if (!c.id) throw Error("Unavailable");
  const body = new URLSearchParams({ ...params, client_id: c.id });
  if (c.secret) body.set("client_secret", c.secret);
  const res = await fetch(c.token, { method: "POST", body, redirect: "error", signal });
  if (!res.ok) throw Error("Reconnect required");
  const v = (await res.json()) as { access_token: string; refresh_token?: string };
  if (!v.access_token || !(v.refresh_token || params.refresh_token || deliveryOnly)) throw Error("Incomplete authorization");
  return { access: v.access_token, refresh: v.refresh_token || params.refresh_token || "" };
}
export function renew(service: Service, token: string, signal: AbortSignal) {
  return exchange(service, { grant_type: "refresh_token", refresh_token: token }, signal);
}
export async function authorize(service: Service, signal: AbortSignal, send = false) {
  const cfg = config(service);
  if (!cfg.id || !configured().includes(service)) throw Error("Unavailable");
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(32).toString("hex");
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const fixed = service === "outlook" && process.env.LUMINARA_MAIL_TRIAL === "1";
      server.listen(fixed ? 53682 : 0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    const redirect = "http://127.0.0.1:" + addr.port + "/";
    const url = new URL(cfg.authorize);
    url.search = new URLSearchParams({
      client_id: cfg.id,
      response_type: "code",
      redirect_uri: redirect,
      scope: cfg.scope,
      state,
      prompt: "select_account",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    if (service === "gmail") {
      if (send) url.searchParams.set("scope", cfg.scope + " https://www.googleapis.com/auth/gmail.send");
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent select_account");
    }
    if (service === "outlook" && send) url.searchParams.set("scope", "User.Read Mail.Read Mail.Send");
    signal.throwIfAborted();
    const code = await new Promise<string>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(Error("Cancelled")), { once: true });
      server.on("request", (req, res) => {
        let u: URL;
        try {
          u = new URL(req.url || "", redirect);
        } catch {
          res.writeHead(400).end();
          return;
        }
        if (
          req.method !== "GET" ||
          req.headers.host !== new URL(redirect).host ||
          u.origin !== new URL(redirect).origin ||
          u.pathname !== "/" ||
          u.searchParams.get("state") !== state
        ) {
          res.writeHead(400).end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          Connection: "close",
        });
        res.end("Return to Luminara to check your connection.");
        const value = u.searchParams.get("code");
        if (value) resolve(value);
        else reject(Error("Denied"));
      });
      void shell.openExternal(url.href).catch(reject);
    });
    return await exchange(
      service,
      { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier },
      signal,
      send,
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

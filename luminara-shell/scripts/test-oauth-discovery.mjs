// Only public issuer metadata leaves this process. Loopback codes and tokens are test values.
import { load } from "./work-module.mjs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
for (const [service, issuer] of Object.entries({
  gmail: "https://accounts.google.com",
  outlook: "https://login.microsoftonline.com/common/v2.0",
})) {
  const res = await fetch(issuer + "/.well-known/openid-configuration", {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(res.status, 200);
  const discovery = await res.json();
  if (discovery.code_challenge_methods_supported) assert.ok(discovery.code_challenge_methods_supported.includes("S256"));
  else console.log(service, "issuer omits PKCE metadata, testing challenge locally only");
  for (const send of [false, true]) {
    let flow;
    const shell = {
      async openExternal(href) {
        const url = new URL(href);
        assert.equal(url.origin + url.pathname, discovery.authorization_endpoint);
        flow = url.searchParams;
        assert.equal(flow.get("code_challenge_method"), "S256");
        assert.equal(/gmail\.send|Mail\.Send/.test(flow.get("scope")), send);
        const redirect = new URL(flow.get("redirect_uri"));
        assert.equal(redirect.hostname, "127.0.0.1");
        if (service === "outlook") assert.equal(redirect.port, "53682");
        redirect.searchParams.set("state", flow.get("state"));
        redirect.searchParams.set("code", "local-only");
        assert.equal((await fetch(redirect)).status, 200);
      },
    };
    const { authorize } = load(
      "main/mail-auth",
      { electron: { shell } },
      {
        process: {
          env: {
            LUMINARA_GMAIL_CLIENT_ID: "fixture",
            LUMINARA_GMAIL_CLIENT_SECRET: "fixture",
            LUMINARA_OUTLOOK_CLIENT_ID: "fixture",
            LUMINARA_MAIL_TRIAL: "1",
          },
        },
        fetch: async (url, opts) => {
          assert.equal(url, discovery.token_endpoint);
          const params = new URLSearchParams(opts.body);
          assert.equal(params.get("redirect_uri"), flow.get("redirect_uri"));
          assert.equal(
            createHash("sha256").update(params.get("code_verifier")).digest("base64url"),
            flow.get("code_challenge"),
          );
          return Response.json({ access_token: "local-only", refresh_token: "local-only" });
        },
      },
    );
    await authorize(service, AbortSignal.timeout(5000), send);
  }
  console.log(service, "PASS live issuer metadata, local PKCE, read and delivery scope separation (no account login)");
}

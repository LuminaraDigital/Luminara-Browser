import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GATEWAY = path.join(ROOT, "gateway");

export const NOW = 1700000000;

export const SECRETS = {
  suite: "suite-test-hmac-secret-0123456789",
  lsi: "lsi-test-hmac-secret-0123456789abc",
  browser: "browser-test-hmac-secret-0123456789",
  signing: "receipt-signing-secret-0123456789abcd",
  browserService: "browser-service-key-do-not-log-0123456789",
};

export function createSqliteD1() {
  const db = new DatabaseSync(":memory:");
  const names = fs.readdirSync(path.join(GATEWAY, "migrations")).filter((name) => name.endsWith(".sql")).sort();
  for (const name of names) {
    db.exec(fs.readFileSync(path.join(GATEWAY, "migrations", name), "utf8"));
  }
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      const bound = {
        _args: [],
        bind(...args) {
          this._args = args;
          return this;
        },
        execSync() {
          const info = stmt.run(...this._args);
          return { success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() {
          return { results: stmt.all(...this._args), success: true };
        },
        async first() {
          return stmt.get(...this._args) ?? null;
        },
        async run() {
          return this.execSync();
        },
      };
      return bound;
    },
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) results.push(statement.execSync());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

export function createEnv(overrides = {}) {
  const calls = [];
  const env = {
    ENVIRONMENT: "test",
    LUMINARA_GATEWAY_ENABLED: "1",
    LUMINARA_SPEND_THRESHOLD_AMOUNT: "0",
    LUMINARA_SPEND_THRESHOLD_CURRENCY: "USD",
    LUMINARA_QUOTE_TTL_SECONDS: "900",
    LUMINARA_AUTH_MAX_SKEW_SECONDS: "300",
    LUMINARA_BROWSER_API_BASE: "https://browser.test.invalid",
    LUMINARA_SIGNING_SCHEME: "v1",
    LUMINARA_GATEWAY_HMAC_SUITE: SECRETS.suite,
    LUMINARA_GATEWAY_HMAC_LSI: SECRETS.lsi,
    LUMINARA_GATEWAY_HMAC_BROWSER: SECRETS.browser,
    LUMINARA_GATEWAY_SIGNING_SECRET: SECRETS.signing,
    LUMINARA_GATEWAY_BROWSER_SERVICE_KEY: SECRETS.browserService,
    NOW_UNIX: String(NOW),
    DB: createSqliteD1(),
    FETCH: async () => {
      throw new Error("network disabled");
    },
    ...overrides,
  };
  env.calls = calls;
  if (!overrides.FETCH) {
    env.FETCH = async (url, init) => {
      calls.push({ url, init });
      throw new Error("network disabled");
    };
  }
  return env;
}

export async function callGateway(env, { method = "GET", path: pathname, body, app = "suite", secret = SECRETS.suite, unix = NOW, headers: extraHeaders = {} }) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const { createHmac } = await import("node:crypto");
  const mac = createHmac("sha256", secret).update(`${unix}.${raw}`).digest("hex");
  const headers = {
    "content-type": "application/json",
    "x-luminara-app": app,
    "x-luminara-signature": `t=${unix},v1=${mac}`,
    ...extraHeaders,
  };
  const res = await worker.fetch(new Request(`https://gateway.test${pathname}`, {
    method,
    headers,
    body: method === "GET" ? undefined : raw,
  }), env);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

export function sha256File(rel) {
  const bytes = fs.readFileSync(path.join(ROOT, rel));
  return createHash("sha256").update(bytes).digest("hex");
}

export function captureLogs(fn) {
  const lines = [];
  const originals = {
    log: console.log,
    error: console.error,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
  };
  for (const key of Object.keys(originals)) {
    console[key] = (...args) => {
      lines.push(args.map((item) => String(item)).join(" "));
    };
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, fnOriginal] of Object.entries(originals)) console[key] = fnOriginal;
    })
    .then((value) => ({ value, lines }));
}

/**
 * Local preview of the Worker fetch handler on 127.0.0.1.
 * This is not a Cloudflare deployment and it does not touch production.
 */

import http from "node:http";
import { HostedApiDO, McpSessionDO, default as worker } from "../src/worker.js";

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    const value = this.map.get(key);
    return value === undefined ? undefined : structuredClone(value);
  }
  async put(key, value) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key) {
    return this.map.delete(key);
  }
}

function namespace(Ctor, env) {
  const instances = new Map();
  return {
    idFromName(name) {
      return `${Ctor.name}:${name}`;
    },
    get(id) {
      const key = String(id);
      if (!instances.has(key)) instances.set(key, new Ctor({ storage: new MemoryStorage() }, env));
      const inst = instances.get(key);
      return {
        fetch(input, init) {
          return inst.fetch(input instanceof Request ? input : new Request(input, init));
        },
      };
    },
  };
}

export function mockPublicFetch(input) {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("en.wikipedia.org/w/api.php")) {
    return new Response(JSON.stringify(["luminara", ["Luminara Edge"], ["Signed public search"], ["https://en.wikipedia.org/wiki/Luminara"]]), { status: 200 });
  }
  if (url.includes("export.arxiv.org/")) {
    return new Response("<feed><entry><id>https://arxiv.org/abs/2501.00001</id><title>Edge Paper</title><summary>Zero-key search.</summary></entry></feed>", { status: 200 });
  }
  if (url.includes("api.github.com/")) {
    return new Response(JSON.stringify({ items: [{ html_url: "https://github.com/LuminaraDigital/Luminara-Browser", full_name: "LuminaraDigital/Luminara-Browser", description: "Hosted search" }] }), { status: 200 });
  }
  if (url.includes("api.crossref.org/")) {
    return new Response(JSON.stringify({ message: { items: [] } }), { status: 200 });
  }
  if (url.endsWith("/robots.txt")) {
    if (url.includes("closed.example")) return new Response("User-agent: *\nDisallow: /\n", { status: 200 });
    if (url.includes("delay.example")) return new Response("User-agent: *\nCrawl-delay: 30\nDisallow:\n", { status: 200 });
    if (url.includes("down.example")) return new Response("no", { status: 503 });
    if (url.includes("missing.example")) return new Response("no", { status: 404 });
    if (url.includes("split.example")) return new Response("User-agent: *\nDisallow: /secret\nAllow: /open\n", { status: 200 });
    return new Response("User-agent: *\nDisallow:\n", { status: 200 });
  }
  if (url.endsWith("/llms.txt")) {
    if (url.includes("public.example.org")) {
      return new Response("# Public Example\n> Public research pages.\n", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  }
  if (url.includes("public.example.org/redir")) {
    return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/admin" } });
  }
  if (url.includes("crawl.example/long")) {
    const body = "Luminara verified crawl segment. ".repeat(120);
    return new Response(`<html><head><title>Long Page</title></head><body><p>${body}</p></body></html>`, { status: 200 });
  }
  if (url.includes("crawl.example/start")) {
    return new Response('<html><head><title>Seed</title></head><body><a href="/a">A</a><a href="/b">B</a><a href="https://evil.example/x">X</a><a href="http://127.0.0.1/no">N</a></body></html>', { status: 200 });
  }
  if (url.includes("crawl.example/a")) return new Response("<html><title>Page A</title><p>Alpha page text</p></html>", { status: 200 });
  if (url.includes("crawl.example/b")) return new Response("<html><title>Page B</title><p>Beta page text</p></html>", { status: 200 });
  if (url.includes("public.example.org/item") || url.includes("open.example/open")) {
    return new Response("<html><head><title>Widget</title></head><body><p>price: 12 USD</p></body></html>", { status: 200 });
  }
  if (url.includes("/secret")) return new Response("<html><title>Secret</title></html>", { status: 200 });
  return new Response(`<html><title>Public</title><p>Body for ${url}</p></html>`, { status: 200 });
}

export async function resolveImpl(host) {
  if (host === "rebind.example" || host === "lan.example") return ["10.1.2.3"];
  if (host === "bench.example") return ["198.18.0.8"];
  if (host === "loop.example") return ["127.0.0.1"];
  return ["93.184.216.34"];
}

export async function startPreview(overrides = {}) {
  const env = {
    APP_VERSION: "5.0.0",
    LUMINARA_OAUTH_SECRET: "test-luminara-edge-oauth-secret-key-0123456789abcdef",
    LUMINARA_ADMIN_SECRET: "test-admin-secret-not-production",
    LUMINARA_CITATION_SECRET: "test-citation-secret-not-production",
    HOSTED_QUOTA_LIMIT: "1000",
    HOSTED_HOST_RATE_MAX: "30",
    HOSTED_CRAWL_BATCH: "1",
    ...overrides,
  };
  env.HOSTED_API = namespace(HostedApiDO, env);
  env.MCP_SESSIONS = namespace(McpSessionDO, env);
  const extra = { fetchImpl: mockPublicFetch, resolveImpl };
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const address = server.address();
      const url = `http://127.0.0.1:${address.port}${req.url}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value == null) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const init = { method: req.method, headers };
      if (req.method !== "GET" && req.method !== "HEAD") init.body = body;
      const response = await worker.fetch(new Request(url, init), env, {}, extra);
      const buf = Buffer.from(await response.arrayBuffer());
      const out = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, out);
      res.end(buf);
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "preview_error" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    env,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

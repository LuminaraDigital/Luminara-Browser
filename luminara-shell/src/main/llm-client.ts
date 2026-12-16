import type { LlmProvider } from "../shared/types";
import { lookup } from "node:dns";
import { Agent, fetch, type Response } from "undici";
import ipaddr from "ipaddr.js";

export function permittedResolution(host: string, address: string): boolean {
  const range = ipaddr.process(address).range();
  return isLoopbackHost(host) ? range === "loopback" : range === "unicast";
}

// Validate the addresses returned to the socket itself so a second lookup cannot change the destination.
export const endpointAgent = new Agent({ connect: { lookup(host, options, callback) {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (!addresses.length || addresses.some(a => !permittedResolution(host, a.address))) {
      return callback(new Error("AI endpoint resolved to a restricted network."), "", 0);
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
} } });

const LUMINARA_ENDPOINT = "https://luminarasuite.com/api/providers/luminara/v1/chat/completions";
export const SECRET_REDACT_RE =
  /(Bearer\s+[A-Za-z0-9._-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|(?:sk-|lm_live_|lm_dev_)[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|\b(?:\d[ -]*?){13,16}\b)/g;

export interface LlmCallOptions {
  provider: LlmProvider;
  model: string;
  baseUrl: string;
  ollamaHost: string;
  apiKey: string;
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  userMessage: string;
  signal: AbortSignal;
  image?: string;
  researchJson?: boolean;
}

const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200"
]);

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function isPrivateLanHost(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
  if (m172) {
    const second = Number(m172[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

export function validateEndpointUrl(raw: string): URL {
  const parsed = new URL(raw.trim());
  const host = parsed.hostname.toLowerCase();
  const bare = host.replace(/^\[|\]$/g, "");
  if (parsed.username || parsed.password) throw new Error("Endpoint URLs cannot contain credentials.");
  if (ipaddr.isValid(bare)) {
    const range = ipaddr.process(bare).range();
    if (range !== "unicast" && !isPrivateLanHost(bare)) throw new Error("Blocked restricted endpoint address.");
  }
  if (
    METADATA_HOSTS.has(bare) ||
    bare.startsWith("169.254.") ||
    bare.startsWith("fe80:") ||
    bare === "fd00:ec2::254"
  ) {
    throw new Error("Blocked metadata or link-local endpoint address.");
  }
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && isPrivateLanHost(bare)) return parsed;
  throw new Error("Remote AI endpoints must use HTTPS (HTTP is allowed only for localhost/LAN).");
}

async function readErrorSnippet(res: Response): Promise<string> {
  try {
    const raw = await res.text();
    try {
      const parsed = JSON.parse(raw) as {
        code?: string;
        reason?: string;
        error?: string | { code?: string; reason?: string; message?: string; confirmation_token?: string };
      };
      const errObj = typeof parsed.error === "object" && parsed.error ? parsed.error : undefined;
      const code = String(errObj?.code ?? parsed.code ?? "").trim();
      const reason = String(
        errObj?.reason ?? errObj?.message ?? parsed.reason ?? (typeof parsed.error === "string" ? parsed.error : "")
      )
        .replace(SECRET_REDACT_RE, "[REDACTED]")
        .replace(/\s+/g, " ")
        .trim();
      if (code || reason) {
        return `: ${code ? `[${code}] ` : ""}${reason.slice(0, 180)}`.trimEnd();
      }
    } catch {
      // Non-JSON upstream error body; fall back to clean text snippet.
    }
    const txt = raw.replace(SECRET_REDACT_RE, "[REDACTED]").replace(/\s+/g, " ").trim();
    return txt ? `: ${txt.slice(0, 180)}` : "";
  } catch {
    return "";
  }
}

function normalizeAnthropicMessages(
  history: Array<{ role: "user" | "assistant"; content: string }>,
  userMessage: string
): Array<{ role: "user" | "assistant"; content: string }> {
  const combined = [...history.slice(-6), { role: "user" as const, content: userMessage }];
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const item of combined) {
    const text = item.content.trim();
    if (!text) continue;
    if (out.length === 0 && item.role !== "user") continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === item.role) {
      prev.content = `${prev.content}\n\n${text}`;
    } else {
      out.push({ role: item.role, content: text });
    }
  }
  return out.length > 0 ? out : [{ role: "user", content: userMessage }];
}

export async function detectOllamaModels(
  host = "http://127.0.0.1:11434"
): Promise<{ available: boolean; models: string[] }> {
  try {
    const base = validateEndpointUrl(host).toString().replace(/\/+$/, "");
    const res = await fetch(`${base}/api/tags`, { dispatcher: endpointAgent, redirect: "error", signal: AbortSignal.timeout(1800) });
    if (!res.ok) return { available: false, models: [] };
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? [])
      .map((m) => (m.name ?? "").trim())
      .filter(Boolean)
      .sort((a, b) => {
        const rank = (s: string) => (/^luminara-(code|mini|pro)/i.test(s) ? 0 : 1);
        return rank(a) - rank(b);
      });
    return { available: true, models };
  } catch {
    return { available: false, models: [] };
  }
}

export async function callLlmProvider(
  opts: LlmCallOptions
): Promise<{ text: string; provider: string; model: string } | null> {
  if (opts.provider === "ollama") {
    const base = validateEndpointUrl(opts.ollamaHost || "http://127.0.0.1:11434")
      .toString()
      .replace(/\/+$/, "");
    let model = opts.model.trim();
    if (!model) {
      const detected = await detectOllamaModels(base);
      model = detected.models[0] || "";
      if (!detected.available || !model) return null;
    }
    const res = await fetch(`${base}/api/chat`, {
      dispatcher: endpointAgent,
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      signal: opts.signal,
      body: JSON.stringify({
        model,
        stream: false,
        ...(opts.researchJson ? {think:false, format:"json", options:{temperature:0,num_predict:350}} : {}),
        messages: [
          { role: "system", content: opts.systemPrompt },
          ...opts.history.slice(-6),
          { role: "user", content: opts.userMessage, ...(opts.image ? { images:[opts.image] } : {}) }
        ]
      })
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}${await readErrorSnippet(res)}`);
    const json = (await res.json()) as { message?: { content?: string } };
    return { text: json.message?.content?.trim() || "(Empty reply)", provider: "Ollama (local)", model };
  }

  if (opts.provider === "anthropic") {
    if (!opts.apiKey) return null;
    const model = opts.model || "claude-sonnet-4-5";
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": opts.apiKey,
        "anthropic-version": "2023-06-01"
      },
      signal: opts.signal,
      body: JSON.stringify({
        model,
        max_tokens: 900,
        system: opts.systemPrompt,
        messages: normalizeAnthropicMessages(opts.history, opts.userMessage)
      })
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}${await readErrorSnippet(res)}`);
    const json = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    const text = (json.content ?? [])
      .filter((b) => !b.type || b.type === "text")
      .map((b) => b.text ?? "")
      .join("")
      .trim();
    return { text: text || "(Empty reply)", provider: "Anthropic", model };
  }

  if (opts.provider === "gemini") {
    if (!opts.apiKey) return null;
    const model = opts.model || "gemini-2.0-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const contents = [
      ...opts.history.slice(-6).map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }]
      })),
      { role: "user", parts: [{ text: opts.userMessage }] }
    ];
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": opts.apiKey
      },
      signal: opts.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: opts.systemPrompt }] },
        contents
      })
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}${await readErrorSnippet(res)}`);
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    };
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    return { text: text || "(Empty reply)", provider: "Gemini", model };
  }

  let endpoint = "https://api.openai.com/v1/chat/completions";
  if (opts.provider === "luminara") {
    if (opts.baseUrl.trim()) {
      const cleanBase = validateEndpointUrl(opts.baseUrl).toString().replace(/\/+$/, "");
      endpoint = cleanBase.endsWith("/chat/completions") ? cleanBase : `${cleanBase}/chat/completions`;
    } else {
      endpoint = LUMINARA_ENDPOINT;
    }
  } else if (opts.provider === "openrouter") {
    endpoint = "https://openrouter.ai/api/v1/chat/completions";
  } else if (opts.provider === "custom") {
    if (!opts.baseUrl.trim()) return null;
    const parsedBase = validateEndpointUrl(opts.baseUrl);
    endpoint = `${parsedBase.toString().replace(/\/+$/, "")}/chat/completions`;
    if (!opts.apiKey && !isLoopbackHost(parsedBase.hostname)) return null;
  }

  if (opts.provider !== "custom" && !opts.apiKey) return null;
  const defaults: Partial<Record<LlmProvider, string>> = { luminara: "luminara-code", openrouter: "anthropic/claude-3.5-sonnet" };
  const model = opts.model || defaults[opts.provider] || "gpt-4o-mini";

  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "LuminaraBrowser/5.0" };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;

  const res = await fetch(endpoint, {
    dispatcher: endpointAgent,
    method: "POST",
    redirect: "error",
    headers,
    signal: opts.signal,
    body: JSON.stringify({
      model,
      ...(opts.provider === "luminara" ? { reasoning_effort: "none", max_tokens: 900 } : {}),
      messages: [
        { role: "system", content: opts.systemPrompt },
        ...opts.history.slice(-6),
        { role: "user", content: opts.userMessage }
      ]
    })
  });
  if (!res.ok) throw new Error(`${opts.provider} HTTP ${res.status}${await readErrorSnippet(res)}`);
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return {
    text: json.choices?.[0]?.message?.content?.trim() || "(Empty reply)",
    provider: opts.provider,
    model
  };
}

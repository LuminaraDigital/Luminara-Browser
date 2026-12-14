import { fetch } from "undici";
import type {
  StackLinkStatus,
  StackStatusSnapshot,
  SuiteDeviceLoginPollResult,
  SuiteDeviceLoginStart
} from "../shared/types";
import { detectOllamaModels, endpointAgent, SECRET_REDACT_RE, validateEndpointUrl } from "./llm-client";

export const DEFAULT_SUITE_URL = "https://luminarasuite.com";
export const DEFAULT_LSI_URL = "https://luminarasi.app";
export const DEFAULT_MESH_HUB_URL = "https://browser.luminarasuite.com";
const USER_AGENT = "LuminaraBrowser/5.0";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export function redactStackText(text: string): string {
  return String(text || "").replace(SECRET_REDACT_RE, "[REDACTED]");
}

async function fetchJsonNoRedirect(
  rawUrl: string,
  init?: { method?: string; body?: Record<string, unknown>; timeoutMs?: number }
): Promise<{ status: number; data: Record<string, unknown> }> {
  const url = validateEndpointUrl(rawUrl).toString();
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  const payload = init?.body ? JSON.stringify(init.body) : undefined;
  if (payload) headers["Content-Type"] = "application/json";
  try {
    const res = await fetch(url, {
      dispatcher: endpointAgent,
      method: init?.method ?? "GET",
      redirect: "error",
      headers,
      body: payload,
      signal: AbortSignal.timeout(init?.timeoutMs ?? 8000)
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      const dec = text.trim() ? (JSON.parse(text) as unknown) : {};
      if (dec && typeof dec === "object" && !Array.isArray(dec)) parsed = dec as Record<string, unknown>;
    } catch {
      parsed = { error: redactStackText(text).slice(0, 180) };
    }
    return { status: res.status, data: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network request failed";
    return { status: 502, data: { error: redactStackText(msg).slice(0, 180) } };
  }
}

async function probeHealth(url: string): Promise<StackLinkStatus> {
  const { status, data } = await fetchJsonNoRedirect(url, { timeoutMs: 6000 });
  if (status < 400) return { ok: true, state: "ready" };
  return {
    ok: false,
    state: "down",
    detail: redactStackText(String(data.error ?? `HTTP ${status}`)).slice(0, 160)
  };
}

export async function fetchStackStatus(opts: {
  apiKey: string;
  ollamaHost: string;
  suiteUrl?: string;
  lsiUrl?: string;
  hubUrl?: string;
  distillUrl?: string;
}): Promise<StackStatusSnapshot> {
  const suiteBase = validateEndpointUrl(opts.suiteUrl || DEFAULT_SUITE_URL).toString().replace(/\/+$/, "");
  const lsiBase = validateEndpointUrl(opts.lsiUrl || DEFAULT_LSI_URL).toString().replace(/\/+$/, "");
  const hubBase = validateEndpointUrl(opts.hubUrl || DEFAULT_MESH_HUB_URL).toString().replace(/\/+$/, "");
  const distillBase = opts.distillUrl?.trim()
    ? validateEndpointUrl(opts.distillUrl).toString().replace(/\/+$/, "")
    : "";

  const [suite, browser_mesh, lsi, ollama, distill] = await Promise.all([
    probeHealth(`${suiteBase}/api/health`),
    probeHealth(`${hubBase}/api/health`),
    probeHealth(`${lsiBase}/api/v1/health`),
    detectOllamaModels(opts.ollamaHost),
    distillBase ? probeHealth(`${distillBase}/api/health`) : Promise.resolve(undefined)
  ]);

  const luminaraModels = ollama.models.filter((m) => /^luminara-(code|mini|pro)/i.test(m));
  const local_ollama: StackLinkStatus = {
    ok: ollama.available,
    state: ollama.available ? "ready" : "offline",
    models: ollama.models,
    luminaraModels
  };
  const ai: StackLinkStatus = opts.apiKey.trim()
    ? { ok: true, state: "configured", detail: "Suite key ready" }
    : { ok: false, state: "not_configured", detail: "Sign in with Luminara Suite or paste a key." };

  const requiredOk = suite.ok && ai.ok && browser_mesh.ok && lsi.ok && (!distill || distill.ok);
  return {
    ok: requiredOk,
    checkedAt: Date.now(),
    links: {
      suite,
      ai,
      browser_mesh,
      lsi,
      local_ollama,
      ...(distill ? { distill } : {})
    }
  };
}

export async function startSuiteDeviceLogin(suiteUrl = DEFAULT_SUITE_URL): Promise<SuiteDeviceLoginStart> {
  const base = validateEndpointUrl(suiteUrl || DEFAULT_SUITE_URL).toString().replace(/\/+$/, "");
  const { status, data } = await fetchJsonNoRedirect(`${base}/api/oauth/device/code`, {
    method: "POST",
    body: { client_name: "Luminara Browser", scope: "mcp:free inference:free" }
  });
  const deviceCode = typeof data.device_code === "string" ? data.device_code.trim() : "";
  const userCode = typeof data.user_code === "string" ? data.user_code.trim() : "";
  const ok = status < 400 && Boolean(deviceCode) && Boolean(userCode);
  return {
    ok,
    deviceCode: deviceCode || undefined,
    userCode: userCode || undefined,
    verificationUri: typeof data.verification_uri === "string" ? data.verification_uri : undefined,
    verificationUriComplete:
      typeof data.verification_uri_complete === "string" ? data.verification_uri_complete : undefined,
    interval: Math.max(2, Number(data.interval ?? 5) || 5),
    expiresIn: Math.max(60, Number(data.expires_in ?? 600) || 600),
    error: ok ? undefined : redactStackText(String(data.error_description ?? data.error ?? `HTTP ${status}`))
  };
}

export async function pollSuiteDeviceLogin(
  deviceCode: string,
  suiteUrl = DEFAULT_SUITE_URL
): Promise<{ result: SuiteDeviceLoginPollResult; accessToken?: string }> {
  const cleanCode = String(deviceCode || "").trim();
  if (!cleanCode) {
    return { result: { ok: false, state: "error", error: "Missing device code." } };
  }
  const base = validateEndpointUrl(suiteUrl || DEFAULT_SUITE_URL).toString().replace(/\/+$/, "");
  const { status, data } = await fetchJsonNoRedirect(`${base}/api/oauth/device/token`, {
    method: "POST",
    body: { device_code: cleanCode, grant_type: DEVICE_GRANT_TYPE }
  });
  const token = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (status < 400 && token) {
    return { result: { ok: true, state: "approved" }, accessToken: token };
  }
  const code = String(data.error ?? "").trim().toLowerCase();
  if (code === "authorization_pending" || code === "slow_down") {
    return {
      result: {
        ok: false,
        state: code,
        interval: Math.max(2, Number(data.interval ?? (code === "slow_down" ? 10 : 5)) || 5)
      }
    };
  }
  if (code === "access_denied" || code === "expired_token") {
    return {
      result: {
        ok: false,
        state: code === "access_denied" ? "denied" : "expired",
        error: redactStackText(String(data.error_description ?? code))
      }
    };
  }
  return {
    result: {
      ok: false,
      state: "error",
      error: redactStackText(String(data.error_description ?? data.error ?? `HTTP ${status}`))
    }
  };
}

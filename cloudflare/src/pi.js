import { hostedDo } from "./hosted_api.js";
import { sha256Hex } from "./policy.js";

const system = "You are Pi, Luminara's browser assistant. Answer concisely in plain text. You cannot see tabs, browse or perform actions. Return only a JSON object with answer (string) and searches (array of up to 3 relevant public search phrases, empty if unnecessary). Never include private details in searches.";

function reply(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function orchestrate(message, env, fetchImpl = fetch, failures = [], preferNvidia = false) {
  const providers = [
    ["Groq", "https://api.groq.com/openai/v1/chat/completions", env.GROQ_API_KEY, env.GROQ_MODEL || "openai/gpt-oss-120b"],
    ["NVIDIA NIM", "https://integrate.api.nvidia.com/v1/chat/completions", env.NVIDIA_API_KEY || env.NVIDIA_NIM_API_KEY, env.NVIDIA_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b"],
  ];
  if (preferNvidia) providers.reverse();
  for (const [provider, endpoint, key, model] of providers) {
    if (!key) continue;
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(16000),
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({
          model, max_tokens: 2048, temperature: 0.3,
          messages: [{ role: "system", content: system }, { role: "user", content: message }],
        }),
      });
      if (!response.ok) {
        failures.push(response.status);
        if ([400, 422].includes(response.status)) break;
        continue;
      }
      const choice = (await response.json()).choices[0];
      if (choice.finish_reason === "content_filter") break;
      const content = choice.message.content.trim();
      if (!content) continue;
      let result;
      try {
        result = JSON.parse(content.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""));
      } catch {
        result = { answer: content };
      }
      if (typeof result?.answer !== "string" || !result.answer.trim()) continue;
      const searches = Array.isArray(result.searches) ? result.searches.filter(q => typeof q === "string" && q.trim() && q.length <= 180).slice(0, 3) : [];
      return { answer: result.answer, searches, provider };
    } catch (err) {
      failures.push(err.name === "TimeoutError" ? "timeout" : err instanceof TypeError ? "transport" : "format");
      // Do not log prompts, provider responses, or request headers.
    }
  }
  return null;
}

export async function handlePi(request, env, fetchImpl) {
  if (request.method !== "POST") return reply({ error: "POST required." }, 405);
  const origin = request.headers.get("Origin");
  const desktop = /^chrome-extension:\/\/[a-p]{32}$/.test(origin) &&
    request.headers.get("X-Luminara-Client") === "newtab";
  if ((!desktop && origin !== new URL(request.url).origin) ||
      request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
    return reply({ error: "Open Pi from Luminara." }, 403);
  }
  if (Number(request.headers.get("Content-Length")) > 32768) return reply({ error: "Message too long." }, 413);
  const message = (await request.json().catch(() => null))?.message;
  if (typeof message !== "string" || !message.trim() || message.length > 4000) {
    return reply({ error: "Send between 1 and 4,000 characters." }, 400);
  }
  if (!env.GROQ_API_KEY && !env.NVIDIA_API_KEY && !env.NVIDIA_NIM_API_KEY) {
    return reply({ error: "Pi is offline. Web search is still available." }, 503);
  }
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  if (!env.LUMINARA_CITATION_SECRET) return reply({ error: "Pi is offline." }, 503);
  const day = Math.floor(Date.now() / 86400000);
  const client = await sha256Hex([env.LUMINARA_CITATION_SECRET, day, ip].join(":"));
  const budget = await hostedDo(env, { op: "pi_budget", day, client });
  if (budget.status !== 200 || !budget.data.ok) {
    return reply({ error: "Pi has reached its daily limit. Web search is still available." }, 429);
  }
  const failures = [];
  const result = await orchestrate(message, env, fetchImpl, failures, desktop && budget.data.preferNvidia);
  return result ? reply(result) : reply({ error: "Pi could not complete this request. Try again later.", failures }, 502);
}

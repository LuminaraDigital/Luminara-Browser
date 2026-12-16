const SENSITIVE_KEY = /authorization|secret|token|api_key|service_key|password/i;
const EPHEMERAL_CRED_KEY = /^oauth_access_token$/i;

export const SECRET_ENV_NAMES = [
  "LUMINARA_GATEWAY_HMAC_SUITE",
  "LUMINARA_GATEWAY_HMAC_LSI",
  "LUMINARA_GATEWAY_HMAC_BROWSER",
  "LUMINARA_GATEWAY_SIGNING_SECRET",
  "LUMINARA_GATEWAY_BROWSER_SERVICE_KEY",
  "DATAFORSEO_LOGIN",
  "DATAFORSEO_PASSWORD",
  "GROQ_API_KEY",
  "NVIDIA_API_KEY",
];

export function stripEphemeralCredentials(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { cleanInput: input, ephemeralSecrets: [] };
  }
  const cleanInput = {};
  const ephemeralSecrets = [];
  for (const [key, value] of Object.entries(input)) {
    if (EPHEMERAL_CRED_KEY.test(key)) {
      if (typeof value === "string" && value.length >= 8) ephemeralSecrets.push(value);
      continue;
    }
    cleanInput[key] = value;
  }
  return { cleanInput, ephemeralSecrets };
}

export function secretValues(env) {
  const values = [];
  for (const name of SECRET_ENV_NAMES) {
    const value = env?.[name];
    if (typeof value === "string" && value.length >= 8) values.push(value);
  }
  values.sort((a, b) => b.length - a.length);
  return values;
}

export function redactText(text, secrets) {
  let out = String(text);
  for (const secret of secrets || []) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export function scrubSecrets(value, secrets) {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubSecrets(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubSecrets(item, secrets);
    return out;
  }
  return value;
}

export function redactForLog(value, secrets) {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactForLog(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = "[redacted]";
        continue;
      }
      out[key] = redactForLog(item, secrets);
    }
    return out;
  }
  return value;
}

export function createLogger(secrets) {
  function emit(level, event) {
    const line = redactText(JSON.stringify(redactForLog(event, secrets)), secrets);
    if (level === "error") console.error(line);
    else console.log(line);
  }
  return {
    info(event) {
      emit("log", event);
    },
    error(event) {
      emit("error", event);
    },
  };
}

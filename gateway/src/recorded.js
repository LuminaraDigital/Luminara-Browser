const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /\b\d{3}[-.]\d{3}[-.]\d{4}\b/;
const SENSITIVE_KEY = /email|phone|ssn|password|authorization|secret|api_key|service_key/i;

export function redactRecorded(value, secrets = []) {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactRecorded(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = "[redacted]";
        continue;
      }
      out[key] = redactRecorded(item, secrets);
    }
    return out;
  }
  return value;
}

export function containsPersonalData(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return EMAIL.test(text) || PHONE.test(text);
}

function redactString(text, secrets) {
  let out = text;
  for (const secret of secrets || []) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  out = out.replace(new RegExp(EMAIL.source, "g"), "[redacted-email]");
  out = out.replace(new RegExp(PHONE.source, "g"), "[redacted-phone]");
  return out;
}

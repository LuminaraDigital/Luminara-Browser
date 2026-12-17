const SENSITIVE_QUERY_KEYS = new Set([
  "token", "access_token", "id_token", "refresh_token", "code", "api_key", "apikey",
  "key", "secret", "client_secret", "password", "passwd", "pwd", "session", "session_id",
  "sessionid", "sid", "auth", "authorization", "sig", "signature", "x-amz-signature",
  "x-amz-security-token", "x-amz-credential", "jwt", "csrf", "csrf_token", "xsrf", "otp"
]);

const SENSITIVE_JSON_KEYS = new Set([
  "cookie", "set-cookie", "cookie2", "authorization", "proxy-authorization",
  "x-api-key", "x-auth-token", "x-csrf-token", "x-xsrf-token",
  "x-amz-security-token", "x-amz-credential", "x-amz-signature", "x-session-token"
]);

const COMMON_SECRET_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: "[REDACTED:PRIVATE_KEY]" },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: "[REDACTED:JWT]" },
  { re: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, replace: "Bearer [REDACTED]" },
  { re: /\bBasic\s+[A-Za-z0-9+/]{12,}=*/gi, replace: "Basic [REDACTED]" },
  { re: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g, replace: "[REDACTED:KEY]" }
];

// Matches JS document.cookie = "..." / '...' / `...` assignments (unescaped string values).
const DOC_COOKIE_RE = /\b(document\.cookie)\s*=\s*(?:"(?:[^"\\\r\n]|\\[\s\S]){0,4000}"|'(?:[^'\\\r\n]|\\[\s\S]){0,4000}'|`(?:[^`\\]|\\[\s\S]){0,4000}`)/g;
const COOKIE_HEADER_FULL_RE = /\b(set-cookie|cookie|cookie2)\s*:\s*[^\r\n]{1,4000}/gi;
// Raw-text fallback (e.g. truncated JSON): stop before quotes or backslashes so JSON escapes stay intact.
const COOKIE_HEADER_RAW_RE = /\b(set-cookie|cookie|cookie2)\s*:\s*[^\r\n"\\]{1,4000}/gi;
const QUERY_PARAM_IN_TEXT_RE = /([?&#])([A-Za-z0-9_.-]{2,40})=([^&#\s"'<>\\]+)/g;
const MAX_JSON_WALK_BYTES = 20 * 1024 * 1024;
const MAX_JSON_WALK_DEPTH = 64;

function scrubParamString(raw: string): { value: string; changed: boolean } {
  let changed = false;
  const value = raw.replace(/(^|&)([A-Za-z0-9_.-]{1,40})=([^&]*)/g, (full, sep: string, key: string, val: string) => {
    if (!SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || val === "REDACTED" || val === "[REDACTED]") return full;
    changed = true;
    return `${sep}${key}=REDACTED`;
  });
  return { value, changed };
}

export function scrubUrlQuery(rawUrl: string): string {
  if (!rawUrl || (!rawUrl.includes("?") && !rawUrl.includes("#") && !rawUrl.includes("@"))) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    let changed = false;
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      changed = true;
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "REDACTED");
        changed = true;
      }
    }
    if (parsed.hash.length > 1 && parsed.hash.includes("=")) {
      const inner = parsed.hash.slice(1);
      const qIdx = inner.indexOf("?");
      if (qIdx >= 0) {
        const res = scrubParamString(inner.slice(qIdx + 1));
        if (res.changed) { parsed.hash = `#${inner.slice(0, qIdx + 1)}${res.value}`; changed = true; }
      } else {
        const res = scrubParamString(inner);
        if (res.changed) { parsed.hash = `#${res.value}`; changed = true; }
      }
    }
    return changed ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl
      .replace(/\/\/[^/\s@]+@/g, "//")
      .replace(QUERY_PARAM_IN_TEXT_RE, (full, sep: string, key: string) =>
        SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) ? `${sep}${key}=REDACTED` : full
      );
  }
}

function redactPlainText(input: string, extraSecret: string | undefined, insideJsonString: boolean): { text: string; count: number } {
  let text = input;
  let count = 0;

  if (extraSecret && extraSecret.length >= 8 && text.includes(extraSecret)) {
    const parts = text.split(extraSecret);
    count += parts.length - 1;
    text = parts.join("[REDACTED]");
  }

  for (const { re, replace } of COMMON_SECRET_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, () => {
      count += 1;
      return replace;
    });
  }

  DOC_COOKIE_RE.lastIndex = 0;
  text = text.replace(DOC_COOKIE_RE, (_full, lhs: string) => {
    count += 1;
    return `${lhs} = "[REDACTED]"`;
  });

  const cookieRe = insideJsonString ? COOKIE_HEADER_FULL_RE : COOKIE_HEADER_RAW_RE;
  cookieRe.lastIndex = 0;
  text = text.replace(cookieRe, (_full, hdr: string) => {
    count += 1;
    return `${hdr}: [REDACTED]`;
  });

  text = text.replace(QUERY_PARAM_IN_TEXT_RE, (full, sep: string, key: string, val: string) => {
    if (!SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || val === "REDACTED" || val === "[REDACTED]") return full;
    count += 1;
    return `${sep}${key}=REDACTED`;
  });

  return { text, count };
}

function walkJson(value: unknown, extraSecret: string | undefined, depth: number): { value: unknown; count: number } {
  if (typeof value === "string") {
    const res = redactPlainText(value, extraSecret, true);
    return { value: res.text, count: res.count };
  }
  if (!value || typeof value !== "object" || depth >= MAX_JSON_WALK_DEPTH) {
    return { value, count: 0 };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const out = value.map((item) => {
      const r = walkJson(item, extraSecret, depth + 1);
      count += r.count;
      return r.value;
    });
    return { value: count > 0 ? out : value, count };
  }
  let count = 0;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    let nextVal = v;
    if (SENSITIVE_JSON_KEYS.has(k.toLowerCase())) {
      if (typeof v === "string" && v !== "[REDACTED]") {
        nextVal = "[REDACTED]";
        count += 1;
      } else if (Array.isArray(v)) {
        nextVal = v.map((el) => {
          if (typeof el === "string" && el !== "[REDACTED]") { count += 1; return "[REDACTED]"; }
          return el;
        });
      }
    } else {
      const r = walkJson(v, extraSecret, depth + 1);
      nextVal = r.value;
      count += r.count;
    }
    Object.defineProperty(out, k, { value: nextVal, enumerable: true, configurable: true, writable: true });
  }
  return { value: count > 0 ? out : value, count };
}

export function redactReaSecrets(input: string, extraSecret?: string): { text: string; count: number } {
  const trimmed = input.trim();
  if (trimmed.length <= MAX_JSON_WALK_BYTES && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const walked = walkJson(parsed, extraSecret, 0);
      return walked.count > 0 ? { text: JSON.stringify(walked.value), count: walked.count } : { text: input, count: 0 };
    } catch {
      // Fall through to safe raw-text redaction for truncated or non-JSON payloads.
    }
  }
  return redactPlainText(input, extraSecret, false);
}

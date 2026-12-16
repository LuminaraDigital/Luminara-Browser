// Canonical JSON for signatures: sorted object keys, no extra whitespace.
// Arrays keep their order. Undefined object fields are dropped.

export function sortValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortValue);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    out[key] = sortValue(value[key]);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

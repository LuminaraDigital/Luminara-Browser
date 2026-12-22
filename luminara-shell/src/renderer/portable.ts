import { triggerDownload } from "./download";

async function fingerprint(content: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Detect transfer corruption. A digest does not authenticate the author.
export async function exportCopy(name: string, data: unknown) {
  const body = JSON.stringify(data);
  const manifest = { schema: "luminara.portable/v1", exportedAt: new Date().toISOString(), sha256: await fingerprint(body), data };
  triggerDownload(name, JSON.stringify(manifest), "application/json");
}

export async function importCopy(file: File) {
  if (file.size > 8_100_000) throw Error("File too large");
  const raw = await file.text();
  const value = JSON.parse(raw);
  if (value.schema !== "luminara.portable/v1") return raw;
  const body = JSON.stringify(value.data);
  if ((await fingerprint(body)) !== value.sha256) throw Error("Damaged file");
  return body;
}

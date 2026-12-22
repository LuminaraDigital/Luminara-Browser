import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { SecretCipher } from "./store";
import type { LiveLensTable } from "../shared/types";

export class LensHistory {
  constructor(
    private directory: string,
    private cipher: SecretCipher,
    private hasSpace?: (spaceId: string) => boolean
  ) {}

  private file(spaceId: string) {
    return path.join(this.directory, "lens-" + createHash("sha256").update(spaceId).digest("hex") + ".bin");
  }

  read(spaceId: string): LiveLensTable[] {
    const file = this.file(spaceId);
    if (!fs.existsSync(file)) return [];
    if (!this.cipher.isAvailable()) throw new Error("History locked");
    const data = JSON.parse(this.cipher.decrypt(fs.readFileSync(file)));
    if (data.version !== 1 || !Array.isArray(data.tables) ||
        !data.tables.every((t: LiveLensTable) => t.spaceId === spaceId && Array.isArray(t.rows))) {
      throw new Error("Unreadable history");
    }
    return data.tables;
  }

  update(spaceId: string, timestamp: number, capture?: LiveLensTable) {
    if (!this.cipher.isAvailable()) throw new Error("History locked");
    const tables = this.read(spaceId).filter(t => t.generatedAt !== timestamp);
    if (capture) {
      if (this.hasSpace && !this.hasSpace(spaceId)) throw new Error("Unknown Space");
      if (capture.spaceId !== spaceId || capture.generatedAt !== timestamp) throw new Error("Stale capture");
      const rows = capture.rows.filter(row => row.captured && /^https?:\/\//i.test(row.url));
      if (!rows.length) throw new Error("No web pages captured");
      tables.unshift({ spaceId, generatedAt: timestamp, rows, saved: true });
    }
    const file = this.file(spaceId);
    if (!tables.length) {
      fs.rmSync(file, { force: true });
      return [];
    }
    tables.splice(10);
    const json = JSON.stringify({ version: 1, tables });
    if (Buffer.byteLength(json) > 4 * 1024 * 1024) throw new Error("History full");
    const sealed = this.cipher.encrypt(json);
    try {
      fs.writeFileSync(file + ".tmp", sealed, { mode: 0o600 });
      fs.renameSync(file + ".tmp", file);
    } finally {
      fs.rmSync(file + ".tmp", { force: true });
    }
    return tables;
  }

  purge(spaceId: string) {
    fs.rmSync(this.file(spaceId), { force: true });
  }
}

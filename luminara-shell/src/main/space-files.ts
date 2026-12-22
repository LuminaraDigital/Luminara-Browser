import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { SecretCipher } from "./store";

type Kind = "board" | "mail" | "connection" | "rea" | "rea-audit";
export class SpaceFiles {
  constructor(
    private root: string,
    private cipher: SecretCipher,
    private hasSpace?: (space: string) => boolean,
  ) {}
  private path(space: string, kind: Kind) {
    return path.join(
      this.root,
      createHash("sha256")
        .update(JSON.stringify([space, kind]))
        .digest("hex") + ".sealed",
    );
  }
  read(space: string, kind: Kind): string | null {
    const file = this.path(space, kind);
    if (!fs.existsSync(file)) return null;
    if (!this.cipher.isAvailable()) throw Error("Locked");
    const value = JSON.parse(this.cipher.decrypt(fs.readFileSync(file)));
    if (value.version !== 1 || value.space !== space || value.kind !== kind || typeof value.data !== "string")
      throw Error("Invalid record");
    return value.data;
  }
  write(space: string, kind: Kind, data: string | null) {
    const file = this.path(space, kind);
    if (data === null) {
      fs.rmSync(file, { force: true });
      return;
    }
    if (this.hasSpace && !this.hasSpace(space)) throw Error("Unknown Space");
    if (!this.cipher.isAvailable() || Buffer.byteLength(data) > 8_000_000) throw Error("Storage unavailable");
    const bytes = this.cipher.encrypt(JSON.stringify({ version: 1, space, kind, data }));
    try {
      fs.writeFileSync(file + ".tmp", bytes, { mode: 0o600 });
      fs.renameSync(file + ".tmp", file);
    } finally {
      fs.rmSync(file + ".tmp", { force: true });
    }
  }
  purge(space: string) {
    for (const kind of ["board", "mail", "connection", "rea", "rea-audit"] as const) {
      fs.rmSync(this.path(space, kind), { force: true });
    }
  }
}

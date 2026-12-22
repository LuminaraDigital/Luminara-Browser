import fs from "node:fs";
import { createHash } from "node:crypto";
import {formatBytes} from "../shared/machine";
export const MAX_FILE_BYTES = 400 * 1024 * 1024;
export async function copyAndHash(source: string, target: string, stopped: () => boolean): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const output = await fs.promises.open(target, "wx", 0o600);
  try {
    for await (const chunk of fs.createReadStream(source)) {
      if (stopped()) throw new Error("The machine was closed while starting.");
      bytes += chunk.length;
      if (bytes > MAX_FILE_BYTES) throw new Error(`Choose a file smaller than ${formatBytes(MAX_FILE_BYTES)}.`);
      hash.update(chunk);
      await output.write(chunk);
    }
  } finally { await output.close(); }
  return { bytes, sha256: hash.digest("hex") };
}


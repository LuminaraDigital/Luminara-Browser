/**
 * Gets pictures out of the engine. On Windows each picture crosses its own private pipe, so the guest's
 * screen never touches the disk and a picture that arrives late has nowhere to land.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { MachineFrame } from "../shared/machine";
import type { Qmp } from "./qemu";

/** Larger than any mode the emulated card offers. The guest picks the size, so it is bounded here. */
const MAX_BYTES = 64 * 1024 * 1024;
const WAIT_MS = 5000;
const unreadable = () => new Error("The machine sent an unreadable picture.");

/** Binary PPM: "P6", width, height, 255, then three bytes a pixel. */
export function readPicture(data: Buffer): MachineFrame {
  const head = /^P6\s(\d{1,4})\s(\d{1,4})\s255\s/.exec(data.subarray(0, 32).toString("latin1"));
  const width = Number(head?.[1]), height = Number(head?.[2]);
  if (!head || !width || !height || data.length !== head[0].length + width * height * 3) throw unreadable();
  // A copy, so the picture owns its memory: a view into a pooled buffer would carry unrelated bytes over IPC.
  return { id: createHash("sha1").update(data).digest("hex"), width, height, rgb: new Uint8Array(data.subarray(head[0].length)) };
}

export class Screen {
  private stopCurrent: ((error: Error) => void) | null = null;
  private closed = false;

  constructor(private readonly folder: string, private readonly platform: NodeJS.Platform) {}

  async capture(qmp: Qmp): Promise<MachineFrame> {
    if (this.closed) throw new Error("The machine stopped.");
    return readPicture(this.platform === "win32" ? await this.throughPipe(qmp) : await this.throughFile(qmp));
  }

  close(): void {
    this.closed = true;
    this.stopCurrent?.(new Error("The machine stopped."));
  }

  private async throughFile(qmp: Qmp): Promise<Buffer> {
    const file = path.join(this.folder, "screen.ppm");
    await qmp.run("screendump", { filename: file, format: "ppm" });
    const handle = await fs.promises.open(file, "r");
    try {
      if ((await handle.stat()).size > MAX_BYTES) throw unreadable();
      return await handle.readFile();
    } finally { await handle.close(); }
  }

  private async throughPipe(qmp: Qmp): Promise<Buffer> {
    const name = `\\\\.\\pipe\\luminara-${randomUUID()}`;
    const server = net.createServer();
    server.maxConnections = 1;
    server.on("error", () => undefined);
    let fail: (error: Error) => void = () => undefined, open: net.Socket | undefined;
    const received = new Promise<Buffer>((resolve, reject) => {
      fail = reject;
      server.once("connection", socket => {
        open = socket;
        const chunks: Buffer[] = [];
        let bytes = 0;
        socket.on("error", reject);
        socket.on("data", chunk => {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) { socket.destroy(); reject(unreadable()); } else chunks.push(chunk);
        });
        socket.once("end", () => resolve(Buffer.concat(chunks)));
      });
    });
    received.catch(() => undefined);
    const timer = setTimeout(() => fail(new Error("The machine did not send a picture.")), WAIT_MS);
    this.stopCurrent = fail;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ path: name, readableAll: false, writableAll: false, exclusive: true }, resolve);
      });
      await Promise.race([qmp.run("screendump", { filename: name, format: "ppm" }), received]);
      return await received;
    } finally {
      clearTimeout(timer);
      if (this.stopCurrent === fail) this.stopCurrent = null;
      open?.destroy();
      server.close();
    }
  }
}

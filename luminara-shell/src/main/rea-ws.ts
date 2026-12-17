import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const DEFAULT_MAX_PAYLOAD = 32 * 1024 * 1024;
const MAX_CONTROL_PAYLOAD = 125;

export interface LoopbackWebSocket {
  sendText(text: string): boolean;
  close(code?: number, reason?: string): void;
  readonly closed: boolean;
}

export interface WebSocketHandlers {
  onMessage: (text: string) => void;
  onClose: () => void;
  maxPayloadBytes?: number;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function rejectUpgrade(socket: Duplex, status: number, label: string): null {
  try {
    if (!socket.destroyed) {
      socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } catch {
    socket.destroy();
  }
  return null;
}

/** Accept a single RFC 6455 text WebSocket connection on loopback with strict headers. */
export function acceptLoopbackWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: WebSocketHandlers
): LoopbackWebSocket | null {
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
    return rejectUpgrade(socket, 403, "Forbidden");
  }
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  const connection = String(req.headers.connection ?? "").toLowerCase();
  const version = String(req.headers["sec-websocket-version"] ?? "");
  const key = String(req.headers["sec-websocket-key"] ?? "").trim();
  if (upgrade !== "websocket" || !connection.includes("upgrade") || version !== "13" || !KEY_RE.test(key)) {
    return rejectUpgrade(socket, 400, "Bad Request");
  }

  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  const maxPayload = handlers.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD;

  try {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
  } catch {
    if (!socket.destroyed) socket.destroy();
    return null;
  }

  let closed = false;
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let expectingContinuation = false;

  const finish = () => {
    if (closed) return;
    closed = true;
    pending = Buffer.alloc(0);
    fragments = [];
    fragmentBytes = 0;
    handlers.onClose();
  };

  const writeRaw = (frame: Buffer): boolean => {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(frame);
      return true;
    } catch {
      socket.destroy();
      finish();
      return false;
    }
  };

  const close = (code = 1000, reason = "") => {
    if (closed) return;
    const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 120);
    const body = Buffer.allocUnsafe(2 + reasonBuf.length);
    body.writeUInt16BE(code, 0);
    reasonBuf.copy(body, 2);
    writeRaw(encodeFrame(0x8, body));
    socket.end();
    finish();
  };

  const failProtocol = (code: number) => {
    close(code);
    if (!socket.destroyed) socket.destroy();
  };

  const parseFrames = () => {
    while (!closed && pending.length >= 2) {
      const b0 = pending[0];
      const b1 = pending[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0 || !masked) return failProtocol(1002);
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        const big = pending.readBigUInt64BE(2);
        if (big > BigInt(maxPayload)) return failProtocol(1009);
        length = Number(big);
        offset = 10;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || length > MAX_CONTROL_PAYLOAD)) return failProtocol(1002);
      if (!isControl && length > maxPayload) return failProtocol(1009);
      if (pending.length < offset + 4 + length) return;

      const mask0 = pending[offset];
      const mask1 = pending[offset + 1];
      const mask2 = pending[offset + 2];
      const mask3 = pending[offset + 3];
      const payloadStart = offset + 4;
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) {
        const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
        payload[i] = pending[payloadStart + i] ^ m;
      }
      pending = pending.subarray(payloadStart + length);

      if (opcode === 0x8) return close(1000);
      if (opcode === 0x9) {
        writeRaw(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        if (expectingContinuation) return failProtocol(1002);
        if (fin) {
          handlers.onMessage(payload.toString("utf8"));
        } else {
          expectingContinuation = true;
          fragments = [payload];
          fragmentBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (!expectingContinuation) return failProtocol(1002);
        fragmentBytes += payload.length;
        if (fragmentBytes > maxPayload) return failProtocol(1009);
        fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(fragments, fragmentBytes);
          fragments = [];
          fragmentBytes = 0;
          expectingContinuation = false;
          handlers.onMessage(full.toString("utf8"));
        }
        continue;
      }

      return failProtocol(1002);
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    if (pending.length > maxPayload + 14) return failProtocol(1009);
    parseFrames();
  });
  socket.on("close", finish);
  socket.on("end", finish);
  socket.on("error", () => {
    if (!socket.destroyed) socket.destroy();
    finish();
  });

  if (head.length > 0) {
    pending = Buffer.from(head);
    parseFrames();
  }

  return {
    sendText: (text: string) => writeRaw(encodeFrame(0x1, Buffer.from(text, "utf8"))),
    close,
    get closed() {
      return closed;
    }
  };
}

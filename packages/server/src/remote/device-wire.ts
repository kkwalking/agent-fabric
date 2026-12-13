import { randomBytes } from "node:crypto";
import { createWebSocketStream, WebSocket } from "ws";
import type { Duplex } from "node:stream";
import { keyPattern } from "./wire.js";

export const HOST_PATH = "/desktop/v1/host";
export const CLIENT_PATH = "/desktop/v1/connect";
export const STREAM_PATH = "/desktop/v1/stream/";
export const LIMIT = 48;
export const FRAME = 128 * 1024;
export const key = () => randomBytes(32).toString("hex");
export const HOST_NAME = "fabric-device";
export const PROXY_HEADER = "x-fabric-desktop-window";

export function relayOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("invalid-relay-origin: use the Relay HTTPS origin (HTTP only for local tests)");
  }
  return url.origin;
}

export function dial(origin: string, path: string, token: string, route?: string): WebSocket {
  const url = new URL(path, relayOrigin(origin));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url, {
    headers: { authorization: `Bearer ${token}`, ...(route ? { "x-fabric-route": route } : {}) },
    followRedirects: false, handshakeTimeout: 8000, maxPayload: FRAME, perMessageDeflate: false,
  });
}

export function waitOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const clear = () => { ws.off("open", open); ws.off("close", fail); ws.off("error", fail); };
    const open = () => { clear(); resolve(); };
    const fail = (err?: unknown) => { clear(); reject(new Error(err instanceof Error && /404/.test(err.message) ? "host-offline: 主机未连接中继" : "relay-unavailable: cannot reach the configured desktop Relay or host")); };
    // Keep one error listener through shutdown, even before a stream is attached.
    ws.on("error", () => {});
    ws.once("open", open);
    ws.once("error", fail);
    ws.once("close", fail);
  });
}

export function bytes(ws: WebSocket): Duplex {
  ws.on("message", (_data, binary) => { if (!binary) ws.terminate(); });
  const stream = createWebSocketStream(ws, { highWaterMark: 32 * 1024 });
  // Node can write a large HTTP body in one call; keep every WebSocket
  // message under the relay limit without buffering the entire body again.
  stream._write = (chunk: Buffer, _encoding, done) => {
    let offset = 0;
    const next = (error?: Error | null) => {
      if (error || offset === chunk.length) { done(error); return; }
      const end = Math.min(offset + FRAME, chunk.length);
      const frame = chunk.subarray(offset, end);
      offset = end;
      ws.send(frame, { binary: true }, next);
    };
    next();
  };
  return stream;
}

export function bridge(a: Duplex, b: Duplex): void {
  const stop = () => { a.destroy(); b.destroy(); };
  for (const stream of [a, b]) {
    stream.on("error", stop);
    stream.once("close", stop);
  }
  a.pipe(b).pipe(a);
}

export function isKey(value: unknown): value is string {
  return typeof value === "string" && keyPattern.test(value);
}

/** Wait for the bounded, versioned line preceding encrypted HTTP, then restore any remaining bytes. */
export async function line(socket: Duplex, limit = 220, timeout = 8000): Promise<string> {
  let pending = Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    const clear = () => {
      clearTimeout(timer);
      socket.off("data", read);
      socket.off("error", fail);
      socket.off("close", fail);
      socket.off("end", fail);
      socket.pause();
    };
    const fail = () => { clear(); reject(new Error("device-handshake: incomplete or invalid response")); };
    const timer = setTimeout(fail, timeout);
    const read = (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      if (pending.length + (end < 0 ? chunk.length : end) > limit) { fail(); return; }
      if (end < 0) { pending = Buffer.concat([pending, chunk]); return; }
      clear();
      if (end + 1 < chunk.length) socket.unshift(chunk.subarray(end + 1));
      resolve(Buffer.concat([pending, chunk.subarray(0, end)]).toString("ascii"));
    };
    socket.on("data", read);
    socket.once("error", fail);
    socket.once("close", fail);
    socket.once("end", fail);
    socket.resume();
  });
}

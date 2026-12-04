import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { failure, equalHash, keyPattern, MAX_PENDING, MAX_REPLY, MAX_REQUEST, record, VERSION } from "./wire.js";
import { html, script } from "./ui.js";
import { desktopRelay } from "./device-relay.js";

export function createRemoteRelay(options: { publicOrigin: string; hostKeySha256: string; deadlineMs?: number }) {
  const origin = new URL(options.publicOrigin);
  if (!keyPattern.test(options.hostKeySha256) || options.publicOrigin !== origin.origin ||
      !(origin.protocol === "https:" || (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new Error("Provide an HTTPS origin and a SHA-256 host key; HTTP is loopback-only.");
  }
  const desktop = desktopRelay(options.hostKeySha256);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_REPLY, perMessageDeflate: false });
  let host: WebSocket | undefined;
  let alive = false;
  let receiving = 0;
  let budget = 240;
  const pending = new Map<string, { finish: (result: unknown, status: number) => void }>();
  const json = (res: ServerResponse, code: number, value: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (req.method === "GET" && (req.url === "/" || req.url === "/app.js")) {
      res.setHeader("content-type", req.url === "/" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8");
      res.end(req.url === "/" ? html : script);
      return;
    }
    if (req.method === "GET" && req.url === "/healthz") {
      json(res, 200, { ok: true });
      return;
    }
    if (req.method !== "POST" || req.url !== "/rpc") {
      json(res, 404, failure("not-found", "Unknown relay route."));
      return;
    }
    if (req.headers.origin !== origin.origin || req.headers["content-type"] !== "application/json") {
      json(res, 403, failure("origin-denied", "Requests must come from the remote console."));
      return;
    }
    // A global budget fits a single-owner relay. Do not trust forwarded IPs.
    if (budget <= 0 || receiving + pending.size >= MAX_PENDING) {
      json(res, 429, failure("relay-busy", "The relay is busy. Retry shortly."));
      req.resume();
      return;
    }
    budget--;
    receiving++;
    let message: unknown;
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > MAX_REQUEST) {
          json(res, 413, failure("request-too-large", "Request exceeds 32 KiB."));
          return;
        }
        chunks.push(chunk);
      }
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      json(res, 400, failure("bad-request", "Expected a JSON request."));
      return;
    } finally { receiving--; }
    if (!record(message) || pending.size >= MAX_PENDING) {
      json(res, 400, failure("bad-request", "Invalid or oversized request queue."));
      return;
    }
    const ws = host;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      json(res, 503, failure("host-offline", "The Fabric host is not connected."));
      return;
    }
    if (ws.bufferedAmount > 2 * MAX_REPLY) {
      json(res, 503, failure("relay-busy", "The host connection is busy."));
      return;
    }
    const id = randomUUID();
    const discard = () => {
      clearTimeout(timer);
      pending.delete(id);
      res.off("close", discard);
    };
    const finish = (value: unknown, status: number) => { discard(); json(res, status, value); };
    const timer = setTimeout(() => finish(failure("relay-timeout", "No reply. Retry a write with the same request ID."), 504),
      options.deadlineMs ?? 15_000);
    pending.set(id, { finish });
    res.once("close", discard);
    ws.send(JSON.stringify({ v: VERSION, id, request: message }), (error) => {
      if (error && pending.has(id)) finish(failure("host-disconnected", "The host disconnected. Retry a write with the same request ID."), 503);
    });
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 100;
  server.on("upgrade", (req, socket, head) => {
    if (desktop.upgrade(req, socket, head)) return;
    const key = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
    if (req.url !== "/host" || !equalHash(options.hostKeySha256, key) || req.headers.origin !== undefined) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (host?.readyState === WebSocket.OPEN) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      host = ws;
      alive = true;
      ws.on("error", () => ws.terminate());
      ws.on("pong", () => { if (host === ws) alive = true; });
      ws.on("message", (bytes, binary) => {
        if (host !== ws || binary) return;
        let msg: unknown;
        try { msg = JSON.parse(bytes.toString()); } catch { return; }
        if (!record(msg) || msg.v !== VERSION || typeof msg.id !== "string" || !record(msg.reply) || typeof msg.reply.ok !== "boolean") return;
        pending.get(msg.id)?.finish(msg.reply, 200);
      });
      ws.once("close", () => {
        if (host !== ws) return;
        host = undefined;
        for (const item of pending.values()) item.finish(failure("host-disconnected", "The host disconnected. Retry a write with the same request ID."), 503);
      });
    });
  });
  const pulse = setInterval(() => {
    if (!host || host.readyState !== WebSocket.OPEN) return;
    if (!alive) host.terminate();
    else { alive = false; host.ping(); }
  }, 15_000);
  const refill = setInterval(() => { budget = Math.min(240, budget + 24); }, 1000);
  pulse.unref();
  refill.unref();
  server.on("close", () => { clearInterval(pulse); clearInterval(refill); desktop.close(); sockets.close(); });
  return { server, disconnectHost: () => { host?.terminate(); desktop.disconnect(); } };
}

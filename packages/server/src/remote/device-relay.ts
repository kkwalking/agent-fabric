import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { bridge, bytes, CLIENT_PATH, FRAME, HOST_PATH, isKey, key, LIMIT, STREAM_PATH } from "./device-wire.js";
import { equalHash } from "./wire.js";

/** Desktop link is independent of the browser RPC. It pairs two outbound byte streams, never terminating their inner TLS. */
export function desktopRelay(hostKeySha256: string, account: (route:unknown, secret:string)=>boolean = ()=>false) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: FRAME, perMessageDeflate: false });
  const hosts = new Map<string, WebSocket>();
  let budget = 180;
  const connections = new Map<string, { route: string; client: WebSocket; peer?: WebSocket; timer: NodeJS.Timeout }>();
  const alive = new Set<WebSocket>();
  const release = (id: string) => {
    const entry = connections.get(id);
    if (!entry) return;
    connections.delete(id);
    clearTimeout(entry.timer);
    entry.client.terminate();
    entry.peer?.terminate();
  };
  const disconnect = (route?: string) => {
    for (const [name, ws] of hosts) if (!route || route === name) {
      hosts.delete(name);
      ws.terminate();
    }
    for (const [id, entry] of connections) if (!route || entry.route === route) release(id);
  };
  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (alive.delete(ws)) ws.ping();
      else ws.terminate();
    }
  }, 15000);
  heartbeat.unref();
  const refill = setInterval(() => { budget = Math.min(180, budget + 30); }, 1000);
  refill.unref();

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = req.url ?? "";
    if (!path.startsWith("/desktop/")) return false;
    const auth = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
    const reject = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); return true; };
    const accept = (run: (ws: WebSocket) => void) => {
      sockets.handleUpgrade(req, socket, head, (ws) => {
        alive.add(ws);
        ws.on("pong", () => alive.add(ws));
        ws.on("error", () => ws.terminate());
        ws.once("close", () => alive.delete(ws));
        run(ws);
      });
      return true;
    };
    if (req.headers.origin !== undefined || !auth) return reject("401 Unauthorized");
    if (path === HOST_PATH) {
      const route = req.headers["x-fabric-route"];
      if (!isKey(route) || (!equalHash(hostKeySha256, auth) && !account(route,auth))) return reject("401 Unauthorized");
      if (hosts.has(route)) return reject("409 Conflict");
      return accept((ws) => {
        hosts.set(route, ws);
        ws.once("close", () => { if (hosts.get(route) === ws) disconnect(route); });
      });
    }
    if (path === CLIENT_PATH) {
      const current = hosts.get(auth);
      if (!current) return reject("404 Not Found");
      if (budget <= 0 || connections.size >= LIMIT || current.bufferedAmount > FRAME) return reject("429 Too Many Requests");
      budget--;
      return accept((client) => {
        const id = key();
        // The client can start TLS as soon as its WS opens. Pause it before
        // the host data socket arrives so its ClientHello isn't discarded.
        client.pause();
        const timer = setTimeout(() => release(id), 8000);
        connections.set(id, { route: auth, client, timer });
        client.once("close", () => release(id));
        current.send(id, (error) => { if (error) release(id); });
      });
    }
    if (path.startsWith(STREAM_PATH)) {
      const id = path.slice(STREAM_PATH.length);
      if (!equalHash(hostKeySha256, auth) && !account(req.headers["x-fabric-route"],auth)) return reject("401 Unauthorized");
      const entry = connections.get(id);
      if (!entry || entry.route !== req.headers["x-fabric-route"] || entry.peer) return reject("404 Not Found");
      return accept((peer) => {
        entry.peer = peer;
        clearTimeout(entry.timer);
        peer.once("close", () => release(id));
        bridge(bytes(entry.client), bytes(peer));
        entry.client.resume();
      });
    }
    return reject("404 Not Found");
  }

  return { upgrade, disconnect, close: () => { disconnect(); clearInterval(heartbeat); clearInterval(refill); sockets.close(); } };
}

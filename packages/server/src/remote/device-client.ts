import { preferredConnection } from "./account-direct.js";
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { connect as tls, type TLSSocket } from "node:tls";
import { bridge, bytes, CLIENT_PATH, dial, HOST_NAME, isKey, key, LIMIT, line, PROXY_HEADER, relayOrigin, waitOpen } from "./device-wire.js";
import { directSocket, type NetworkReader } from "./tailnet.js";
import { digest, equalHash } from "./wire.js";

interface Endpoint { deviceId?:string;addresses?:string[];transport?:string; nodeId?: string; origin: string; route: string; fingerprint: string; label: string }
export type DesktopProfile = Endpoint & { deviceKey: string };

export function parseDesktopInvite(code: string): Endpoint & { invite: string } {
  if (!/^af1\.[A-Za-z0-9_-]{1,1600}$/.test(code)) throw new Error("invalid-pairing-code: copy the full af1 code from the Fabric host");
  const { origin, route, fingerprint, label, invite } = JSON.parse(Buffer.from(code.slice(4), "base64url").toString("utf8"));
  if (!isKey(route) || !isKey(fingerprint) || !isKey(invite) ||
      typeof label !== "string" || !label.trim() || label.length > 64 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(label)) {
    throw new Error("invalid-pairing-code: the host identity in the pairing code is invalid");
  }
  return { origin: relayOrigin(origin), route, fingerprint, label, invite };
}

async function relaySocket(endpoint: Endpoint): Promise<TLSSocket> {
  const ws = dial(endpoint.origin, CLIENT_PATH, endpoint.route);
  let secure: TLSSocket | undefined;
  try {
    const channel = bytes(ws);
    channel.on("error", () => secure?.destroy());
    channel.once("close", () => secure?.destroy());
    await waitOpen(ws);
    // CA validation is replaced only for the INNER socket. The fingerprint is
    // provided out of band and is verified before sending any secret or HTTP.
    secure = tls({ socket: channel, servername: HOST_NAME, minVersion: "TLSv1.3", rejectUnauthorized: false });
    secure.on("error", () => secure?.destroy());
    secure.once("close", () => channel.destroy());
    await new Promise<void>((resolve, reject) => {
      const fail = () => { clearTimeout(timer); reject(new Error("host-tls: cannot establish the encrypted link")); };
      const timer = setTimeout(fail, 8000);
      secure!.once("close", fail);
      secure!.once("secureConnect", () => {
        clearTimeout(timer);
        secure!.off("close", fail);
        const peer = secure!.getPeerCertificate();
        if (peer.fingerprint256?.replaceAll(":", "").toLowerCase() !== endpoint.fingerprint ||
            !(Date.parse(peer.valid_from) <= Date.now() && Date.parse(peer.valid_to) > Date.now())) {
          reject(new Error("host-identity-mismatch: the host TLS certificate does not match the pairing code or has expired"));
        } else resolve();
      });
    });
    return secure;
  } catch (error) {
    secure?.destroy();
    ws.terminate();
    throw error;
  }
}

async function establish(endpoint: Endpoint, command: string, track?: Set<TLSSocket>, info?: (data: unknown) => void, read?: NetworkReader) {
  const secure = endpoint.nodeId ? await directSocket(endpoint.nodeId,endpoint.fingerprint,read) : await preferredConnection(endpoint,()=>relaySocket(endpoint));
  track?.add(secure);
  secure.once("close",()=>track?.delete(secure));
  try {
    secure.write(command + "\n");
    const response = await line(secure, info ? 256 * 1024 : 220);
    if (info && response.startsWith("OK ")) info(JSON.parse(Buffer.from(response.slice(3), "base64url").toString()));
    else if (info || response !== "OK") throw new Error("device-denied: the pairing code expired, was used, or this device was revoked");
    return secure;
  } catch (error) {
    secure.destroy();
    throw error;
  }
}

export async function probeDesktop(profile: DesktopProfile, read?: NetworkReader) {
  let summary: unknown;
  const socket = await establish(profile, "INFO " + profile.deviceKey, undefined, value => { summary = value; }, read);
  socket.destroy();
  return summary;
}

export async function pairDesktop(code: string, deviceKey: string): Promise<DesktopProfile> {
  if (!isKey(deviceKey)) throw new Error("invalid-device-key");
  const { invite, ...endpoint } = parseDesktopInvite(code);
  const socket = await establish(endpoint, `PAIR ${invite} ${deviceKey}`);
  socket.destroy();
  return { ...endpoint, deviceKey };
}

const HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
  "trailer", "transfer-encoding", "upgrade", PROXY_HEADER];
function headers(headers: IncomingHttpHeaders, upgrade = false): IncomingHttpHeaders {
  const result: IncomingHttpHeaders = { ...headers };
  for (const name of [...HOP, ...(headers.connection ?? "").split(",").map((v) => v.trim().toLowerCase())]) delete result[name];
  if (upgrade) { result.connection = "Upgrade"; result.upgrade = "websocket"; }
  return result;
}

export async function openDesktopProxy(profile: DesktopProfile, read?: NetworkReader) {
  if (!isKey(profile.deviceKey) || !isKey(profile.route) || !isKey(profile.fingerprint)) throw new Error("invalid-device-profile");
  const probe = await establish(profile, "OPEN " + profile.deviceKey, undefined, undefined, read);
  probe.destroy();
  const windowKey = key();
  const windowHash = digest(windowKey);
  const active = new Set<TLSSocket>();
  const locals = new Set<Socket>();
  let closed = false;
  let pending = 0;
  const connect = async () => {
    if (closed || active.size + pending >= LIMIT) throw new Error("desktop-link-busy: reconnect in a moment");
    pending++;
    try {
      const socket = await establish(profile, "OPEN " + profile.deviceKey, active, undefined, read);
      if (closed) { socket.destroy(); throw new Error("desktop-link-closed"); }
      return socket;
    } finally { pending--; }
  };
  const agent = new Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 2, timeout: 45000 });
  agent.createConnection = (_options, callback) => {
    void connect().then((socket) => { callback?.(null, socket); socket.resume(); }, (err) => callback?.(err, undefined!));
    return undefined;
  };
  let authority: string;
  const authorize = (req: IncomingMessage) =>
    req.headers.host === authority && equalHash(windowHash, req.headers[PROXY_HEADER]) &&
    (req.headers.origin === undefined || req.headers.origin === `http://${authority}`) &&
    req.url?.startsWith("/") && !req.url.startsWith("//");
  const server = createServer((req, res) => {
    if (!authorize(req)) { res.writeHead(403).end(); return; }
    const upstream = request({ hostname: "127.0.0.1", path: req.url, method: req.method, headers: headers(req.headers), agent });
    upstream.on("response", (response) => {
      res.writeHead(response.statusCode ?? 502, headers(response.headers));
      response.on("error", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent) { res.destroy(); return; }
      // A non-200 response permanently closes Chromium EventSource. Keep its
      // retry loop and Last-Event-ID across a relay outage without replaying writes.
      if (req.method === "GET" && req.headers.accept === "text/event-stream") {
        res.writeHead(200, {"content-type":"text/event-stream","cache-control":"no-store"});
        res.end("retry: 3000\n: relay-unavailable\n\n");
        return;
      }
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end("desktop-relay-unavailable: check the Fabric host and Relay, then reload this window.");
    });
    req.on("error", () => upstream.destroy());
    res.once("close", () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });
  server.headersTimeout = 8000;
  server.maxConnections = 40;
  server.on("connection", (socket) => {
    locals.add(socket);
    socket.once("close", () => locals.delete(socket));
  });
  server.on("upgrade", (req, downstream, head) => {
    const reject = (status: string) => downstream.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (!authorize(req) || req.headers.upgrade?.toLowerCase() !== "websocket" || req.method !== "GET") {
      reject("403 Forbidden"); return;
    }
    downstream.pause();
    downstream.on("error", () => downstream.destroy());
    void connect().then((upstream) => {
      if (downstream.destroyed) { upstream.destroy(); return; }
      const lines = Object.entries(headers(req.headers, true)).flatMap(([name, value]) =>
        value === undefined ? [] : [`${name}: ${Array.isArray(value) ? value.join(", ") : value}`]);
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      bridge(upstream, downstream);
      upstream.resume();
      downstream.resume();
    }, () => reject("502 Bad Gateway"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  authority = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin: `http://${authority}`, windowKey, header: PROXY_HEADER,
    close: () => {
      if (closed) return;
      closed = true;
      server.close();
      agent.destroy();
      for (const socket of locals) socket.destroy();
      for (const socket of active) socket.destroy();
    },
  };
}

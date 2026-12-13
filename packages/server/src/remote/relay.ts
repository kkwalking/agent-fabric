import { accountDirectory, type DirectoryRequest } from "./account-directory.js";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { failure, equalHash, keyPattern, MAX_PENDING, MAX_REPLY, MAX_REQUEST, record, VERSION } from "./wire.js";
import { html, script } from "./ui.js";
import { desktopRelay } from "./device-relay.js";

export function createRemoteRelay(options: { publicOrigin: string; hostKeySha256: string; deadlineMs?: number; accountFile?:string }) {
  const origin = new URL(options.publicOrigin);
  if (!keyPattern.test(options.hostKeySha256) || options.publicOrigin !== origin.origin ||
      !(origin.protocol === "https:" || (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new Error("Provide an HTTPS origin and a SHA-256 host key; HTTP is loopback-only.");
  }
  const subscribers=new Map<WebSocket,string>();
  function invalidate() {
    for(const [ws,id] of subscribers) if(ws.readyState===WebSocket.OPEN) {
      ws.send("changed");
      if(!directory?.member(id)) ws.close(4003,"revoked");
    }
  }
  const directory = options.accountFile ? accountDirectory(options.accountFile, route => { desktop.disconnect(route); hosts.get(route)?.terminate(); },invalidate) : undefined;
  const desktop = desktopRelay(directory ? "" : options.hostKeySha256, (route,secret):boolean => directory?.authorize(route,secret) ?? false);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_REPLY, perMessageDeflate: false });
  const hosts = new Map<string, WebSocket>();
  const alive = new Set<WebSocket>();
  let receiving = 0;
  let budget = 240;
  const pending = new Map<string, { ws: WebSocket; finish: (result: unknown, status: number) => void }>();
  const json = (res: ServerResponse, code: number, value: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; worker-src 'self'; manifest-src 'self'; img-src 'self'; connect-src 'self' " + origin.origin.replace(/^http/,"ws") + "; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (req.method === "GET" && (req.url === "/" || req.url === "/app.js")) {
      res.setHeader("content-type", req.url === "/" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8");
      res.end(req.url === "/" ? html : script);
      return;
    }
    if(req.method==="GET" && req.url==="/manifest.webmanifest") {
      json(res,200,{name:"AgentFabric",short_name:"Fabric",start_url:"/",display:"standalone",theme_color:"#192237",background_color:"#ffffff",
        icons:[{src:"/icon.svg",sizes:"any",type:"image/svg+xml"}]});return;
    }
    if(req.method==="GET" && req.url==="/icon.svg"){
      res.setHeader("content-type","image/svg+xml");
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="30" fill="#192237"/><path d="M28 100L60 26H68L100 100M41 76H86" stroke="#fff" fill="none" stroke-width="13" stroke-linejoin="round"/></svg>');return;
    }
    if(req.method==="GET" && req.url==="/worker.js"){
      res.setHeader("content-type","text/javascript");
      res.end(`const cacheName="fabric-v1";
      self.addEventListener("fetch",e=>{
        const u=new URL(e.request.url);
        if(e.request.method!=="GET"||u.origin!==location.origin||!["/","/app.js","/icon.svg","/manifest.webmanifest"].includes(u.pathname))return;
        e.respondWith(caches.open(cacheName).then(async c=>{
          try{const r=await fetch(e.request);if(r.ok)await c.put(e.request,r.clone());return r;}
          catch(err){return (await c.match(e.request))||Response.error();}
        }));
      });`);return;
    }
    if (req.method === "GET" && req.url === "/healthz") {
      json(res, 200, { ok: true });
      return;
    }
    const operation:Record<string,string>={
      "/v1/auth/login":"login","/v1/auth/logout":"logout","/v1/auth/refresh":"sync",
      "/v1/auth/password":"password","/v1/me":"profile","/v1/devices/rename":"rename",
      "/v1/devices/approve":"approve","/v1/devices/revoke":"revoke"
    };
    const account=directory && Object.hasOwn(operation,req.url??"");
    if (req.method !== "POST" || (!account && req.url !== "/rpc")) {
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
    if (account && directory) {
      try {
        if(!record(message.payload) || message.payload.action!==operation[req.url!]) throw Error("invalid-action");
        const result = await directory.request(message as {payload:DirectoryRequest;signature:string;password?:string});
        json(res,200,result);
      } catch (error) {
        const code=error instanceof Error && /^(desktop-required|login-rate-limited|device-not-enrolled|identity-changed|last-trusted-device|invalid-password|invalid-name|invalid-avatar|account-forbidden)$/.test(error.message)
          ? error.message : "login-denied";
        json(res,403,{code});
      }
      return;
    }
    const ws = typeof message.route === "string" ? hosts.get(message.route) : undefined;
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
    pending.set(id, { ws, finish });
    res.once("close", discard);
    ws.send(JSON.stringify({ v: VERSION, id, request: message }), (error) => {
      if (error && pending.has(id)) finish(failure("host-disconnected", "The host disconnected. Retry a write with the same request ID."), 503);
    });
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 100;
  server.on("upgrade", (req, socket, head) => {
    if(req.url==="/v1/events" && directory) {
      const protocols=req.headers["sec-websocket-protocol"]?.split(",").map(value=>value.trim());
      const token=req.headers.origin===undefined ? /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??"")?.[1]
        : req.headers.origin===origin.origin && protocols?.length===2 && protocols[0]==="fabric-v1"
          ? /^ticket[.]([a-f0-9]{64})$/.exec(protocols[1]!)?.[1] : undefined;
      const id=token && directory.subscribe(token);
      if(!id) {socket.destroy();return;}
      sockets.handleUpgrade(req,socket,head,ws=>{
        subscribers.set(ws,id);
        const deadline=setTimeout(()=>ws.terminate(),60000);
        ws.on("pong",()=>deadline.refresh());
        ws.on("error",()=>ws.terminate());
        ws.once("close",()=>{clearTimeout(deadline);subscribers.delete(ws);});
        ws.send("changed");
      });
      return;
    }
    if (desktop.upgrade(req, socket, head)) return;
    const key = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
    const route = req.headers["x-fabric-route"];
    if (typeof route !== "string" || !keyPattern.test(route) || req.url !== "/host" || ((!!directory || !equalHash(options.hostKeySha256, key)) && !(key && directory?.authorize(route,key))) || req.headers.origin !== undefined) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (hosts.has(route)) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      hosts.set(route, ws);
      alive.add(ws);
      ws.on("error", () => ws.terminate());
      ws.on("pong", () => { if (hosts.get(route) === ws) alive.add(ws); });
      let lastHint=0;
      ws.on("message", (bytes, binary) => {
        if (hosts.get(route) !== ws || binary) return;
        let msg: unknown;
        try { msg = JSON.parse(bytes.toString()); } catch { return; }
        if (record(msg) && msg.v===VERSION && msg.type==="catalog") {
          if(Date.now()-lastHint<150 || !directory?.sharing(route)) return;
          lastHint=Date.now();
          for(const [client,id] of subscribers) {
            const member=directory.member(id);
            if(member?.approved && member.role!=="desktop" && client.readyState===WebSocket.OPEN && !client.bufferedAmount)
              client.send("catalog");
          }
          return;
        }
        if (!record(msg) || msg.v !== VERSION || typeof msg.id !== "string" || !record(msg.reply) || typeof msg.reply.ok !== "boolean") return;
        const item = pending.get(msg.id);
        if (item?.ws === ws) item.finish(msg.reply, 200);
      });
      ws.once("close", () => {
        alive.delete(ws);
        if (hosts.get(route) !== ws) return;
        hosts.delete(route);
        for (const item of pending.values()) if (item.ws === ws) item.finish(failure("host-disconnected", "The host disconnected. Retry a write with the same request ID."), 503);
      });
    });
  });
  const pulse = setInterval(() => {
    for(const ws of subscribers.keys()) ws.ping();
    for (const ws of hosts.values()) {
      if (!alive.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, 15_000);
  const refill = setInterval(() => { budget = Math.min(240, budget + 24); }, 1000);
  pulse.unref();
  refill.unref();
  server.on("close", () => { directory?.close(); clearInterval(pulse); clearInterval(refill); desktop.close(); sockets.close(); });
  return { server, disconnectHost: (route?: string) => {
    if(!route) for(const ws of subscribers.keys()) ws.terminate();
    for (const [name, ws] of hosts) if (!route || route === name) ws.terminate();
    desktop.disconnect(route);
  } };
}

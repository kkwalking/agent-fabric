import { WebSocket } from "ws";
import { failure, MAX_PENDING, MAX_REPLY, MAX_REQUEST, record, VERSION, type Reply } from "./wire.js";

export function relayEndpoint(input: string): string {
  const url = new URL(input);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "wss:" || (url.protocol === "ws:" && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/host") {
    throw new Error("relayUrl must be wss://HOST/host (plain WS is loopback-only)");
  }
  return url.toString();
}

export function connectRemoteHost(config: { relayUrl: string; relayKey: string; route: string }, dispatch: (request: unknown) => Promise<Reply>) {
  const endpoint = relayEndpoint(config.relayUrl);
  let closed = false;
  let state = "connecting";
  let attempt = 0;
  let active = 0;
  let socket: WebSocket | undefined;
  let retry: NodeJS.Timeout | undefined;
  const dial = () => {
    if (closed) return;
    const ws = new WebSocket(endpoint, {
      headers: { "x-fabric-route": config.route, authorization: `Bearer ${config.relayKey}` },
      followRedirects: false, handshakeTimeout: 8000, maxPayload: MAX_REQUEST + 1024, perMessageDeflate: false,
    });
    socket = ws;
    let heartbeat: NodeJS.Timeout | undefined;
    const keepAlive = () => {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => ws.terminate(), 45_000);
      heartbeat.unref();
    };
    ws.once("open", () => { state = "online"; attempt = 0; keepAlive(); });
    ws.on("ping", keepAlive);
    ws.on("error", error => { state = /401/.test(error.message) ? "registration-denied" : "relay-unavailable"; });
    ws.on("message", (bytes, binary) => {
      if (binary || closed) return;
      let frame: unknown;
      try { frame = JSON.parse(bytes.toString()); } catch { return; }
      if (!record(frame) || frame.v !== VERSION || typeof frame.id !== "string" || frame.id.length > 64) return;
      const id = frame.id;
      const send = (reply: Reply) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        let wire = JSON.stringify({ v: VERSION, id, reply });
        if (Buffer.byteLength(wire) > MAX_REPLY) {
          wire = JSON.stringify({ v: VERSION, id, reply: failure("reply-too-large", "The remote response exceeds its limit.") });
        }
        if (ws.bufferedAmount > 2 * MAX_REPLY) ws.terminate();
        else ws.send(wire);
      };
      if (active >= MAX_PENDING) { send(failure("host-busy", "The host is busy. Retry shortly.")); return; }
      active++;
      void dispatch(frame.request).then(send, () => send(failure("host-error", "Remote request failed on the host.")))
        .catch(() => ws.terminate()).finally(() => { active--; });
    });
    ws.once("close", () => {
      clearTimeout(heartbeat);
      if (state === "online") state = "reconnecting";
      if (closed) return;
      const delay = Math.min(15_000, 500 * 2 ** Math.min(attempt++, 5)) + Math.random() * 250;
      retry = setTimeout(dial, delay);
      retry.unref();
    });
  };
  dial();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function invalidate() {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (socket?.readyState === WebSocket.OPEN && !socket.bufferedAmount)
        socket.send(JSON.stringify({ v: VERSION, type: "catalog" }));
    }, 200);
  }
  return Object.assign(() => { closed = true; clearTimeout(timer); clearTimeout(retry); socket?.terminate(); }, { invalidate, status: () => state });
}

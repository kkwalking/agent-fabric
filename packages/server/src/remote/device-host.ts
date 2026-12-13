import { equalHash } from "./wire.js";
import { readFile } from "node:fs/promises";
import { connect as tcp } from "node:net";
import { join } from "node:path";
import { createSecureContext, TLSSocket } from "node:tls";
import type { WebSocket } from "ws";
import { bridge, bytes, dial, HOST_PATH, isKey, LIMIT, line, relayOrigin, STREAM_PATH, waitOpen } from "./device-wire.js";
import { DEVICE_CERT, DEVICE_PRIVATE_KEY, hostConfig, registry } from "./registry.js";

/** Only an authenticated channel may reach the host's loopback workbench. */
export async function attachWorkbench(socket: TLSSocket, port: number, authorized: () => boolean) {
  const upstream = tcp(port, "127.0.0.1");
  socket.once("close", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    upstream.once("connect", resolve);
    upstream.once("error", reject);
    upstream.once("close", reject);
  });
  if (socket.destroyed || !authorized()) { upstream.destroy(); socket.destroy(); return; }
  socket.write("OK\n");
  bridge(socket, upstream);
  socket.resume();
}

/** An enrolled desktop is a trusted workstation, with the authority of the host's local UI. */
export async function connectDesktopHost(dataDir: string, port: number, bind = "127.0.0.1", summary: () => unknown = () => ({ tasks: [] }),
    group?: () => Map<string,string>) {

  const config = hostConfig(dataDir);
  if (!config) return;
  if (bind !== "127.0.0.1") throw new Error("desktop-relay-bind: keep the Fabric host bound to 127.0.0.1");
  const { origin, relayKey, route } = config;
  const endpoint = relayOrigin(origin);
  const grants = registry(dataDir, config);
  let state = "connecting";
  const owners = new Map<WebSocket, string>();
  function revoke(device: string) {
    for (const [ws, owner] of owners) if (owner === device) ws.terminate();
  }
  const context = createSecureContext({
    cert: await readFile(join(dataDir, DEVICE_CERT)),
    key: await readFile(join(dataDir, DEVICE_PRIVATE_KEY)),
    minVersion: "TLSv1.3",
  });
  let stopped = false;
  let control: WebSocket | undefined;
  let retry: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  const links = new Map<string, WebSocket>();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    clearTimeout(deadline);
    clearInterval(watch);
    control?.terminate();
    for (const ws of links.values()) ws.terminate();
  };
  const allowed = () => !stopped && JSON.stringify(hostConfig(dataDir)) === JSON.stringify(config);

  // Disabling/rotating the host config also drops already authenticated HTTP/WS streams.
  const watch = setInterval(() => {
    try {
      if (!allowed()) return stop();
      for (const id of new Set(owners.values())) if (group ? !group().has(id) : !grants.read(id)?.deviceHash) revoke(id);
    } catch { stop(); }
  }, 2000);
  watch.unref();

  async function open(id: string) {
    if (stopped || links.size >= LIMIT || links.has(id)) return;
    const ws = dial(endpoint, STREAM_PATH + id, relayKey, route);
    links.set(id, ws);
    ws.once("close", () => { owners.delete(ws); if (links.get(id) === ws) links.delete(id); });
    let secure: TLSSocket | undefined;
    try {
      const channel = bytes(ws);
      channel.on("error", () => secure?.destroy());
      channel.once("close", () => secure?.destroy());
      await waitOpen(ws);
      secure = new TLSSocket(channel, { isServer: true, secureContext: context });
      secure.on("error", () => secure?.destroy());
      secure.once("close", () => channel.destroy());
      const fields = (await line(secure)).split(" ");
      const deny = () => secure!.end("DENIED\n");
      if (!allowed()) { deny(); return; }
      if (!group && fields[0] === "PAIR" && fields.length === 3) {
        secure.end(grants.pair("desktop", fields[1], fields[2]) ? "OK\n" : "DENIED\n");
        return;
      }
      const member = group && [...group()].find(([,hash])=>equalHash(hash,fields[1]));
      const grant = ["OPEN", "INFO"].includes(fields[0]) && fields.length === 2 &&
        (group ? member && {id:member[0]} : grants.authorize("desktop", fields[1]));
      if (!grant) { deny(); return; }
      if (fields[0] === "INFO") {
        secure.end("OK " + Buffer.from(JSON.stringify(summary())).toString("base64url") + "\n");
        return;
      }
      owners.set(ws, grant.id);
      await attachWorkbench(secure, port, () => allowed() && (group ? group().has(grant.id) : !!grants.read(grant.id)?.deviceHash));
    } catch {
      secure?.destroy();
      ws.terminate();
    }
  }

  function register() {
    if (stopped) return;
    const ws = control = dial(endpoint, HOST_PATH, relayKey, route);
    const pulse = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => ws.terminate(), 45000);
      deadline.unref();
    };
    ws.on("open", () => { state = "online"; pulse(); });
    ws.on("ping", pulse);
    ws.on("error", (error) => { state = /401/.test(error.message) ? "registration-denied" : "relay-unavailable"; });
    ws.on("message", (value, binary) => { const id = value.toString(); if (!binary && isKey(id)) void open(id); });
    ws.once("close", () => {
      if (state === "online") state = "reconnecting";
      clearTimeout(deadline);
      for (const stream of links.values()) stream.terminate();
      if (!stopped) { retry = setTimeout(register, 1500 + Math.random() * 1000); retry.unref(); }
    });
  }
  register();
  return Object.assign(stop, { revoke, status: () => ({
    state: stopped ? "disabled" : state,
    active: [...new Set(owners.values())],
  }) });
}

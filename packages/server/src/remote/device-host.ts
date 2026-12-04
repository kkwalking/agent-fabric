import { readFile, writeFile } from "node:fs/promises";
import { connect as tcp, type Socket } from "node:net";
import { join } from "node:path";
import { createSecureContext, TLSSocket } from "node:tls";
import type { WebSocket } from "ws";
import { bridge, bytes, dial, HOST_PATH, isKey, LIMIT, line, relayOrigin, STREAM_PATH, waitOpen } from "./device-wire.js";
import { digest, equalHash } from "./wire.js";

export const DEVICE_CONFIG = "desktop-relay.json";
export const DEVICE_CERT = "desktop-relay.crt";
export const DEVICE_PRIVATE_KEY = "desktop-relay.key";
export const deviceGrantFile = (dataDir: string, inviteHash: string) => join(dataDir, `desktop-device-${inviteHash}.sha256`);

async function optional(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}

/** An enrolled desktop is a trusted workstation, with the authority of the host's local UI. */
export async function connectDesktopHost(dataDir: string, port: number, bind = "127.0.0.1") {
  const file = join(dataDir, DEVICE_CONFIG);
  const raw = await optional(file);
  if (raw === undefined) return;
  if (bind !== "127.0.0.1") throw new Error("desktop-relay-bind: keep the Fabric host bound to 127.0.0.1");
  const config = JSON.parse(raw);
  const { origin, relayKey, route, inviteHash, expires } = config;
  if (!isKey(relayKey) || !isKey(route) || !isKey(inviteHash) || !Number.isSafeInteger(expires)) {
    throw new Error("desktop-relay-config: invalid configuration; regenerate the pairing code on the host");
  }
  const endpoint = relayOrigin(origin);
  const grantFile = deviceGrantFile(dataDir, inviteHash);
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
  const allowed = async () => !stopped && await optional(file) === raw && !stopped;
  // Disabling/rotating the host config also drops already authenticated HTTP/WS streams.
  let checking = false;
  const watch = setInterval(() => {
    if (checking) return;
    checking = true;
    void allowed().then((yes) => { if (!yes) stop(); }, stop).finally(() => { checking = false; });
  }, 2000);
  watch.unref();

  async function open(id: string) {
    if (stopped || links.size >= LIMIT || links.has(id)) return;
    const ws = dial(endpoint, STREAM_PATH + id, relayKey);
    links.set(id, ws);
    ws.once("close", () => { if (links.get(id) === ws) links.delete(id); });
    let secure: TLSSocket | undefined;
    let upstream: Socket | undefined;
    try {
      const channel = bytes(ws);
      channel.on("error", () => secure?.destroy());
      channel.once("close", () => secure?.destroy());
      await waitOpen(ws);
      secure = new TLSSocket(channel, { isServer: true, secureContext: context });
      secure.on("error", () => secure?.destroy());
      secure.once("close", () => { channel.destroy(); upstream?.destroy(); });
      const fields = (await line(secure)).split(" ");
      const deny = () => secure!.end("DENIED\n");
      if (!await allowed()) { deny(); return; }
      if (fields[0] === "PAIR" && fields.length === 3 && equalHash(inviteHash, fields[1]) && isKey(fields[2])) {
        const device = digest(fields[2]);
        const saved = await optional(grantFile);
        if (saved === undefined && expires > Date.now()) {
          try { await writeFile(grantFile, device, { mode: 0o600, flag: "wx" }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        }
        secure.end((await optional(grantFile)) === device && await allowed() ? "OK\n" : "DENIED\n");
        return;
      }
      if (fields[0] !== "OPEN" || fields.length !== 2 || !equalHash(await optional(grantFile), fields[1]) || !await allowed()) {
        deny();
        return;
      }
      upstream = tcp(port, "127.0.0.1");
      upstream.on("error", () => secure?.destroy());
      await new Promise<void>((resolve, reject) => { upstream!.once("connect", resolve); upstream!.once("error", reject); upstream!.once("close", reject); });
      if (!await allowed() || secure.destroyed) { upstream.destroy(); secure.destroy(); return; }
      secure.write("OK\n");
      bridge(secure, upstream);
      secure.resume();
    } catch {
      upstream?.destroy();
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
    ws.on("open", pulse);
    ws.on("ping", pulse);
    ws.on("error", () => {});
    ws.on("message", (value, binary) => { const id = value.toString(); if (!binary && isKey(id)) void open(id); });
    ws.once("close", () => {
      clearTimeout(deadline);
      for (const stream of links.values()) stream.terminate();
      if (!stopped) { retry = setTimeout(register, 1500 + Math.random() * 1000); retry.unref(); }
    });
  }
  register();
  return stop;
}

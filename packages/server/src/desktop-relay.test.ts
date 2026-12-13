import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as https } from "node:https";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { openDesktopProxy, pairDesktop } from "./remote/device-client.js";
import { connectDesktopHost } from "./remote/device-host.js";
import { registry, DEVICE_CERT, DEVICE_CONFIG, DEVICE_PRIVATE_KEY } from "./remote/registry.js";
import { key } from "./remote/device-wire.js";
import { createRemoteRelay } from "./remote/relay.js";
import { digest } from "./remote/wire.js";

async function listen(server: ReturnType<typeof createServer>, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function until<T>(operation: () => Promise<T>, retry: RegExp): Promise<T> {
  for (let i = 0; i < 70; i++) {
    try { return await operation(); }
    catch (e) { if (!retry.test(String(e)) || i === 69) throw e; await delay(80); }
  }
  throw new Error("unreachable");
}

test("desktop pairing pins the host and conveys authenticated HTTP, SSE and WebSocket without exposing a public workbench", { timeout: 35000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-device-test-"));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = `https://127.0.0.1:${port}`;
  const relayKey = key(), route = key(), device = key();
  const relay = createRemoteRelay({ publicOrigin: origin, hostKeySha256: digest(relayKey) });
  const outerKey = join(dir, "outer.key"), outerCert = join(dir, "outer.crt"), outerConfig = join(dir, "outer.cnf");
  await writeFile(outerConfig, "[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
    "-keyout", outerKey, "-out", outerCert, "-subj", "/CN=127.0.0.1", "-config", outerConfig], { stdio: "pipe" });
  const defaults = getCACertificates("default");
  const cert = await readFile(outerCert, "utf8");
  setDefaultCACertificates([...defaults, cert]);
  // Outer TLS terminates in front of the Relay; the desktop's inner TLS
  // handshake is still end-to-end and uses an independent host key.
  const front = https({ cert, key: await readFile(outerKey) }, (req, res) => relay.server.emit("request", req, res));
  front.on("upgrade", (req, socket, head) => relay.server.emit("upgrade", req, socket, head));
  await listen(front, port);
  await listen(relay.server);

  const body = Buffer.alloc(512000, 42);
  const fake = createServer(async (req, res) => {
    assert.equal(req.headers["x-fabric-desktop-window"], undefined);
    if (req.url === "/sse") {
      res.setHeader("content-type", "text/event-stream");
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 40);
    } else if (req.url === "/echo") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(Buffer.concat(chunks));
    } else res.end("host only");
  });
  const agent = new WebSocketServer({ server: fake });
  agent.on("connection", (ws) => ws.on("message", (value) => ws.send("echo " + value.toString())));
  const hostPort = await listen(fake);
  let stop: (() => void) | undefined;
  let proxy: Awaited<ReturnType<typeof openDesktopProxy>> | undefined;
  let terminal: WebSocket | undefined;
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
      "-keyout", join(dir, DEVICE_PRIVATE_KEY), "-out", join(dir, DEVICE_CERT), "-subj", "/CN=Fabric Test"], { stdio: "pipe" });
    const fingerprint = new X509Certificate(await readFile(join(dir, DEVICE_CERT))).fingerprint256.replaceAll(":", "").toLowerCase();
    const config = { origin, route, relayKey, label: "mini" };
    await writeFile(join(dir, DEVICE_CONFIG), JSON.stringify(config));
    const devices = registry(dir, config);
    const issued = devices.invite("Air", { kind: "desktop" });
    const invite = JSON.parse(Buffer.from(issued.code.slice(4), "base64url").toString()).invite;
    const code = (pin: string, secret = invite) => "af1." + Buffer.from(JSON.stringify({
      origin, route, invite: secret, fingerprint: pin, label: "mini",
    })).toString("base64url");
    stop = await connectDesktopHost(dir, hostPort);
    await assert.rejects(until(() => pairDesktop(code(key()), device), /host-offline|relay-unavailable/), /host-identity-mismatch/);
    await assert.rejects(pairDesktop(code(fingerprint, key()), device), /device-denied/);
    const profile = await pairDesktop(code(fingerprint), device);
    assert.deepEqual(await pairDesktop(code(fingerprint), device), profile);
    await assert.rejects(pairDesktop(code(fingerprint), key()), /device-denied/);
    await assert.rejects(openDesktopProxy({ ...profile, deviceKey: key() }), /device-denied/);
    assert.equal((await fetch(origin + "/api/tasks")).status, 404);
    proxy = await openDesktopProxy(profile);
    assert.equal((await fetch(proxy.origin)).status, 403);
    const headers = { [proxy.header]: proxy.windowKey };
    assert.equal((await fetch(proxy.origin, { headers: { ...headers, Origin: "https://unrelated.invalid" } })).status, 403);
    assert.equal(await (await fetch(proxy.origin, { headers })).text(), "host only");
    assert.deepEqual(Buffer.from(await (await fetch(proxy.origin + "/echo", { method: "POST", headers, body })).arrayBuffer()), body);
    assert.equal(await (await fetch(proxy.origin + "/sse", { headers })).text(), "data: one\n\ndata: two\n\n");
    const attach = async () => {
      const ws = new WebSocket(proxy!.origin.replace("http:", "ws:") + "/terminal", { headers, origin: proxy!.origin });
      await once(ws, "open");
      return ws;
    };
    terminal = await attach();
    terminal.send("live");
    assert.equal(String((await once(terminal, "message"))[0]), "echo live");
    const disconnected = once(terminal, "close");
    relay.disconnectHost();
    await disconnected;
    await until(async () => {
      const response = await fetch(proxy!.origin, { headers });
      if (response.status !== 200) throw new Error("host reconnecting");
      assert.equal(await response.text(), "host only");
    }, /host reconnecting|fetch failed/);
    terminal = await attach();
    const revoked = once(terminal, "close");
    await rm(join(dir, DEVICE_CONFIG));
    await revoked;
    await assert.rejects(openDesktopProxy(profile), /host-offline|relay-unavailable/);
  } finally {
    terminal?.terminate();
    proxy?.close();
    stop?.();
    relay.disconnectHost();
    for (const ws of agent.clients) ws.terminate();
    agent.close();
    fake.closeAllConnections();
    await Promise.all([fake, relay.server, front].map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    setDefaultCACertificates(defaults);
    await rm(dir, { force: true, recursive: true });
  }
});

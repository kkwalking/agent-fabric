import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as http } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { makeFixtures } from "@agentfabric/core/testkit";
import { createServer } from "./remote/transport.test-helper.js";
import { withTestChromium } from "./remote/browser.test-helper.js";
import { openDesktopProxy, pairDesktop, probeDesktop } from "./remote/device-client.js";
import { key } from "./remote/device-wire.js";
import { createRemoteRelay } from "./remote/relay.js";
import { digest } from "./remote/wire.js";

test("paired desktop workbench creates a session on the host, sends live input and reattaches the same PTY after relay loss", { timeout: 35000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-remote-workbench-"));
  const reserve = http();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const relayPort = (reserve.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  const origin = `http://127.0.0.1:${relayPort}`;
  const relayKey = key();
  const relay = createRemoteRelay({ publicOrigin: origin, hostKeySha256: digest(relayKey) });
  const hostDir = join(dir, "mini");
  let host: Awaited<ReturnType<typeof createServer>> | undefined;
  let proxy: Awaited<ReturnType<typeof openDesktopProxy>> | undefined;
  let terminal: WebSocket | undefined;
  const fx = makeFixtures();
  const previousEnv = Object.fromEntries(["PATH", "AGENTFABRIC_PI_BIN", "PI_CODING_AGENT_DIR"].map((name) => [name, process.env[name]]));
  try {
    const project = join(dir, "mini-project");
    const bin = join(dir, "mini-bin");
    const cli = join(bin, "claude");
    await mkdir(project);
    await mkdir(bin);
    await writeFile(cli, "#!/bin/sh\nprintf 'HARNESS_HOST_PID=%s\\n' $$\nprintf '%s' \"$PWD\" > .harness-host\nwhile IFS= read -r line; do printf 'HARNESS_INPUT=%s\\n' \"$line\"; done\n");
    await chmod(cli, 0o755);
    process.env.PATH = `${bin}:${previousEnv.PATH ?? ""}`;
    process.env.AGENTFABRIC_PI_BIN = fx.fakePi;
    process.env.PI_CODING_AGENT_DIR = join(dir, "mini-pi");
    relay.server.listen(relayPort, "127.0.0.1");
    await once(relay.server, "listening");
    // Bootstrap this transport fixture via the legacy invite helper; current
    // desktop enrollment uses account-based approval.
    const output = execFileSync(process.execPath, ["--import", "tsx", "src/remote/device-invite.ts", origin, "Test mini"], {
      cwd: import.meta.dirname + "/..",
      env: { ...process.env, AGENTFABRIC_DATA_DIR: hostDir, FABRIC_RELAY_HOST_KEY: relayKey },
      encoding: "utf8",
    });
    host = await createServer({ dataDir: hostDir, port: 0, staticDir: join(import.meta.dirname, "../../web/dist") });
    const pair = async () => {
      const device = key();
      for (let i = 0; ; i++) {
        try { return await pairDesktop(output.trim(), device); }
        catch (e) { if (i >= 40 || !/host-offline|relay-unavailable/.test(String(e))) throw e; await delay(65); }
      }
    };
    const air = await pair();
    proxy = await openDesktopProxy(air);
    const manage = host.manage as (action:string,args?:unknown)=>Promise<any>;
    const status = await manage("status");
    assert.equal(status.state, "online");
    assert.ok(!JSON.stringify(status).includes(relayKey));
    assert.ok(!JSON.stringify(status).includes(air.deviceKey));
    const issued = await manage("invite", {label:"Second Air",access:{kind:"desktop"}});
    const other = await pairDesktop(issued.code,key());
    assert.deepEqual(await probeDesktop(other),{tasks:[],active:0});
    await manage("revoke",{id:issued.id});
    await assert.rejects(probeDesktop(other),/device-denied/);
    const second = await createServer({dataDir:join(dir,"secondary"),port:0});
    try {
      const command = second.manage as typeof manage;
      await command("configure",{origin,relayKey,label:"Studio"});
      const invite = await command("invite",{label:"Air",access:{kind:"desktop"}});
      for (let i=0;(await command("status")).state !== "online" && i<50;i++) await delay(40);
      const studio = await pairDesktop(invite.code,key());
      assert.notEqual(air.route,studio.route);
      await assert.rejects(probeDesktop({...studio,deviceKey:air.deviceKey}),/device-denied/);
      await command("disable");
      await assert.rejects(probeDesktop(studio),/host-offline|relay-unavailable|device-handshake|host-tls/);
      assert.deepEqual(await probeDesktop(air),{tasks:[],active:0});
    } finally {
      second.shutdown();
      second.server?.close();
      second.server?.closeAllConnections();
    }
    const extra = { [proxy.header]: proxy.windowKey };
    const page = await fetch(proxy.origin, { headers: extra });
    const cookie = page.headers.get("set-cookie")?.split(";")[0];
    assert.match(cookie ?? "", /^af_token=/);
    await page.text();
    const api = async (path: string, data?: unknown, request?: string) => {
      const response = await fetch(proxy!.origin + path, {
        method: data === undefined ? "GET" : "POST",
        headers: { ...extra, cookie: cookie!, "content-type": "application/json", ...(request ? {"x-fabric-request":request} : {}) },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      const result = await response.text();
      assert.ok(response.ok, `${response.status} ${result}`);
      return JSON.parse(result);
    };
    const { workspace } = await api("/api/kanban/workspaces", { rootPath: project });
    const { card } = await api(`/api/kanban/workspaces/${workspace.id}/cards`, { prompt: "Desktop relay smoke test", agentId: "claude" });
    const { session } = await api(`/api/kanban/cards/${card.id}/start`, {});
    assert.equal(session.status, "running");
    const attach = () => {
      terminal = new WebSocket(proxy!.origin.replace("http:", "ws:") + `/api/kanban/sessions/${session.id}/terminal`, {
        origin: proxy!.origin, headers: { ...extra, cookie: cookie! },
      });
      let text = "";
      terminal.on("message", (data, binary) => {
        if (binary) text += data.toString();
        else {
          const frame = JSON.parse(data.toString());
          if (frame.type === "restore") text += frame.data;
        }
      });
      return { ws: terminal, read: () => text };
    };
    const outputFrom = async (read: () => string, pattern: RegExp) => {
      for (let i = 0; i < 90; i++) {
        const result = pattern.exec(read());
        if (result) return result;
        await delay(50);
      }
      assert.fail(`No ${pattern}; saw ${read()}`);
    };
    let client = attach();
    await once(client.ws, "open");
    const pid = (await outputFrom(client.read, /HARNESS_HOST_PID=(\d+)/))[1];
    assert.equal(await readFile(join(project, ".harness-host"), "utf8"), project);
    client.ws.send(Buffer.from("desktop-first\r"));
    await outputFrom(client.read, /HARNESS_INPUT=desktop-first/);
    const disconnected = once(client.ws, "close");
    relay.disconnectHost();
    await disconnected;
    for (let i = 0; ; i++) {
      try { client = attach(); await once(client.ws, "open"); break; }
      catch (e) { if (i >= 45) throw e; await delay(80); }
    }
    assert.equal((await outputFrom(client.read, /HARNESS_HOST_PID=(\d+)/))[1], pid);
    client.ws.send(Buffer.from("desktop-after-reconnect\r"));
    await outputFrom(client.read, /HARNESS_INPUT=desktop-after-reconnect/);
    assert.equal((await api(`/api/kanban/cards/${card.id}/session`)).session.id, session.id);
    await api(`/api/kanban/cards/${card.id}/stop`, {});
    client.ws.terminate();

    const runtimes = await api("/api/harnesses");
    const pi = runtimes.find((runtime: { kind: string }) => runtime.kind === "pi");
    assert.ok(pi);
    assert.equal(pi.installed, true);
    const models = await api("/api/harnesses/pi/models");
    assert.ok(models.some((option: { value: string }) => option.value === "local/pi-fixture-model"));
    const request = digest(air.deviceKey) + "." + randomUUID();
    const input = { workspaceId: workspace.id, harness: pi.id, harnessModel: "local/pi-fixture-model", prompt: "Standard remote task" };
    const { run: headless } = await api("/api/runs",input,request);
    assert.equal((await api("/api/message-receipts/"+request)).run.id,headless.id);
    assert.equal((await api("/api/runs",input,request)).run.id,headless.id);
    await assert.rejects(api("/api/runs",{...input,prompt:"Different"},request),/request-conflict/);
    assert.ok((await probeDesktop(air) as any).tasks.some((t:any)=>t.runId===headless.id));
    assert.equal(headless.harnessModel, "local/pi-fixture-model");
    for (let i = 0; ; i++) {
      const result = await api(`/api/runs/${headless.id}`);
      if (result.status === "completed") break;
      if (i === 60 || result.status === "failed") assert.fail(JSON.stringify(result));
      await delay(70);
    }
    const events = await api(`/api/runs/${headless.id}/events`);
    assert.ok(events.some((event: { type: string; data: { role?: string } }) => event.type === "agent.message" && event.data.role === "assistant"));

    const followId = digest(air.deviceKey) + "." + randomUUID();
    const follow = {prompt:"Continue on the mini",fromRunId:headless.id,harness:pi.id,mode:"resume"};
    const path = "/api/tasks/" + headless.taskId + "/continue";
    const accepted = await api(path,follow,followId);
    assert.equal((await api(path,follow,followId)).run.id,accepted.run.id);
    assert.equal((await api("/api/message-receipts/"+followId)).run.id,accepted.run.id);
    await assert.rejects(api(path,follow,digest(other.deviceKey)+"."+randomUUID()),/task-busy|task-state-invalid/);
    assert.equal((await api("/api/tasks/"+headless.taskId+"/runs")).length,2);
    // The relay can acknowledge a continuation before the native process
    // finishes. Wait for the host to persist the reply before removing its store.
    for (let i = 0; ; i++) {
      const result = await api("/api/runs/" + accepted.run.id);
      if (result.status === "completed" && host.summary().active === 0) break;
      if (i === 80 || result.status === "failed") assert.fail(JSON.stringify(result));
      await delay(70);
    }
    const chromium = process.env.FABRIC_TEST_CHROMIUM;
    if (chromium) {
      // Electron adds this exact header for the isolated workbench partition.
      // CDP verifies the production renderer via the same loopback bridge.
      await withTestChromium(chromium, join(dir, "chromium"), async ({ send, run, until, step }) => {
        await send("Network.enable");
        await send("Network.setExtraHTTPHeaders", { headers: extra });
        step("opening the real Fabric task composer through the desktop bridge");
        await send("Page.navigate", { url: proxy!.origin + "/new" });
        await until(() => run("document.querySelector('textarea') !== null && document.body.innerText.includes('mini-project')"), Boolean);
        assert.equal(await run("document.title.includes('Agent')"), true);
        assert.equal(await run("'agentfabric' in window"), false, "not the local privileged preload");
        assert.equal(await run("document.body.innerText.includes('Agent Fabric Remote')"), false, "not the separate relay console");
      });
    }
  } finally {
    terminal?.terminate();
    proxy?.close();
    host?.shutdown();
    host?.server?.close();
    host?.server?.closeAllConnections();
    relay.disconnectHost();
    await new Promise<void>((resolve) => { relay.server.close(() => resolve()); relay.server.closeAllConnections(); });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(fx.dir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true, maxRetries: 6 });
  }
});

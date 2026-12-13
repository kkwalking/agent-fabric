import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostHarnessCatalog, Store, TaskService, WorkspaceService } from "@agentfabric/core";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { WebSocket } from "ws";
import { createServer } from "./remote/transport.test-helper.js";
import { createRemoteRelay } from "./remote/relay.js";
import { relayEndpoint } from "./remote/link.js";
import { verifyRemoteBrowser } from "./remote/browser.test-helper.js";
import { configureHost, registry } from "./remote/registry.js";
import { digest } from "./remote/wire.js";


const relayKey = "b".repeat(64);
const device = "c".repeat(64);
const wrongDevice = "d".repeat(64);

async function listen(server: ReturnType<typeof createHttpServer>, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

test("outbound relay verifies pairing, scoping, event cursors, reconnect, native resume and revocation", { timeout: 45_000 }, async () => {
  const fx = makeFixtures();
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-state"), FAKE_PI_SLEEP_MS: "350" });
  const dataDir = join(fx.dir, "fabric");

  const reservation = createHttpServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const relay = createRemoteRelay({ publicOrigin: origin, hostKeySha256: digest(relayKey) });
  let dropNextReply = false;
  relay.server.prependListener("request", (req, res) => {
    if (req.url !== "/rpc" || !dropNextReply) return;
    dropNextReply = false;
    // Fabric still accepts the request; only the response to the browser is lost.
    res.end = (() => { res.destroy(); return res; }) as typeof res.end;
  });
  await listen(relay.server, port);
  let host: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    const store = await Store.open(dataDir);
    await mkdir(join(fx.dir, "shared"));
    await mkdir(join(fx.dir, "private"));
    const service = new WorkspaceService(store);
    const shared = await service.create({ type: "local", name: "Shared", path: join(fx.dir, "shared") });
    const secret = await service.create({ type: "local", name: "Private", path: join(fx.dir, "private") });
    const runtimes = hostHarnessCatalog().list().filter(r => ["codex", "claude-code", "pi"].includes(r.kind));
    assert.equal(runtimes.length, 3);
    const pi = runtimes.find(r => r.kind === "pi")!;
    const tasks = new TaskService(store);
    const seeded = await tasks.create({ workspaceId: secret.id, harness: pi.id, prompt: "Private prompt" });
    const config = configureHost(dataDir, origin, relayKey, "Mini");
    const devices = registry(dataDir, config);
    const scope = { kind: "browser" as const, role: "operate" as const, workspaceIds: [shared.id], harnesses: runtimes.map(r => r.id) };
    const issue = devices.invite("Phone", scope);
    const secretOf = (code: string) => JSON.parse(Buffer.from(code.slice(5), "base64url").toString()).invite;
    const invite = secretOf(issue.code);
    const rpc = async (op: string, args: Record<string, unknown> = {}, deviceKey = device, requestOrigin = origin) => {
      const response = await fetch(origin + "/rpc", { method: "POST", headers: { origin: requestOrigin, "content-type": "application/json" },
        body: JSON.stringify({ route: config.route, op, args, deviceKey }) });
      return response.json();
    };
    const waitFor = async (call: () => Promise<any>, predicate: (v: any) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const res = await call();
        if (predicate(res)) return res;
        await delay(55);
      }
      assert.fail("Expected state not reached");
    };
    assert.equal((await rpc("catalog")).code, "host-offline");
    const wrong = new WebSocket(origin.replace("http","ws") + "/host", { headers: { authorization: `Bearer ${wrongDevice}` } });
    assert.match(String((await once(wrong, "error"))[0]), /401/);
    host = await createServer({ dataDir });
    await waitFor(() => rpc("catalog"), r => r.code === "device-denied");
    const page = await fetch(origin);
    assert.equal(page.headers.get("set-cookie"), null);
    assert.match(await page.text(), /AgentFabric · 远程会话/);
    assert.equal((await fetch(origin + "/api/tasks")).status, 404);
    assert.equal((await rpc("catalog", {}, device, "https://other.invalid")).code, "origin-denied");
    assert.equal((await rpc("pair", { invite: "invalid", deviceKey: device })).code, "pair-denied");
    assert.equal((await rpc("pair", { invite, deviceKey: device })).ok, true);
    assert.equal((await rpc("pair", { invite, deviceKey: device })).ok, true);
    assert.equal((await rpc("pair", { invite, deviceKey: wrongDevice })).code, "pair-denied");
    assert.equal((await rpc("catalog", {}, wrongDevice)).code, "device-denied");
    const inventory = (await rpc("catalog")).data;
    assert.deepEqual(inventory.workspaces, [{ id: shared.id, name: shared.name }]);
    assert.equal(inventory.harnesses.length, 3);
    assert.doesNotMatch(JSON.stringify(inventory), /Private|path|secret/);
    assert.equal((await rpc("task", { taskId: seeded.id })).code, "not-found");
    const start = { workspaceId: shared.id, harness: pi.id, prompt: "Summarize a harmless fixture.", requestId: "start-pi" };
    assert.equal((await rpc("start", { ...start, workspaceId: secret.id })).code, "scope-denied");
    assert.equal((await rpc("start", { ...start, cwd: fx.dir })).code, "bad-request");
    for (const runtime of runtimes) {
      const args = { ...start, harness: runtime.id, requestId: `start-${runtime.kind}`, ...(runtime.kind === "pi" ? { harnessModel: "local/pi-fixture-model" } : {}) };
      if (runtime.kind === "pi") {
        dropNextReply = true;
        await assert.rejects(rpc("start", args), /fetch failed/);
      }
      const a = await rpc("start", args);
      assert.equal(a.ok, true, JSON.stringify(a));
      const { id, taskId } = a.data;
      const settled = await waitFor(() => rpc("events", { runId: id, after: 0 }), r => r.data?.run.status === "completed");
      assert.ok(settled.data.events.some((e: any) => e.role === "assistant"), JSON.stringify(settled));
      assert.deepEqual((await rpc("events", { runId: id, after: settled.data.cursor })).data.events, []);
      assert.equal((await rpc("start", args)).data.id, id);
      assert.equal((await rpc("start", { ...args, prompt: "Not the same" })).code, "request-conflict");
      assert.equal((await rpc("task", {taskId})).data.runs.length, 1);
      if (runtime.kind !== "pi") continue;
      relay.disconnectHost();
      await waitFor(() => rpc("catalog"), r => r.code === "host-offline");
      await waitFor(() => rpc("catalog"), r => r.ok);
      assert.equal((await rpc("start", args)).data.id, id);
      const follow = { taskId, expectedRunId: id, prompt: "Continue the same harmless task.", requestId: "follow-pi" };
      const turn = await rpc("continue", follow);
      assert.equal(turn.ok, true, JSON.stringify(turn));
      assert.notEqual(turn.data.id, id);
      await waitFor(() => rpc("events", { runId: turn.data.id, after: 0 }), r => r.data?.run.status === "completed");
      assert.equal((await rpc("continue", follow)).data.id, turn.data.id);
      assert.equal((await rpc("task", {taskId})).data.runs.length, 2);
    }
    const cancelled = await rpc("start", { ...start, requestId: "cancel-pi" });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal((await rpc("cancel", { runId: cancelled.data.id })).ok, true);
    await waitFor(() => rpc("events", { runId: cancelled.data.id, after: 0 }), r => r.data?.run.status === "cancelled");

    host.shutdown(); host = await createServer({ dataDir });
    await waitFor(() => rpc("catalog"), r => r.ok);
    assert.equal((await rpc("start", start)).code, "request-conflict");
    const result = await rpc("start", { ...start, harnessModel: "local/pi-fixture-model" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal((await rpc("task", { taskId: result.data.taskId })).data.runs.length, 2);
    assert.equal(devices.read(issue.id)?.deviceHash, digest(device));
    const reader = devices.invite("Viewer", { ...scope, role: "read" });
    assert.equal((await rpc("pair", { invite: secretOf(reader.code), deviceKey: wrongDevice })).ok, true);
    assert.equal((await rpc("catalog", {}, wrongDevice)).data.role, "read");
    for (const op of ["start","continue","cancel","decide","control","receipt"]) assert.equal((await rpc(op, start, wrongDevice)).code, "scope-denied");
    assert.equal((await rpc("receipt", { requestId: "start-pi" })).data.id, result.data.id);
    devices.revoke(issue.id);
    assert.equal((await rpc("catalog")).code, "device-denied");
    assert.equal((await rpc("cancel", {runId: result.data.id})).code, "device-denied");
    if (process.env.FABRIC_TEST_CHROMIUM) {
      await verifyRemoteBrowser(process.env.FABRIC_TEST_CHROMIUM, join(fx.dir, "chromium"), origin, devices.invite("Chrome", scope).code);
    }
  } finally {
    host?.shutdown();
    relay.disconnectHost();
    await new Promise<void>((resolve) => { relay.server.close(() => resolve()); relay.server.closeAllConnections(); });
    restore();
    await rm(fx.dir, { recursive: true, force: true, maxRetries: 6 });
  }
});

test("plain relay transport is restricted to local development", () => {
  assert.throws(() => relayEndpoint("ws://relay.example/host"), /wss/);
  assert.throws(() => relayEndpoint("wss://relay.example/host?token=example"), /wss/);
  assert.equal(relayEndpoint("wss://relay.example/host"), "wss://relay.example/host");
});

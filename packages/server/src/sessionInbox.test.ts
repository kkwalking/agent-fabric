import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { Store, type Run, type Task } from "@agentfabric/core";
import { createServer } from "./app.js";
import { sessionInboxRows } from "./sessionInbox.js";

const t0 = "2026-01-01T00:00:00.000Z";
const t1 = "2026-01-01T00:01:00.000Z";
const t2 = "2026-01-01T00:02:00.000Z";
const task = (id: string): Task => ({ id, title: id, prompt: "test", createdAt: t0 });
const run = (id: string, taskId: string, status: Run["status"], time = t1): Run => ({
  id, taskId, taskTitle: taskId, status, createdAt: time, updatedAt: time, artifactIds: [], eventCount: 0,
});

test("completion does not mark a conversation done; new runs and board turns reopen it", () => {
  const item = task("session");
  const inFlight = () => true;
  const first = run("first", item.id, "completed");
  assert.equal(sessionInboxRows([item], [first], inFlight)[0].inboxStatus, "pending");
  item.inboxDisposition = { state: "done", at: t2, through: JSON.stringify([first.id, null]) };
  assert.equal(sessionInboxRows([item], [first], inFlight)[0].inboxStatus, "done");
  const next = run("next", item.id, "running", t2);
  assert.equal(sessionInboxRows([item], [first, next], inFlight)[0].inboxStatus, "running");
  assert.equal(sessionInboxRows([item], [first, { ...next, status: "failed" }], inFlight)[0].inboxStatus, "pending");
  item.execution = {
    phase: "agent.running", status: "running", updatedAt: t2,
    stages: { agent: { status: "completed", at: t2 } },
  };
  assert.equal(sessionInboxRows([item], [first], inFlight)[0].inboxStatus, "pending", "another turn of the same board run");
  assert.deepEqual(sessionInboxRows([{ ...item, deletedAt: t2 }], [first, next], inFlight), []);
});

test("HTTP inbox triage persists on host and never mutates or stops runs", { timeout: 15000 }, async () => {
  const fx = makeFixtures();
  const dataDir = join(fx.dir, "fabric"), cwd = join(fx.dir, "work");
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-home"), FAKE_PI_SLEEP_MS: "900" });
  await mkdir(cwd);
  const store = await Store.open(dataDir);
  await store.insert("tasks", task("needs-review"));
  await store.insert("tasks", task("busy"));
  await store.insert("tasks", { ...task("removed"), deletedAt: t0 });
  await store.insert("runs", run("completed", "needs-review", "completed"));
  await store.insert("runs", run("live", "busy", "running"));
  const handle = await createServer({ dataDir, port: 0 });
  const server = handle.server!;
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const get = async (path: string) => {
    const response = await fetch(origin + path, { headers });
    assert.equal(response.status, 200);
    return await response.json();
  };
  const move = async (id: string, state: string) => fetch(origin + `/api/tasks/${id}/inbox`, {
    method: "PATCH", headers, body: JSON.stringify({ state }),
  });
  const rows = async () => Object.fromEntries((await get("/api/session-inbox")).map((r: any) => [r.id, r.inboxStatus]));
  const abort = new AbortController();
  try {
    // A stale headless run persisted by an old process is not actually running.
    assert.deepEqual(await rows(), { "needs-review": "pending", busy: "pending" });
    const eventStream = await fetch(origin + "/api/events/stream", { headers, signal: abort.signal });
    const reader = eventStream.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.equal((await move("needs-review", "later")).status, 200);
    let events = "";
    while (!events.includes('data: {"taskId":"needs-review"}')) {
      const part = await reader.read();
      assert.equal(part.done, false);
      events += part.value;
    }
    assert.match(events, /event: inbox-changed/);
    assert.equal((await rows())["needs-review"], "later");
    assert.equal((await move("needs-review", "done")).status, 200);
    assert.equal((await rows())["needs-review"], "done");
    assert.equal((await get("/api/runs/completed")).status, "completed");
    assert.equal((await Store.open(dataDir)).get<Task>("tasks", "needs-review")?.inboxDisposition?.state, "done");
    assert.equal((await move("needs-review", "pending")).status, 200);
    assert.equal((await rows())["needs-review"], "pending");
    assert.equal((await move("needs-review", "running")).status, 400);
    assert.equal((await move("removed", "done")).status, 404);
    const post = async (path: string, body: unknown) => {
      const response = await fetch(origin + path, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(response.status, 201);
      return await response.json();
    };
    const workspace = await post("/api/workspaces", { type: "local", name: "Work", path: cwd });
    const fresh = await post("/api/runs", { workspaceId: workspace.id, prompt: "A real turn", harness: "pi", harnessModel: "local/pi-fixture-model" });
    assert.equal((await rows())[fresh.task.id], "running");
    assert.equal((await move(fresh.task.id, "done")).status, 409);
    let status: string | undefined;
    for (let i = 0; i < 80; i++) {
      status = (await rows())[fresh.task.id];
      if (status === "pending") break;
      await delay(50);
    }
    assert.equal(status, "pending");
    assert.equal((await get(`/api/runs/${fresh.run.id}`)).status, "completed");
  } finally {
    abort.abort();
    handle.shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restore();
    await rm(fx.dir, { recursive: true, force: true });
  }
});

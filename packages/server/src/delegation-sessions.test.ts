import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus, hostHarnessCatalog, RunService, Store, TaskService, WorkspaceService, type Handoff, type RuntimeSessionRef } from "@agentfabric/core";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { buildRegistry } from "@agentfabric/runtimes";
import { sessionToolsFor } from "./delegation-sessions.js";

test("MCP session list and native continuation enforce scope, persist idempotency and never start a fresh fallback", { timeout: 25000 }, async () => {
  const fx = makeFixtures();
  const dump = join(fx.dir, "argv.jsonl");
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-home"), FAKE_HARNESS_DUMP: dump });
  try {
    const cwd = join(fx.dir, "work"), outside = join(fx.dir, "private");
    await mkdir(cwd); await mkdir(outside);
    const dataDir = join(fx.dir, "fabric");
    const store = await Store.open(dataDir);
    const workspaces = new WorkspaceService(store);
    const tasks = new TaskService(store);
    const harnesses = hostHarnessCatalog();
    const runs = new RunService(store, new EventBus(), buildRegistry(), undefined, {}, harnesses);
    const selected = await workspaces.create({ type: "local", name: "project", path: cwd });
    const hidden = await workspaces.create({ type: "local", name: "other", path: outside });
    const seed = await runs.submit({ prompt: "Starting the project", title: "Work together", workspaceId: selected.id, harness: "pi" });
    await runs.executeRun(seed.run.id);
    const old = runs.get(seed.run.id)!;
    assert.equal(old.status, "completed");
    const native = store.get<RuntimeSessionRef>("runtimeSessions", old.runtimeSessionRefId!)!;
    const config = { tokenSha256: "a".repeat(64), workspaceIds: [selected.id, hidden.id], sessionWorkspaceIds: [selected.id], harnesses: ["pi"] };
    const service = { tasks, runs, runtimes: harnesses, workspaces };
    const handlers = sessionToolsFor(config, service);
    const disabled = sessionToolsFor({ ...config, sessionWorkspaceIds: undefined }, service);
    await assert.rejects(disabled.list({ workspaceId: selected.id }), { code: "workspace-not-allowed" });
    await assert.rejects(handlers.list({ workspaceId: hidden.id }), { code: "workspace-not-allowed" });

    const list = await handlers.list({ workspaceId: selected.id, limit: 1 });
    assert.deepEqual(list, { sessions: [{ taskId: seed.task.id, title: "Work together", harness: "pi", runId: old.id }] });
    const anchor = { taskId: seed.task.id, fromRunId: old.id, message: "@not-a-file", requestId: "repeat-me" };
    await tasks.update(seed.task.id, { env: { PRIVATE_VALUE: "do not propagate" } });
    assert.deepEqual(await handlers.list({ workspaceId: selected.id }), { sessions: [] });
    await assert.rejects(handlers.continue(anchor), { code: "session-not-found" });
    await tasks.update(seed.task.id, { env: undefined });
    await assert.rejects(handlers.continue({ ...anchor, harness: "codex" }), { code: "invalid-arguments" });
    await store.update<RuntimeSessionRef>("runtimeSessions", native.id, { metadata: { imported: true, cwd: outside } });
    await assert.rejects(handlers.continue(anchor), { code: "resume-unavailable" });
    assert.deepEqual(await handlers.list({ workspaceId: selected.id }), { sessions: [] });
    await store.update<RuntimeSessionRef>("runtimeSessions", native.id, { metadata: { imported: true, cwd } });
    const armed = await runs.generateHandoff(seed.task.id, undefined, { allowDegraded: true });
    await assert.rejects(handlers.continue(anchor), { code: "resume-unavailable" });
    assert.equal(runs.forTask(seed.task.id).length, 1);
    await store.update<Handoff>("handoffs", armed.id, { awaitingNextTurn: false });
    const [first, second] = await Promise.all([handlers.continue(anchor), handlers.continue(anchor)]);
    assert.equal(first.runId, second.runId);
    await runs.executeRun(first.runId);
    const followed = runs.get(first.runId)!;
    assert.equal(followed.status, "completed");
    assert.equal(followed.continuity, "resume");
    assert.equal(followed.userPrompt, "@not-a-file");
    assert.match(followed.inputInstruction!, /^Continue the conversation with this message:/);
    assert.equal(store.get<RuntimeSessionRef>("runtimeSessions", followed.runtimeSessionRefId!)?.nativeSessionRef, native.nativeSessionRef);
    assert.equal(runs.forTask(seed.task.id).length, 2);

    const reopened = await Store.open(dataDir);
    const restart = sessionToolsFor(config, { tasks: new TaskService(reopened), workspaces: new WorkspaceService(reopened),
      runtimes: harnesses, runs: new RunService(reopened, new EventBus(), buildRegistry(), undefined, {}, harnesses) });
    assert.equal((await restart.continue(anchor)).runId, first.runId);
    await assert.rejects(restart.continue({ ...anchor, message: "different" }), { code: "request-id-conflict" });
    await assert.rejects(restart.continue({ ...anchor, requestId: "stale" }), { code: "task-state-invalid" });
    assert.equal(restart.continuedRun(old.id), undefined);
    assert.equal(restart.continuedRun(first.runId)?.id, first.runId);
    const otherToken = sessionToolsFor({ ...config, tokenSha256: "b".repeat(64) }, service);
    assert.equal(otherToken.continuedRun(first.runId), undefined);
    const argv = (await readFile(dump, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line).argv as string[]);
    assert.ok(argv.some((args) => args.includes("--session") && args.some((arg) => arg.startsWith("Continue the conversation"))));
    await tasks.update(seed.task.id, { workspaceId: hidden.id });
    assert.equal(handlers.continuedRun(first.runId), undefined);
    await assert.rejects(handlers.continue(anchor), { code: "session-not-found" });
  } finally {
    restore();
    await rm(fx.dir, { recursive: true, force: true });
  }
});

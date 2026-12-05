import { RuntimeService, seedDefaults } from "./runtimeFixtures.js";
/**
 * Tests for the v1 spec (v1.md): workspaces, harness-native session resume, and handoffs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { EventBus } from "./eventbus.js";
import { RuntimeRegistry } from "./runtime.js";
import { RunService } from "./orchestrator.js";
import {
  SecretService,
  WorkspaceService,
  RuntimeSessionService,
} from "./services.js";
import { HandoffService } from "./handoff.js";
import { buildAssistedHandoffContent, renderHandoffPrompt } from "./handoff.js";
import { testCompletionFactory } from "./testkit.js";
import { httpStatusForCode, stageForCode } from "./errors.js";
import { mockAdapter } from "../../runtimes/src/mock.js";
import type { AgentRuntimeAdapter, RuntimeContext, RuntimeResult } from "./runtime.js";
import type { Artifact, Handoff, Run, Task } from "./types.js";

async function freshStore(): Promise<Store> {
  const dir = mkdtempSync(join(tmpdir(), "af-v1-"));
  return Store.open(dir);
}

/* ------------------------------------------------------------------ */
/* A second "harness" for cross-harness handoff tests                  */
/* ------------------------------------------------------------------ */

const customAdapter: AgentRuntimeAdapter = {
  kind: "custom",
  name: "Custom Harness",
  capabilities: {
    supportsNativeSession: true,
    supportsNativeResume: true,
    supportsStreamingEvents: true,
    supportsHandoffGeneration: false,
    supportsWorkspace: true,
    supportsInteractiveExecution: false,
  },
  async run(ctx: RuntimeContext): Promise<RuntimeResult> {
    await ctx.log(`Custom harness ran task (continuity=${ctx.continuity})`);
    // Echo the instruction this run was given so tests can assert the
    // handoff content actually reaches the new harness.
    const instruction = ctx.run.inputInstruction ?? ctx.task.prompt;
    await ctx.emit("agent.message", { role: "user", content: instruction });
    await ctx.emit("agent.message", { role: "assistant", content: "custom harness did some work. Next: finish the remaining parts." });
    return {
      exitCode: 0,
      nativeSessionRef: `custom-ses-${ctx.task.id.slice(-6)}`,
      runtimeVersion: "custom-2.1",
    };
  },
};

interface Harness {
  store: Store;
  runService: RunService;
  workspaces: WorkspaceService;
  runtimes: RuntimeService;
  runtimeSessions: RuntimeSessionService;
  handoffs: HandoffService;
}

async function freshHarness(): Promise<Harness> {
  const store = await freshStore();
  const bus = new EventBus();
  const registry = new RuntimeRegistry();
  registry.register(mockAdapter);
  registry.register(customAdapter);
  await seedDefaults(store);
  // Suites exercise run semantics: seeded runtimes are marked usable for
  // tasks (the product default is covered by its own tests).
  const runtimes = new RuntimeService(store);
  for (const r of runtimes.list()) {
    if (!r.usableInTask) await runtimes.update(r.id, { usableInTask: true });
  }
  const runService = new RunService(store, bus, registry, testCompletionFactory, {}, new RuntimeService(store));
  return {
    store,
    runService,
    workspaces: new WorkspaceService(store),
    runtimes,
    runtimeSessions: new RuntimeSessionService(store),
    handoffs: new HandoffService(store),
  };
}

async function waitForRun(runService: RunService, runId: string): Promise<Run> {
  const deadline = Date.now() + 10000;
  let current = runService.get(runId)!;
  while (["pending", "starting", "running"].includes(current.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 60));
    current = runService.get(runId)!;
  }
  return current;
}

/* ------------------------------------------------------------------ */
/* Workspace durability (spec v1 §10–§14)                              */
/* ------------------------------------------------------------------ */

test("workspace save records durability and outlives its task", async () => {
  const h = await freshHarness();
  const wsDir = mkdtempSync(join(tmpdir(), "af-ws-"));
  writeFileSync(join(wsDir, "file.txt"), "work content");

  // Import an existing directory (spec v1 §11 Import).
  const ws = await h.workspaces.import({ name: "imported", type: "local", path: wsDir });
  assert.equal(ws.source, "import");
  assert.equal(ws.status, "ready");
  assert.ok(existsSync(ws.path!));

  // Task references (not owns) the workspace.
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { task, run } = await h.runService.submit({
    prompt: "workspace durability test",
    harness: mockRuntime.id,
    workspaceId: ws.id,
  });
  const finished = await waitForRun(h.runService, run.id);
  assert.equal(finished.status, "completed");

  // Save happened automatically after the run (spec v1 §11 Save).
  const saved = h.workspaces.get(ws.id)!;
  assert.ok(saved.lastSavedAt, "workspace should have lastSavedAt after the run");
  assert.equal(saved.lastSavedRunId, run.id);

  // Workspace + artifacts + logs survive; deleting the task does not
  // touch the workspace (spec v1 §13).
  await h.store.remove("tasks", task.id);
  assert.ok(h.workspaces.get(ws.id));
  assert.ok(h.runService.get(run.id));
  const usage = h.workspaces.usage(ws.id);
  assert.equal(usage.runs.length, 1);
});

test("importing a non-existent directory fails with a clear error", async () => {
  const h = await freshHarness();
  await assert.rejects(
    () => h.workspaces.import({ name: "ghost", type: "local", path: "/definitely/not/here-12345" }),
    /does not exist/
  );
});

test("a directory is only ever one workspace", async () => {
  const h = await freshHarness();
  const wsDir = mkdtempSync(join(tmpdir(), "af-dup-"));
  const first = await h.workspaces.import({ name: "code-vision", type: "local", path: wsDir });

  // A second record for the same directory is the same workspace twice: it
  // splits one history across two sidebar groups and nothing says which record
  // owns the folder.
  await assert.rejects(
    () => h.workspaces.import({ name: "code-vision again", type: "local", path: wsDir }),
    (err: any) => err.code === "workspace-duplicate" && err.message.includes(first.id)
  );
  // Same rule when the directory arrives through `create`, and when the path is
  // written differently but resolves to the same folder.
  await assert.rejects(
    () => h.workspaces.create({ name: "same folder", type: "local", path: join(wsDir, ".") }),
    (err: any) => err.code === "workspace-duplicate"
  );
  // Re-pointing an existing record at an occupied directory is refused too.
  const other = await h.workspaces.create({
    name: "other",
    type: "local",
    path: mkdtempSync(join(tmpdir(), "af-dup-other-")),
  });
  await assert.rejects(
    () => h.workspaces.update(other.id, { path: wsDir }),
    (err: any) => err.code === "workspace-duplicate"
  );
  assert.equal(h.workspaces.list().filter((w) => w.path === wsDir).length, 1);
  // The API answers 409, not a generic 400: "this folder is already a
  // workspace" is a conflict with the current state, not a malformed request —
  // and it is a workspace failure, not an agent one.
  assert.equal(httpStatusForCode("workspace-duplicate"), 409);
  assert.equal(stageForCode("workspace-duplicate"), "workspace");
});

test("saving a workspace whose directory vanished marks it missing", async () => {
  const h = await freshHarness();
  const wsDir = mkdtempSync(join(tmpdir(), "af-gone-"));
  const ws = await h.workspaces.import({ name: "gone", type: "local", path: wsDir });
  const { rmSync } = await import("node:fs");
  rmSync(wsDir, { recursive: true });
  await assert.rejects(() => h.workspaces.save(ws.id), /missing/);
  assert.equal(h.workspaces.get(ws.id)?.status, "missing");
});

/* ------------------------------------------------------------------ */
/* Resume: same harness, native session (spec v1 §3/§4/§20)            */
/* ------------------------------------------------------------------ */

async function startTaskOn(h: Harness, harness: string, workspaceId?: string): Promise<{ taskId: string; firstRun: Run }> {
  const { task, run } = await h.runService.submit({
    prompt: "implement the payment refund feature",
    title: "Payment Refund",
    harness,
    workspaceId,
  });
  await waitForRun(h.runService, run.id);
  return { taskId: task.id, firstRun: h.runService.get(run.id)! };
}

test("retired runtime records remain readable and cannot execute", async () => {
  const h = await freshHarness();
  const host = h.runtimes.list().find((runtime) => runtime.kind === "mock")!;
  const ws = await h.workspaces.create({ name: "Host work", type: "local", path: mkdtempSync(join(tmpdir(), "af-archive-")) });
  const { taskId, firstRun } = await startTaskOn(h, host.id, ws.id);

  for (const [id, fields] of [
    ["rt_docker", { kind: "docker" }],
    ["rt_containerized", { kind: "mock", containerized: true }],
  ] as const) {
    const input = { name: id, ...fields };
    await assert.rejects(
      () => h.runtimes.create(input as Parameters<RuntimeService["create"]>[0]),
      { code: "runtime-unavailable" }
    );
    const archived = await h.store.insert("runtimes", { ...host, ...input, id });
    assert.deepEqual(h.runtimes.get(id), archived);
    assert.ok(!h.runtimes.enabled().some((runtime) => runtime.id === id));
    await assert.rejects(() => h.runService.submit({ prompt: "new work", harness: id }), { code: "runtime-unavailable" });
    await h.workspaces.update(ws.id, { harness: id });
    await assert.rejects(() => h.runService.submit({ prompt: "workspace default", workspaceId: ws.id }), { code: "runtime-unavailable" });

    await h.store.update<Run>("runs", firstRun.id, { harness: id });
    await assert.rejects(() => h.runService.continueTask(taskId, { prompt: "continue" }), { code: "runtime-unavailable" });
  }

  const handoff = await h.runService.continueTask(taskId, { prompt: "continue on the host", harness: host.id, mode: "handoff" });
  assert.equal(handoff.continuity, "handoff");
  assert.equal(handoff.handoff?.fromRunId, firstRun.id);
  assert.equal(handoff.run.workspaceId, ws.id);
  const finished = await waitForRun(h.runService, handoff.run.id);
  assert.equal(finished.status, "completed", finished.error);
});

test("a retired volume workspace remains readable and cannot execute", async () => {
  const h = await freshHarness();
  const host = h.runtimes.list().find((runtime) => runtime.kind === "mock")!;
  const local = await h.workspaces.create({ name: "Local work", type: "local", path: mkdtempSync(join(tmpdir(), "af-archive-")) });
  // Give the volume a usable path to ensure the guard checks its retired type.
  const volume = await h.store.insert("workspaces", { ...local, id: "ws_volume", type: "volume" });
  assert.deepEqual(h.workspaces.get(volume.id), volume);
  await assert.rejects(
    () => h.runService.submit({ prompt: "new work", harness: host.id, workspaceId: volume.id }),
    { code: "workspace-unavailable" }
  );

  const { taskId } = await startTaskOn(h, host.id, local.id);
  await h.store.update<Task>("tasks", taskId, { workspaceId: volume.id });
  await assert.rejects(
    () => h.runService.continueTask(taskId, { prompt: "continue", mode: "handoff" }),
    { code: "workspace-unavailable" }
  );
  const handoff = await h.runService.continueTask(taskId, { prompt: "continue locally", workspaceId: local.id, mode: "handoff" });
  assert.equal(handoff.continuity, "handoff");
  assert.equal(handoff.run.workspaceId, local.id);
  const finished = await waitForRun(h.runService, handoff.run.id);
  assert.equal(finished.status, "completed", finished.error);
});

test("a native session created under a retired container runtime cannot resume on the host", async () => {
  const h = await freshHarness();
  const host = await h.runtimes.create({ name: "Host harness", kind: "custom" });
  const { taskId } = await startTaskOn(h, host.id);
  assert.equal(h.runService.continueOptions(taskId, host.id).resumeAvailable, true);
  // An archived runtime record and the session it produced, as an older build
  // left them. Both are readable; neither may be resumed as local work.
  const archivedRuntime = await h.store.insert("runtimes", {
    id: "rt_archived_container",
    name: "Archived container harness",
    kind: "custom",
    containerized: true,
    enabled: true,
    usableInTask: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const [hostRef] = h.runtimeSessions.list({ taskId });
  await h.store.remove("runtimeSessions", hostRef.id);
  const archived = await h.store.insert("runtimeSessions", {
    ...hostRef,
    harness: archivedRuntime.id,
    nativeSessionRef: "legacy-session",
  });
  assert.deepEqual(h.runtimeSessions.get(archived.id), archived);
  assert.equal(h.runService.continueOptions(taskId, host.id).resumeAvailable, false);
  await assert.rejects(
    () => h.runService.continueTask(taskId, { prompt: "resume", harness: host.id, mode: "resume" }),
    { code: "runtime-unavailable" }
  );

  const handoff = await h.runService.continueTask(taskId, { prompt: "start fresh", harness: host.id, mode: "handoff" });
  assert.equal(handoff.continuity, "handoff");
  assert.equal(handoff.run.runtimeSessionRefId, undefined);
  const finished = await waitForRun(h.runService, handoff.run.id);
  assert.equal(finished.status, "completed", finished.error);
  assert.ok(finished.runtimeSessionRefId);
  assert.notEqual(finished.runtimeSessionRefId, archived.id);
});

test("importing a harness thread refuses a retired target runtime before reading it", async () => {
  const h = await freshHarness();
  const ws = await h.workspaces.create({ name: "Host work", type: "local", path: mkdtempSync(join(tmpdir(), "af-import-")) });
  const archived = await h.store.insert("runtimes", {
    ...h.runtimes.list().find((runtime) => runtime.kind === "pi")!,
    id: "rt_retired_target",
    kind: "docker",
  });
  const tasks = h.store.list("tasks").length;
  const runs = h.store.list("runs").length;
  const workspaces = h.workspaces.list().length;
  await assert.rejects(
    () => h.runService.importHarnessThread({ runtimeKind: "pi", threadId: "never-read", workspaceId: ws.id, targetHarness: archived.id }),
    { code: "runtime-unavailable" }
  );
  assert.equal(h.store.list("tasks").length, tasks, "no task was created");
  assert.equal(h.store.list("runs").length, runs, "no run was created");
  assert.equal(h.workspaces.list().length, workspaces, "no workspace was created");
});

test("syncing an imported thread refuses a retired session before reading the thread", async () => {
  const h = await freshHarness();
  const { taskId } = await startTaskOn(h, h.runtimes.list().find((runtime) => runtime.kind === "mock")!.id);
  const [hostRef] = h.runtimeSessions.list({ taskId });
  await h.store.remove("runtimeSessions", hostRef.id);
  await h.store.insert("runtimeSessions", { ...hostRef, runtimeKind: "docker", nativeSessionRef: "legacy-thread" });
  await h.store.update<Task>("tasks", taskId, {
    metadata: { imported: true, importedFromHarness: "codex", importedThreadId: "legacy-thread" },
  });
  let reads = 0;
  const runService = new RunService(
    h.store,
    new EventBus(),
    new RuntimeRegistry(),
    testCompletionFactory,
    { codex: { kind: "codex", listThreads: async () => [], readThread: async () => { reads++; throw new Error("must not read"); } } }
  );
  await assert.rejects(() => runService.syncImportedThread(taskId), { code: "runtime-unavailable" });
  assert.equal(reads, 0, "the thread was not read");
});

test("continue on the same harness resumes the native session", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);

  // A native session reference was persisted after run #1.
  const refs = h.runtimeSessions.list({ taskId });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].runtimeKind, "mock");
  assert.equal(refs[0].resumeSupported, true);
  assert.ok(refs[0].nativeSessionRef.startsWith("mock-ses-"));

  // Continue options predict a Resume.
  const options = h.runService.continueOptions(taskId);
  assert.equal(options.resumeAvailable, true);
  assert.equal(options.suggestedMode, "resume");
  assert.match(options.explanation, /Resume/);

  // Continue → run #2 with resume continuity.
  const result = await h.runService.continueTask(taskId, { prompt: "keep going" });
  assert.equal(result.continuity, "resume");
  assert.ok(result.runtimeSessionRef);
  assert.equal(result.run.previousHandoffId, undefined, "resume must not create a handoff");
  assert.equal(result.run.inputInstruction, "keep going");
  const second = await waitForRun(h.runService, result.run.id);
  assert.equal(second.status, "completed");

  const events = (await h.runService.events(second.id)).map((e) => e.type);
  assert.ok(events.includes("runtime.session.resumed"), `expected runtime.session.resumed in ${events.join(",")}`);
});

test("continue on the same harness without a resumable session falls back to handoff", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);
  // Simulate session loss: expire the reference.
  const refs = h.runtimeSessions.list({ taskId });
  await h.runtimeSessions.expire(refs[0].id);

  await assert.rejects(
    h.runService.continueTask(taskId, { prompt: "remote continuation", mode: "resume" }, { requireNativeResume: true }),
    { code: "resume-unavailable" }
  );
  assert.equal(h.runService.forTask(taskId).length, 1);
  const result = await h.runService.continueTask(taskId, { prompt: "continue after restart" });
  assert.equal(result.continuity, "handoff");
  assert.ok(result.handoff);
  assert.match(result.explanation, /Handoff/);
});

test("an untouched continue targets the latest run's runtime, not the task's original one", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const second = await h.runtimes.create({ name: "Mock B", kind: "mock", enabled: true, usableInTask: true });
  // The task starts on the mock runtime (its default), then one turn runs on
  // a different runtime via an explicit composer-style switch.
  const { taskId } = await startTaskOn(h, mockRuntime.id);
  const switched = await h.runService.continueTask(taskId, { prompt: "run here instead", harness: second.id });
  await waitForRun(h.runService, switched.run.id);
  assert.equal(h.runService.get(switched.run.id)!.harness, second.id);

  // Coming back with a plain message (no explicit runtime) must aim at the
  // runtime the work just happened on — e.g. resuming the session a cancel
  // interrupted — not silently jump back to the task's birth harness, which
  // turned a plain continue into a cross-harness handoff request.
  const options = h.runService.continueOptions(taskId);
  assert.equal(options.targetRuntime?.id, second.id);
  assert.equal(options.resumeAvailable, true);
  assert.equal(options.suggestedMode, "resume");
});

test("an explicitly requested handoff is harness-agnostic and arms the next turn", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);

  // The standalone Handoff action binds no harness.
  const handoff = await h.runService.generateHandoff(taskId);
  assert.equal(handoff.awaitingNextTurn, true);
  assert.equal(handoff.toRuntimeKind, undefined, "pre-generated handoff must not bind a target harness");

  // Same harness would normally resume — the armed handoff wins.
  const options = h.runService.continueOptions(taskId);
  assert.equal(options.handoffReady, true);
  assert.equal(options.resumeAvailable, false);
  assert.equal(options.suggestedMode, "handoff");
  assert.match(options.explanation, /any harness/);

  const result = await h.runService.continueTask(taskId, { prompt: "continue from the summary" });
  assert.equal(result.continuity, "handoff");
  assert.equal(result.handoff!.id, handoff.id, "must reuse the armed handoff, not regenerate");
  assert.equal(result.run.previousHandoffId, handoff.id);
  assert.equal(
    h.handoffs.get(handoff.id)!.awaitingNextTurn,
    false,
    "consumption must disarm the handoff"
  );
  await waitForRun(h.runService, result.run.id);

  // …and the turn after that is back to normal (resume the new session).
  const optionsAfter = h.runService.continueOptions(taskId);
  assert.equal(optionsAfter.handoffReady, false);
  assert.equal(optionsAfter.suggestedMode, "resume");
});

test("a discarded handoff does not orphan the handoff generated after it", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);

  // Generate one, then discard it (dirty context, stale summary — a
  // supported action). The run keeps pointing at the discarded record.
  const discarded = await h.runService.generateHandoff(taskId);
  await h.handoffs.remove(discarded.id);

  // Generating again must arm something the *task* can see. Reading the
  // armed state off the run's `generatedHandoffId` (history, and here a
  // dangling id) made this handoff invisible: the thread showed none, and
  // the next message silently resumed the native session instead of
  // consuming it — the handoff the user asked for was never used.
  const armed = await h.runService.generateHandoff(taskId);
  assert.equal(armed.awaitingNextTurn, true);

  const options = h.runService.continueOptions(taskId);
  assert.equal(options.handoffReady, true, "an armed handoff is the task's state, not a client's");
  assert.equal(options.handoffAvailable, true);
  assert.equal(options.suggestedMode, "handoff");

  const result = await h.runService.continueTask(taskId, { prompt: "continue from the summary" });
  assert.equal(result.continuity, "handoff");
  assert.equal(result.handoff!.id, armed.id, "the next turn consumes the armed handoff");
  assert.equal(h.handoffs.get(armed.id)!.awaitingNextTurn, false, "consuming disarms it");
  await waitForRun(h.runService, result.run.id);
});

test("arming a handoff replaces the one armed before it", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);

  const first = await h.runService.generateHandoff(taskId);
  // An explicitly resumed turn leaves the armed handoff alone (only a
  // handoff continuation consumes it), so it is still armed here.
  const resumed = await h.runService.continueTask(taskId, { prompt: "resume instead", mode: "resume" });
  assert.equal(resumed.continuity, "resume");
  await waitForRun(h.runService, resumed.run.id);
  assert.equal(h.handoffs.get(first.id)!.awaitingNextTurn, true);

  // Generating again arms the new handoff and retires the old one: a task
  // has exactly one next turn, so exactly one handoff can await it.
  const second = await h.runService.generateHandoff(taskId);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(
    h.store.list<Handoff>("handoffs").filter((x) => x.awaitingNextTurn).map((x) => x.id),
    [second.id]
  );
  const result = await h.runService.continueTask(taskId, { prompt: "continue from the summary" });
  assert.equal(result.handoff!.id, second.id, "the newest armed handoff wins");
  await waitForRun(h.runService, result.run.id);
  assert.equal(
    h.store.list<Handoff>("handoffs").filter((x) => x.awaitingNextTurn).length,
    0,
    "the turn that happened leaves nothing awaiting it"
  );
});

test("a handoff left armed by another client cannot hijack a later turn", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);

  const armed = await h.runService.generateHandoff(taskId);
  // The flag is stored state, so a second client can leave another record
  // armed for the same next turn (this is the shape the reported task was
  // in: three generations, all still claiming to await it).
  const stale: Handoff = {
    ...armed,
    id: "hoff_stale",
    createdAt: new Date(Date.now() + 1000).toISOString(),
    awaitingNextTurn: true,
  };
  await h.store.insert("handoffs", stale);

  // This turn consumes the newest and retires both: a record that was
  // waiting for a turn that has already happened must not be armed again.
  const result = await h.runService.continueTask(taskId, { prompt: "continue from the summary" });
  assert.equal(result.handoff!.id, stale.id);
  await waitForRun(h.runService, result.run.id);
  assert.equal(
    h.store.list<Handoff>("handoffs").filter((x) => x.awaitingNextTurn).length,
    0,
    "the stale armed record must not survive to hijack the turn after this one"
  );
});

/* ------------------------------------------------------------------ */
/* Handoff: cross-harness continuation (spec v1 §4–§8/§14/§20)          */
/* ------------------------------------------------------------------ */

test("switching harness performs a handoff, not a session migration", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const customRuntime = await h.runtimes.create({ name: "Custom B", kind: "custom", usableInTask: true });
  const wsDir = mkdtempSync(join(tmpdir(), "af-hoff-"));
  const ws = await h.workspaces.import({ name: "payment-service", type: "local", path: wsDir });

  const { taskId } = await startTaskOn(h, mockRuntime.id, ws.id);

  // The mock harness generated its own handoff after run #1.
  const firstRun = h.runService.forTask(taskId)[0];
  assert.ok(firstRun.generatedHandoffId, "mock harness handoff should be stored on the run");
  const harnessHandoff = h.handoffs.get(firstRun.generatedHandoffId!);
  assert.equal(harnessHandoff?.source, "harness");

  // Continue on the other harness → Handoff.
  const options = h.runService.continueOptions(taskId, customRuntime.id);
  assert.equal(options.resumeAvailable, false);
  assert.equal(options.suggestedMode, "handoff");

  const result = await h.runService.continueTask(taskId, {
    prompt: "continue with two failing tests",
    harness: customRuntime.id,
    userNotes: "切换到 Custom，继续修剩下的两个测试，不要修改现有 API。",
  });
  assert.equal(result.continuity, "handoff");
  const handoff = result.handoff!;
  assert.equal(handoff.fromRuntimeKind, "mock");
  assert.equal(handoff.toRuntimeKind, "custom");
  assert.ok(handoff.sources!.includes("user"));
  assert.match(handoff.userNotes!, /不要修改现有 API/);

  // Run #2 received the handoff via its input instruction.
  const secondRun = h.runService.get(result.run.id)!;
  assert.equal(secondRun.previousHandoffId, handoff.id);
  assert.match(secondRun.inputInstruction!, /# Handoff from/);
  assert.match(secondRun.inputInstruction!, /不要修改现有 API/);
  assert.equal(secondRun.runtimeSessionRefId, undefined, "handoff runs start without a previous native session");

  const finished = await waitForRun(h.runService, result.run.id);
  assert.equal(finished.status, "completed");

  // The handoff content must actually reach the new harness as its
  // instruction (spec v1 §20 Inject Handoff) — not stay a stored field.
  const userMessages = (await h.runService.events(finished.id))
    .filter((e) => e.type === "agent.message" && e.data?.role === "user")
    .map((e) => String(e.data?.content ?? ""));
  assert.ok(
    userMessages.some((c) => c.includes("# Handoff from") && c.includes("不要修改现有 API")),
    `expected the rendered handoff in the harness input, got: ${JSON.stringify(userMessages)}`
  );

  // The new harness created its own new native session:
  const newRefs = h.runtimeSessions.list({ taskId }).filter((r) => r.runtimeKind === "custom");
  assert.equal(newRefs.length, 1);
  assert.ok(newRefs[0].nativeSessionRef.startsWith("custom-ses-"));

  // ...and switching back to pi-like harness produces a second handoff
  // from execution records (AgentFabric-assisted, since the custom
  // harness cannot generate handoffs).
  const back = await h.runService.continueTask(taskId, { prompt: "switch back", harness: mockRuntime.id, mode: "handoff" });
  assert.equal(back.continuity, "handoff");
  assert.equal(back.handoff!.source, "agentfabric");
  assert.equal(back.handoff!.fromRuntimeKind, "custom");
  assert.ok(back.handoff!.content.originalTask);
  assert.ok(back.handoff!.content.remainingWork!.length >= 1);

  // The whole chain is traceable (spec v1 §8): the harness handoff from
  // run #1 mediated the switch to Custom; an assisted handoff mediated
  // the switch back. Runs record the exact continuity of each hop.
  const all = h.handoffs.list({ taskId });
  assert.equal(all.length, 2);
  const runs = h.runService.forTask(taskId);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((r) => r.continuity), ["new", "handoff", "handoff"]);
  assert.ok(runs[1].previousHandoffId);
  assert.ok(runs[2].previousHandoffId);
  assert.notEqual(runs[1].previousHandoffId, runs[2].previousHandoffId);
});

test("assisted handoff generator extracts files, tests and run result", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);
  const run = h.runService.forTask(taskId)[0];
  const content = buildAssistedHandoffContent({
    task: h.store.get<Task>("tasks", taskId)!,
    run,
    events: await h.runService.events(run.id),
    artifacts: h.store.list<Artifact>("artifacts").filter((a) => a.runId === run.id),
  });
  assert.match(content.originalTask!, /Payment Refund|implement the payment refund feature/);
  assert.match(content.previousRunResult!, /completed/);
  assert.ok(content.notesForNextAgent!.includes("no shared session"));
});

test("rendered handoff prompt instructs a new session explicitly", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const customRuntime = await h.runtimes.create({ name: "Custom B", kind: "custom", usableInTask: true });
  const { taskId } = await startTaskOn(h, mockRuntime.id);
  const result = await h.runService.continueTask(taskId, { prompt: "go", harness: customRuntime.id });
  const prompt = renderHandoffPrompt(result.handoff!, "go");
  assert.match(prompt, /NO shared session/);
  assert.match(prompt, /# Your instruction/, "must end with the new instruction");
});

/* ------------------------------------------------------------------ */
/* Host run history (spec v1 §2)                                       */
/* ------------------------------------------------------------------ */

test("a host run records task history, artifacts, logs, handoff and session refs", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const { taskId } = await startTaskOn(h, mockRuntime.id);
  const run = h.runService.forTask(taskId)[0];

  assert.ok(h.store.list<Artifact>("artifacts").some((artifact) => artifact.runId === run.id));
  assert.ok(h.store.get("tasks", taskId));
  assert.equal(h.runService.forTask(taskId).length, 1);
  assert.ok((await h.runService.events(run.id)).length > 5);
  assert.ok((await h.runService.logs(run.id)).length > 0);
  assert.ok(h.runtimeSessions.list({ taskId }).length === 1);
  assert.ok(h.handoffs.list({ taskId }).length >= 1);
});

/* ------------------------------------------------------------------ */
/* Runtime capabilities (spec v1 §17)                                  */
/* ------------------------------------------------------------------ */

test("effective capabilities merge adapter declaration with runtime overrides", async () => {
  const { effectiveCapabilities } = await import("./runtime.js");
  const caps = effectiveCapabilities(mockAdapter, undefined);
  assert.equal(caps.supportsNativeResume, true);
  assert.equal(caps.supportsHandoffGeneration, true);
  // A runtime record can narrow (override) the adapter's declaration.
  const overridden = effectiveCapabilities(customAdapter, {
    capabilities: { supportsNativeResume: false },
  } as any);
  assert.equal(overridden.supportsNativeResume, false);
  assert.equal(overridden.supportsStreamingEvents, true, "non-overridden fields fall back to the adapter");
});

test("a preamble refusal settles the run as failed instead of crashing the process", async () => {
  // A classic run whose secret resolution is refused (a git-scoped secret
  // in the agent environment) throws before runOne's own safety net. The
  // launcher holds only a fire-and-forget `void this.executeContained(...)`,
  // so an escaping rejection would kill the whole server — every other
  // in-flight run with it. The run record must settle as failed with the
  // refusal's own message, and nothing may escape.
  const h = await freshHarness();
  const secrets = new SecretService(h.store);
  const gitScoped = await secrets.create({ name: "GIT_ONLY_TOKEN", value: "ghp_never_to_agent", scope: "git" });
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;

  const rejections: unknown[] = [];
  const onRejection = (err: unknown) => rejections.push(err);
  process.on("unhandledRejection", onRejection);
  try {
    const { run } = await h.runService.submit({
      prompt: "uses a git-scoped secret by mistake",
      harness: mockRuntime.id,
      secretIds: [gitScoped.id],
    });
    const settled = await waitForRun(h.runService, run.id);
    // Give a stray rejection a beat to surface before asserting none did.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(settled.status, "failed");
    assert.match(settled.error ?? "", /GIT_ONLY_TOKEN.*cannot be used for the agent runtime environment/);
    assert.deepEqual(rejections, [], "nothing escaped as an unhandled rejection");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("continuation without any previous run still records an originating handoff", async () => {
  const h = await freshHarness();
  const mockRuntime = h.runtimes.list().find((r) => r.kind === "mock")!;
  const customRuntime = await h.runtimes.create({ name: "Custom B", kind: "custom", usableInTask: true });
  // Create the task via the public API, wait for its run to settle, then
  // remove the runs to simulate a task that has no execution history.
  const { task } = await h.runService.submit({ prompt: "fresh", harness: mockRuntime.id });
  const initialRuns = h.runService.forTask(task.id);
  for (const r of initialRuns) await waitForRun(h.runService, r.id);
  for (const r of initialRuns) await h.store.remove("runs", r.id);

  const result = await h.runService.continueTask(task.id, { prompt: "start over", harness: customRuntime.id });
  assert.equal(result.continuity, "handoff");
  assert.equal(result.handoff!.fromRunId, "none");
  assert.match(result.handoff!.content.notesForNextAgent!, /No previous run exists/);
  const finished = await waitForRun(h.runService, result.run.id);
  assert.equal(finished.status, "completed");
});

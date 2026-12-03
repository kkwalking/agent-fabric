/** Tests for unified-session removal and host harness continuity (v2). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { freshHarness, makeFixtures, useBins, waitForRun } from "./testkit.js";

/* ------------------------------------------------------------------ */
/* v2 §1–§5: unified Session model removal                             */
/* ------------------------------------------------------------------ */

test("legacy unified session data is dropped when the store loads (v2 §3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-v2-mig-"));
  const nativeState = {
    id: "ns_legacy",
    runtimeId: "rt_legacy",
    runtimeKind: "pi",
    path: join(dir, "native-state"),
    mountPath: "/root/.pi",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  writeFileSync(
    join(dir, "db.json"),
    JSON.stringify({
      providers: [],
      models: [],
      runtimes: [],
      workspaces: [],
      artifacts: [],
      secrets: [],
      profiles: [],
      handoffs: [],
      runtimeSessions: [],
      nativeStates: [nativeState],
      sessions: [{ id: "ses_1", status: "active", runIds: ["run_1"] }],
      tasks: [{ id: "task_1", title: "t", prompt: "p", sessionId: "ses_1", createdAt: "" }],
      runs: [
        {
          id: "run_1",
          taskId: "task_1",
          status: "completed",
          sessionId: "ses_1",
          artifactIds: [],
          eventCount: 0,
          createdAt: "",
          updatedAt: "",
        },
      ],
      events: [{ id: "evt_1", runId: "run_1", sessionId: "ses_1", seq: 1, type: "log", timestamp: "", data: {} }],
      config: {},
    })
  );
  const store = await Store.open(dir);
  const snap = store.snapshot() as Record<string, any>;
  assert.equal(snap.sessions, undefined, "the sessions collection is gone");
  assert.equal(snap.events, undefined, "legacy in-db event payloads are gone (events shard per run)");
  assert.ok(Array.isArray(snap.eventShards), "the eventShards index exists");
  assert.deepEqual(store.get("nativeStates", nativeState.id), nativeState);
  assert.equal(snap.tasks[0].sessionId, undefined, "tasks no longer carry a unified sessionId");
  assert.equal(snap.runs[0].sessionId, undefined, "runs no longer carry a unified sessionId");
});

/* ------------------------------------------------------------------ */
/* v2 §6/§8: local execution keeps the shared parser semantics         */
/* ------------------------------------------------------------------ */

test("local opencode captures the native session through the shared parser (v2 §8)", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  try {
    const h = await freshHarness();
    const ws = await h.workspaces.create({ name: "local-ws", type: "local", path: mkdtempSync(join(tmpdir(), "af-ws-")) });
    const runtime = await h.runtimes.create({
      name: "oc-local",
      kind: "opencode",
      // Keep the fake harness's session store isolated from the real one.
      env: { XDG_DATA_HOME: join(fx.dir, "oc-local-xdg") },
    });

    const { task, run } = await h.runService.submit({
      prompt: "do local work",
      runtimeId: runtime.id,
      workspaceId: ws.id,
    });
    const finished = await waitForRun(h.runService, run.id);
    assert.equal(finished.status, "completed");
    assert.ok(!("sessionId" in finished), "runs no longer reference a unified session");

    const ref = h.runtimeSessions.list({ taskId: task.id })[0];
    assert.ok(ref, "a native session reference is persisted");
    assert.ok(ref.nativeSessionRef.startsWith("ses_"), `opencode session ids are ses_-prefixed, got ${ref.nativeSessionRef}`);
    assert.equal(ref.executionBackend, "local");

    const messages = (await h.runService.events(run.id)).filter((e) => e.type === "agent.message");
    assert.ok(messages.length >= 1, "structured opencode output must be parsed, not logged as shell output");
    assert.ok((await h.runService.events(run.id)).some((e) => e.type === "runtime.session.created"));
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ */
/* v2 §16: cross-harness handoff behavior is unchanged                 */
/* ------------------------------------------------------------------ */

test("cross-harness switch still handoffs, never migrates sessions (v2 §16)", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  try {
    const h = await freshHarness();
    const ws = await h.workspaces.create({ name: "hoff-ws", type: "local", path: mkdtempSync(join(tmpdir(), "af-ws-")) });
    const piRuntime = await h.runtimes.create({
      name: "pi-h",
      kind: "pi",
      env: { PI_CODING_AGENT_DIR: join(fx.dir, "pi-agent") },
    });
    const ocRuntime = await h.runtimes.create({
      name: "oc-h",
      kind: "opencode",
      env: { XDG_DATA_HOME: join(fx.dir, "oc-xdg"), FAKE_HARNESS_DUMP: join(fx.dir, "oc.jsonl") },
    });

    const { task, run } = await h.runService.submit({
      prompt: "start the feature on pi",
      runtimeId: piRuntime.id,
      workspaceId: ws.id,
    });
    const first = await waitForRun(h.runService, run.id);
    assert.equal(first.status, "completed", first.error);

    const options = h.runService.continueOptions(task.id, ocRuntime.id);
    assert.equal(options.resumeAvailable, false, "different harness can never native-resume");
    assert.equal(options.suggestedMode, "handoff");

    const switched = await h.runService.continueTask(task.id, {
      prompt: "continue on opencode",
      runtimeId: ocRuntime.id,
      // A handoff is explicit: the client asks for it, the server never
      // generates one as a side effect of sending a message.
      mode: "handoff",
    });
    assert.equal(switched.continuity, "handoff");
    assert.ok(switched.handoff);
    const secondRun = h.runService.get(switched.run.id)!;
    assert.ok(secondRun.previousHandoffId);
    assert.equal(secondRun.runtimeSessionRefId, undefined, "handoff runs start without a previous native session");
    // The handoff is rendered as a context bundle: workspace first, then the
    // classes of context the previous harness's work was reduced to.
    assert.match(secondRun.inputInstruction!, /# Workspace/);
    assert.match(secondRun.inputInstruction!, /# (Handoff checkpoint|Recent working context)/);

    const finished = await waitForRun(h.runService, switched.run.id);
    assert.equal(finished.status, "completed");

    // The new harness created its own new native session; the pi session
    // was never converted or passed along.
    const ocRef = h.runtimeSessions.list({ taskId: task.id }).find((r) => r.runtimeKind === "opencode");
    assert.ok(ocRef, "the new harness created its own session");
    assert.ok(ocRef!.nativeSessionRef.startsWith("ses_"), `opencode session ids are ses_-prefixed, got ${ocRef!.nativeSessionRef}`);
    const { argv } = JSON.parse(readFileSync(join(fx.dir, "oc.jsonl"), "utf8"));
    assert.ok(!argv.includes("--session"), "the old harness session must not leak into the new one");
  } finally {
    restore();
  }
});

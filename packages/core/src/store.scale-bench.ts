/**
 * Measures how Store write cost grows with the size of db.json.
 *
 * Run: npx tsx packages/core/src/store.scale-bench.ts
 *
 * The numbers this prints are the input to the store rewrite: every mutation
 * currently re-serializes and rewrites the whole database, so appending events
 * pays O(events * |db|) bytes of disk I/O.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import type { Run, RunEvent, Task, Workspace } from "./types.js";

const TASKS = Number(process.env.SCALE_TASKS ?? 200);
const RUNS_PER_TASK = Number(process.env.SCALE_RUNS ?? 5);
const EVENTS = Number(process.env.SCALE_EVENTS ?? 400);

function workspace(index: number): Workspace {
  return {
    id: `ws_${index}`,
    name: `workspace-${index}`,
    type: "local",
    path: `/tmp/ws-${index}`,
    persistent: true,
  } as Workspace;
}

function task(index: number, workspaceId: string): Task {
  return {
    id: `task_${index}`,
    workspaceId,
    title: `Task ${index} ${"x".repeat(80)}`,
    status: "queued",
    runtimeId: "rt_codex",
    createdAt: new Date(0).toISOString(),
  } as unknown as Task;
}

function run(taskId: string, index: number): Run {
  return {
    id: `run_${taskId}_${index}`,
    taskId,
    status: "succeeded",
    startedAt: new Date(0).toISOString(),
  } as unknown as Run;
}

function event(runId: string, seq: number): RunEvent {
  return {
    id: `evt_${runId}_${seq}`,
    runId,
    seq,
    type: "log",
    timestamp: new Date(seq).toISOString(),
    data: { message: "stdout line " + "y".repeat(120) },
  } as RunEvent;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "af-scale-"));
  try {
    const store = await Store.open(dir);
    for (let i = 0; i < 20; i += 1) await store.insert("workspaces", workspace(i));
    for (let i = 0; i < TASKS; i += 1) {
      const ws = `ws_${i % 20}`;
      await store.insert("tasks", task(i, ws));
      for (let r = 0; r < RUNS_PER_TASK; r += 1) await store.insert("runs", run(`task_${i}`, r));
    }
    const dbBytes = statSync(store.file).size;
    const t0 = performance.now();
    let payload = 0;
    for (let i = 0; i < EVENTS; i += 1) {
      const ev = event("run_task_0_0", i + 1);
      payload += Buffer.byteLength(JSON.stringify(ev));
      await store.appendEvent(ev);
    }
    const appendMs = performance.now() - t0;
    const t1 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      await store.update<Task>("tasks", `task_${i}`, { title: `edited ${i}` });
    }
    const updateMs = performance.now() - t1;
    const t2 = performance.now();
    const events = await store.readEvents("run_task_0_0");
    const readMs = performance.now() - t2;
    const rewrittenMb = Math.round(((EVENTS * dbBytes) / 1048576) * 10) / 10;
    console.log(JSON.stringify({
      tasks: TASKS,
      runs: TASKS * RUNS_PER_TASK,
      events: EVENTS,
      dbBytes,
      eventPayloadBytes: payload,
      bytesRewrittenByEventAppends: rewrittenMb,
      writeAmplification: Math.round(((EVENTS * dbBytes) / Math.max(payload, 1)) * 10) / 10,
      appendEventMsPerOp: Math.round((appendMs / EVENTS) * 100) / 100,
      updateMsPerOp: Math.round((updateMs / 100) * 100) / 100,
      readEventsMs: Math.round(readMs * 100) / 100,
      readEventsCount: events.length,
    }, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();

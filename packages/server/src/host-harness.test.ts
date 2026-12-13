import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { createServer } from "./app.js";

test("host Harnesses discover native models, preserve native resume, and reject implicit cross-Harness resume", { timeout: 25000 }, async () => {
  const fx = makeFixtures(), dataDir = join(fx.dir, "fabric"), path = join(fx.dir, "project");
  const piHome = join(fx.dir, "pi-home");
  const piModels = join(piHome, "models.json");
  const dump = join(fx.dir, "pi-argv.jsonl");
  const codexDump = join(fx.dir, "codex-argv.jsonl");
  const restore = useBins(fx, {
    PI_CODING_AGENT_DIR: piHome, FAKE_PI_SECOND_MODEL: "1", FAKE_HARNESS_DUMP: dump, FAKE_CODEX_DUMP: codexDump, FAKE_CODEX_LOGGED_OUT: "",
  });
  const saved = '{"providers":{"local":{"models":[]}}}\n';
  await mkdir(path);
  await mkdir(piHome);
  await writeFile(piModels, saved);
  const handle = await createServer({ dataDir, port: 0 });
  const server = handle.server!;
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(origin + path, { method: body === undefined ? "GET" : "POST", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const settled = async (id: string) => {
    for (let i = 0; i < 120; i++) {
      const { data } = await call(`/api/runs/${id}`);
      if (!["pending", "starting", "running"].includes(data.status)) return data;
      await delay(50);
    }
    assert.fail("Run never settled");
  };
  try {
    assert.equal((await call("/api/runtimes")).status, 410);
    const combinations = (await call("/api/combinations")).data;
    const pi = combinations.find((row:{id:string})=>row.id==="pi");
    assert.ok(pi.installed && pi.models.some((m:{provider:string;value:string})=>m.provider==="local" && m.value==="local/pi-fixture-model"));
    const catalog = (await call("/api/harnesses")).data;
    assert.equal(catalog.find((row: { id: string }) => row.id === "pi")?.installed, true);
    assert.deepEqual((await call("/api/harnesses/codex/models")).data, [{ value: "codex-fixture", label: "Codex fixture" }]);
    process.env.FAKE_CODEX_LOGGED_OUT = "1";
    assert.equal((await call("/api/harness/codex/auth-status")).data.loggedIn, false);
    process.env.FAKE_CODEX_LOGGED_OUT = "";
    const workspace = (await call("/api/workspaces", { type: "local", name: "Work", path })).data;
    const input = { workspaceId: workspace.id, prompt: "Harmless fixture" };
    const staleCombination = await call("/api/runs",{...input,harness:"pi",combinationVersion:"staleCombination"});
    assert.equal(staleCombination.status,409);
    assert.equal(staleCombination.data.code,"combination-unavailable");
    const missing = await call("/api/runs", input);
    assert.equal(missing.status, 400);
    assert.equal((await call("/api/runs", { ...input, harness: "pi", harnessModel: "unknown/model" })).status, 400);
    assert.equal((await call("/api/runs", { ...input, runtimeId: "rt_retired" })).status, 400);
    assert.deepEqual((await call("/api/runs")).data, []);
    const started = await call("/api/runs", { ...input, combinationVersion:pi.version, harness: "pi", harnessModel: "local/pi-fixture-model" });
    assert.equal(started.status, 201, JSON.stringify(started.data));
    const first = await settled(started.data.run.id);
    assert.equal(first.status, "completed", first.error);
    assert.equal(first.harnessModel, "local/pi-fixture-model");
    assert.equal(await readFile(piModels, "utf8"), saved, "Fabric must not rewrite native provider configuration");
    const invocations = (await readFile(dump, "utf8")).trim().split("\n").map(x => JSON.parse(x));
    const launch = invocations.find(x => x.argv.includes("--print"));
    assert.equal(launch.argv[launch.argv.indexOf("--provider") + 1], "local");
    assert.equal(launch.argv[launch.argv.indexOf("--model") + 1], "pi-fixture-model");
    const taskPath = `/api/tasks/${started.data.task.id}`;
    const continued = await call(taskPath + "/continue", { prompt: "Keep this session.", harness: "pi", harnessModel: "local/pi-next-model" });
    assert.equal(continued.data.continuity, "resume", JSON.stringify(continued.data));
    const second = await settled(continued.data.run.id);
    assert.equal(second.status, "completed", second.error);
    assert.equal(second.harnessModel, "local/pi-next-model");
    const firstRef = (await call(`/api/runtime-sessions/${first.runtimeSessionRefId}`)).data;
    const secondRef = (await call(`/api/runtime-sessions/${second.runtimeSessionRefId}`)).data;
    assert.ok(firstRef.nativeSessionRef);
    assert.equal(secondRef.nativeSessionRef, firstRef.nativeSessionRef);
    const changedModel = (await readFile(dump, "utf8")).trim().split("\n").map(x => JSON.parse(x))
      .filter(x => x.argv.includes("--print")).at(-1);
    assert.equal(changedModel.argv[changedModel.argv.indexOf("--model") + 1], "pi-next-model");
    const blocked = await call(taskPath + "/continue", { prompt: "Change harness.", harness: "codex", harnessModel: "codex-fixture" });
    assert.equal(blocked.data.code, "handoff-required");
    const change = { prompt: "Change harness.", harness: "codex", harnessModel: "codex-fixture", mode: "switch", fromRunId: second.id };
    const stale = await call(taskPath + "/continue", { ...change, fromRunId: first.id });
    assert.equal(stale.data.code, "task-state-invalid");
    assert.equal((await call(taskPath + "/runs")).data.length, 2);
    const simultaneous = await Promise.all([
      call(taskPath + "/continue", change),
      call(taskPath + "/continue", change),
    ]);
    const switched = simultaneous.find((r) => r.status === 201)!;
    assert.ok(switched, JSON.stringify(simultaneous));
    assert.equal(simultaneous.find((r) => r !== switched)?.data.code, "task-busy");
    assert.equal(switched.status, 201, JSON.stringify(switched.data));
    const third = await settled(switched.data.run.id);
    assert.equal(third.status, "completed", third.error);
    assert.equal(third.harness, "codex");
    assert.equal(switched.data.handoff.generation.method, "context-bundle");
    assert.equal(switched.data.handoff.generation.chunks, undefined, "short handoff works without a configured checkpoint model");
    assert.notEqual(third.runtimeSessionRefId, first.runtimeSessionRefId);
    const codex = (await readFile(codexDump, "utf8")).trim().split("\n").map(x => JSON.parse(x)).find(x => x.argv[0] === "exec");
    assert.equal(codex.argv[codex.argv.indexOf("--model") + 1], "codex-fixture");
    const previewReturn = (await call(taskPath + "/continue-options?harness=pi")).data;
    assert.equal(previewReturn.parkedResumeAvailable, true);
    assert.equal(previewReturn.resumeAvailable, false, "a Relay native follow-up must not silently switch Harness");
    const returned = await call(taskPath + "/continue", {
      prompt: "Return to Pi with delta.", harness: "pi", mode: "switch", fromRunId: third.id,
    });
    assert.equal(returned.status, 201, JSON.stringify(returned.data));
    assert.equal(returned.data.continuity, "resume");
    assert.equal(returned.data.runtimeSessionRef.nativeSessionRef, firstRef.nativeSessionRef);
    assert.equal(returned.data.handoff.generation.parkedThroughRunId, second.id);
    assert.deepEqual(returned.data.handoff.generation.coveredRunIds, [third.id]);
    assert.equal(returned.data.run.userPrompt, "Return to Pi with delta.");
    assert.match(returned.data.run.inputInstruction, /Return to Pi with delta/);
    assert.match(returned.data.run.inputInstruction, /resuming your own native session/);
    assert.doesNotMatch(returned.data.run.inputInstruction, /Keep this session\./);
    assert.equal((await settled(returned.data.run.id)).status, "completed");
    const piReturn = (await readFile(dump, "utf8")).trim().split("\n").map(x => JSON.parse(x)).filter(x => x.argv.includes("--print")).at(-1);
    assert.equal(piReturn.argv[piReturn.argv.indexOf("--session") + 1], firstRef.nativeSessionRef);
    const fresh = await call(taskPath + "/continue", {
      prompt: "Switch with fresh session.", harness: "codex", mode: "switch", fromRunId: returned.data.run.id,
      freshSession: true,
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
    assert.equal(fresh.data.continuity, "handoff");
    assert.equal(fresh.data.handoff.generation.parkedThroughRunId, undefined);
    assert.equal((await settled(fresh.data.run.id)).status, "completed");
    const db = JSON.parse(await readFile(join(dataDir, "db.json"), "utf8"));
    assert.equal(Object.hasOwn(db, "runtimes"), false);
    assert.ok(db.runs.every((run: object) => !Object.hasOwn(run, "runtimeId")));
  } finally {
    handle.shutdown();
    const closed = once(server, "close");
    server.close(); server.closeAllConnections();
    await closed;
    restore(); await rm(fx.dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

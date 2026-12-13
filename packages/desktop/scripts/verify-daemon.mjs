// Exercise the installed executable with an isolated data directory and a fake Pi.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { FAKE_PI_SCRIPT } from "../../core/src/fakes.ts";
import { call } from "/Applications/AgentFabric.app/Contents/Resources/daemon/index.cjs";

const root = mkdtempSync("/tmp/af-service-");
const binary = "/Applications/AgentFabric.app/Contents/MacOS/AgentFabric";
const manage = action => call(root, action);
let child, port;

async function launch() {
  child = spawn(binary, ["--fabric-daemon"], {
    env: {
      ...process.env, AGENTFABRIC_DATA_DIR: root, PI_CODING_AGENT_DIR: root + "/pi-state",
      FAKE_PI_SLEEP_MS: "2500", AGENTFABRIC_PI_BIN: root + "/pi.mjs"
    },
    stdio: ["ignore", "ignore", "inherit"]
  });
  await once(child, "spawn");
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    await delay(100);
    try {
      port = (await manage("status")).port;
      return;
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
    }
  }
  throw Error("daemon-unavailable");
}

async function api(path, body) {
  const token = readFileSync(root + "/token", "utf8").trim();
  const response = await fetch("http://127.0.0.1:" + port + "/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw Error(await response.text());
  return response.json();
}

async function stop() {
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
  await manage("stop");
  assert.equal((await exited)[0], 0);
}

try {
  writeFileSync(root + "/pi.mjs", FAKE_PI_SCRIPT, { mode: 0o700 });
  mkdirSync(root + "/project");
  await launch();
  const workspace = await api("workspaces", { name: "isolated", type: "local", path: root + "/project" });
  const input = { workspaceId: workspace.id, prompt: "Check", harness: "pi", harnessModel: "local/pi-fixture-model" };
  const run = await api("runs", input);
  await assert.rejects(manage("stop"), /daemon-busy/);
  await assert.rejects(api("runs", input), /daemon-busy/);
  for (let i = 0; i < 150 && (await manage("status")).active; i++) await delay(100);
  const before = await api("sync/snapshot");
  assert.equal(before.tasks.length, 1);
  assert.equal(before.tasks[0].status, "completed");
  await stop();
  await launch();
  const after = await api("sync/snapshot");
  assert.equal(after.epoch, before.epoch);
  assert.equal(after.revision, before.revision);
  assert.equal(after.tasks[0].id, run.task.id);
  await stop();
  console.log("PASS headless Pi execution, drain, restart and durable sync cursor");
} finally {
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.kill();
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
}

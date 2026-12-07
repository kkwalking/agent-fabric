import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const run = (...args) => spawnSync(process.execPath, ["--import", "tsx", cli, ...args], {
  encoding: "utf8",
  timeout: 10_000,
});

test("the CLI lists only the supported task and host commands", () => {
  const result = run("--help");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const commands = Array.from(result.stdout.split("Commands:\n")[1].matchAll(/^ {2}([\w-]+)(?= )/gm), (match) => match[1]);
  assert.deepEqual(commands, ["config", "providers", "models", "harnesses", "workspaces", "secrets", "agents", "run", "tasks", "help"]);
});

test("removed inspection commands are rejected before any API call", () => {
  for (const name of ["runs", "artifacts", "handoffs", "usage", "runtime-sessions"]) {
    const result = run(name);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`unknown command '${name}'`));
  }
});

test("task controls and live following during submission are retained", () => {
  const tasks = run("tasks", "--help");
  const start = run("run", "--help");
  assert.ifError(tasks.error);
  assert.ifError(start.error);
  assert.equal(tasks.status, 0, tasks.stderr);
  assert.equal(start.status, 0, start.stderr);
  assert.match(tasks.stdout, /list \| show \| continue \| options \| detail \| cancel \|\s+retry-run/);
  assert.match(start.stdout, /--follow\s+stream events live/);
});

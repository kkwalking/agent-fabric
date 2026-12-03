/**
 * Store durability: two Stores over one directory must not fight over the
 * temp file used by the atomic write.
 *
 * The board made this concrete: a board card's start writes a Task, a Run, a
 * session handle and the card in one step, and the server tests open two
 * Stores on the same directory (a restart overlapping the instance it
 * replaces). A single shared `<db>.tmp` name made those writes rename *the
 * same file*, so one of them failed with ENOENT and the failure surfaced as a
 * failed session.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceService } from "./services.js";
import { Store } from "./store.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "af-store-"));
}

test("local workspace writes preserve retired native-state data only on disk", async () => {
  const dir = tempDir();
  try {
    const file = join(dir, "db.json");
    const nativeStates = [{ id: "ns_legacy", path: join(dir, "retired"), extra: { flags: [null, true] } }];
    const original = JSON.stringify({ workspaces: [], nativeStates });
    writeFileSync(file, original);

    const store = await Store.open(dir);
    assert.equal(readFileSync(file, "utf8"), original, "opening must not rewrite the file");
    assert.equal(Object.hasOwn(store.snapshot(), "nativeStates"), false);
    const workspace = await new WorkspaceService(store).create({ name: "Local", type: "local", path: join(dir, "local") });

    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(saved.nativeStates, nativeStates);
    const reopened = await Store.open(dir);
    const local = new WorkspaceService(reopened).requireUsable(workspace.id);
    assert.equal(local.type, "local");
    assert.equal(local.path, join(dir, "local"));
    assert.equal(local.status, "ready");
    assert.equal(Object.hasOwn(reopened.snapshot(), "nativeStates"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writes to a new store do not create retired native-state data", async () => {
  const dir = tempDir();
  try {
    const store = await Store.open(dir);
    await new WorkspaceService(store).create({ name: "Local", type: "local", path: join(dir, "local") });
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(store.file, "utf8")), "nativeStates"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two Stores on one directory flush concurrently without clobbering each other", async () => {
  const dir = tempDir();
  try {
    const first = await Store.open(dir);
    const second = await Store.open(dir);

    // Interleaved writes: each Store persists its own view of the same file.
    await Promise.all([
      first.updateConfig({ allowHostExecution: true }),
      second.updateConfig({ allowHostExecution: false }),
      first.updateConfig({ allowHostExecution: true }),
      second.updateConfig({ allowHostExecution: false }),
    ]);

    // The file is always a complete document — a rename is atomic, so the
    // database on disk parses, and no temp file is left behind.
    const text = readFileSync(join(dir, "db.json"), "utf8");
    assert.doesNotThrow(() => JSON.parse(text));
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      []
    );

    // Reopening reads the last complete write, whichever Store won.
    const reopened = await Store.open(dir);
    assert.equal(typeof reopened.config().allowHostExecution, "boolean");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

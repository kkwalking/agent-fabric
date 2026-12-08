/**
 * The workspace directory identity invariant, tested as a property.
 *
 * One directory is one workspace (fix bd23e3f). Every path that can create or
 * move a record has to enforce it, and the paths a user actually types reach
 * the same directory in more than one spelling.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { DomainError } from "./errors.js";
import { WorkspaceService } from "./services.js";
import { Store } from "./store.js";

async function fresh(): Promise<{ dir: string; service: WorkspaceService }> {
  const dir = mkdtempSync(join(tmpdir(), "af-ws-invariant-"));
  return { dir, service: new WorkspaceService(await Store.open(dir)) };
}

function isDuplicate(err: unknown): boolean {
  return err instanceof DomainError && err.code === "workspace-duplicate";
}

test("one directory is accepted once, however its path is spelled", async () => {
  const { dir, service } = await fresh();
  try {
    const target = join(dir, "repo");
    mkdirSync(join(target, "sub"), { recursive: true });
    await service.create({ name: "repo", type: "local", path: target });
    const spellings = [
      target,
      `${target}/`,
      `${target}/.`,
      join(target, "sub", ".."),
      `${target}//`,
      relative(process.cwd(), target),
    ];
    for (const path of spellings) {
      await assert.rejects(
        service.create({ name: "again", type: "local", path }),
        isDuplicate,
        `${path} resolves to the same directory and must be refused`
      );
    }
    const listed = service.list().filter((w) => w.path !== undefined);
    assert.equal(listed.length, 1, "the directory keeps one record");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory created under a non-canonical spelling is still one record", async () => {
  const { dir, service } = await fresh();
  try {
    const target = join(dir, "real");
    mkdirSync(target, { recursive: true });
    await service.create({ name: "real", type: "local", path: target });
    // macOS answers /var with /private/var, so the record was stored under one
    // spelling while the caller can still name the other. Both are one folder.
    assert.notEqual(realpathSync(target), resolve(target), "the alias case is what this pins");
    await assert.rejects(
      service.import({ name: "real again", type: "local", path: resolve(target) }),
      isDuplicate
    );
    await assert.rejects(
      service.create({ name: "real third", type: "local", path: realpathSync(target) }),
      isDuplicate
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two different directories are both accepted", async () => {
  const { dir, service } = await fresh();
  try {
    await service.create({ name: "one", type: "local", path: join(dir, "a") });
    await service.create({ name: "two", type: "local", path: join(dir, "b") });
    assert.equal(service.list().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import refuses a directory that is already a workspace", async () => {
  const { dir, service } = await fresh();
  try {
    const path = join(dir, "shared");
    mkdirSync(path, { recursive: true });
    await service.create({ name: "shared", type: "local", path });
    await assert.rejects(service.import({ name: "shared", type: "local", path: `${path}/` }), isDuplicate);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

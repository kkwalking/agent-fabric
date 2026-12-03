/**
 * Local API authentication (auth.ts + the app wiring).
 *
 * These run the real Express app on a random loopback port and speak to it
 * over `node:http`/`fetch` — no supertest, no new dependency. Every server
 * owns a temporary data directory; `~/.fabric` is never touched.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, createServer } from "./app.js";
import { loadOrCreateToken, tokenPath } from "./auth.js";
import { descendantPids, killDescendants } from "./shutdown.js";

interface Running {
  base: string;
  token: string;
  dataDir: string;
  close(): Promise<void>;
}

async function startApp(dataDir = mkdtempSync(join(tmpdir(), "af-auth-")), staticDir?: string): Promise<Running> {
  const { app, shutdown } = await createServer({ dataDir, staticDir });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const token = readFileSync(tokenPath(dataDir), "utf8").trim();
  return {
    base: `http://127.0.0.1:${port}`,
    token,
    dataDir,
    close: async () => {
      shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("API authentication", () => {
  let running: Running;

  before(async () => {
    running = await startApp();
  });
  after(async () => {
    await running.close();
  });

  test("rejects an unauthenticated API request with 401 and code unauthorized", async () => {
    const res = await fetch(`${running.base}/api/tasks`);
    assert.equal(res.status, 401);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "unauthorized");
  });

  test("accepts a bearer token", async () => {
    const res = await fetch(`${running.base}/api/tasks`, { headers: bearer(running.token) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  });

  test("accepts the af_token cookie", async () => {
    const res = await fetch(`${running.base}/api/tasks`, { headers: { Cookie: `af_token=${running.token}` } });
    assert.equal(res.status, 200);
  });

  test("rejects a wrong token", async () => {
    const res = await fetch(`${running.base}/api/tasks`, { headers: bearer("0".repeat(64)) });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "unauthorized");
  });

  test("never accepts the token from a query string", async () => {
    const res = await fetch(`${running.base}/api/tasks?token=${running.token}`);
    assert.equal(res.status, 401);
  });

  test("case variants of an API path are still authenticated", async () => {
    // Express's router matches routes case-insensitively, so `/API/tasks`
    // runs the same handler as `/api/tasks` — the auth gate must not be
    // the one place that treats them as different paths.
    for (const path of ["/API/tasks", "/Api/tasks"]) {
      const res = await fetch(`${running.base}${path}`);
      assert.equal(res.status, 401, `${path} must not bypass auth`);
    }
    // The health exemption applies to the same path in any case, too.
    const health = await fetch(`${running.base}/API/health`);
    assert.equal(health.status, 200);
  });

  test("a malformed JSON body answers 400, not 500", async () => {
    const res = await fetch(`${running.base}/api/tasks`, {
      method: "POST",
      headers: { ...bearer(running.token), "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, "invalid-request");
  });

  test("exempts GET /api/health from authentication", async () => {
    const res = await fetch(`${running.base}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status?: string };
    assert.equal(body.status, "ok");
  });

  test("sets the af_token cookie on a plain page load", async () => {
    const res = await fetch(`${running.base}/`, { redirect: "manual" });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith("af_token="));
    assert.ok(cookie, `expected an af_token cookie, got ${JSON.stringify(res.headers.getSetCookie())}`);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
  });

  test("does not set the cookie on API responses", async () => {
    const res = await fetch(`${running.base}/api/health`);
    assert.deepEqual(res.headers.getSetCookie().filter((c) => c.startsWith("af_token=")), []);
  });

  test("reflects CORS only for loopback origins", async () => {
    const allowed = await fetch(`${running.base}/api/health`, { headers: { Origin: "http://localhost:5173" } });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173");
    const denied = await fetch(`${running.base}/api/health`, { headers: { Origin: "http://evil.example" } });
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  });
});

describe("api-key reveal confirmation", () => {
  let running: Running;

  before(async () => {
    running = await startApp();
  });
  after(async () => {
    await running.close();
  });

  test("requires the X-AgentFabric-Reveal header even with a valid token", async () => {
    const list = await fetch(`${running.base}/api/providers`, { headers: bearer(running.token) });
    const providers = (await list.json()) as Array<{ id: string }>;
    assert.ok(providers.length > 0, "seedDefaults should have created a provider");
    const id = providers[0].id;

    const refused = await fetch(`${running.base}/api/providers/${id}/api-key`, { headers: bearer(running.token) });
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { code?: string }).code, "reveal-not-confirmed");

    const allowed = await fetch(`${running.base}/api/providers/${id}/api-key`, {
      headers: { ...bearer(running.token), "X-AgentFabric-Reveal": "1" },
    });
    assert.equal(allowed.status, 200);
  });
});

describe("config round-trip", () => {
  let running: Running;

  before(async () => {
    running = await startApp();
  });
  after(async () => {
    await running.close();
  });

  const WEBHOOK = "https://webhook.invalid/hooks/team-channel/supersecret";
  const put = (body: unknown) =>
    fetch(`${running.base}/api/config`, {
      method: "PUT",
      headers: { ...bearer(running.token), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const get = async () => (await (await fetch(`${running.base}/api/config`, { headers: bearer(running.token) })).json()) as Record<string, any>;

  test("the read redacts the webhook URL but says whether one is set", async () => {
    await put({ notifications: { enabled: true, url: WEBHOOK } });
    const body = await get();
    assert.equal(body.notifications.url, "https://webhook.invalid/***");
    assert.equal(body.notifications.urlSet, true);
  });

  test("editing another field by round-trip does not clobber the stored URL", async () => {
    // `af config <key> <value>` and the Settings page both GET the document,
    // change one field and PUT the whole thing back. The redacted URL comes
    // back with it, and the placeholder is a syntactically valid URL — so
    // storing it verbatim would silently replace the real webhook.
    await put({ notifications: { enabled: true, url: WEBHOOK } });
    const fetched = await get();
    fetched.notifications.timeoutMs = 4321;
    const res = await put(fetched);
    assert.equal(res.status, 200);

    const after = await get();
    assert.equal(after.notifications.urlSet, true, "the webhook is still configured");
    assert.equal(after.notifications.timeoutMs, 4321, "the edit landed");

    // The real value survives: a delivery attempt still targets it.
    const db = readFileSync(join(running.dataDir, "db.json"), "utf8");
    assert.match(db, /supersecret/, "the stored URL is untouched by the round-trip");
    assert.equal(db.includes("webhook.invalid/***"), false, "the redacted placeholder was never persisted");
  });

  test("a genuinely new URL is stored as sent", async () => {
    await put({ notifications: { enabled: true, url: WEBHOOK } });
    await put({ notifications: { enabled: true, url: "https://example.test/other-hook" } });
    const db = readFileSync(join(running.dataDir, "db.json"), "utf8");
    assert.match(db, /other-hook/);
    assert.equal(db.includes("supersecret"), false, "the old URL was replaced, not kept alongside");
  });

  test("header values are redacted on read and restored on round-trip", async () => {
    // A webhook commonly authenticates with `Authorization: Bearer …` — a
    // header value is credential material, so the read must not echo it.
    await put({
      notifications: { enabled: true, url: WEBHOOK, headers: { Authorization: "Bearer hdr-secret-token", "X-Route": "team-a" } },
    });
    const fetched = await get();
    assert.equal(fetched.notifications.headers.Authorization, "***");
    assert.equal(fetched.notifications.headers["X-Route"], "***");

    // The settings round-trip sends the masks back; the stored values must
    // survive, matched by header name.
    fetched.notifications.timeoutMs = 999;
    const res = await put(fetched);
    assert.equal(res.status, 200);
    const db = readFileSync(join(running.dataDir, "db.json"), "utf8");
    assert.match(db, /hdr-secret-token/, "the real header value survived the round-trip");
    assert.match(db, /team-a/);
    assert.equal(db.includes('"Authorization":"***"'), false, "the mask was never persisted");

    // A genuinely new header value replaces the stored one.
    await put({ notifications: { enabled: true, url: WEBHOOK, headers: { Authorization: "Bearer new-token" } } });
    const db2 = readFileSync(join(running.dataDir, "db.json"), "utf8");
    assert.match(db2, /new-token/);
    assert.equal(db2.includes("hdr-secret-token"), false);
  });

  test("a masked header with no stored value is refused, not stored as the mask", async () => {
    const res = await put({ notifications: { enabled: true, url: WEBHOOK, headers: { "X-New": "***" } } });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, "config-invalid");
  });

  test("a non-string URL or malformed notifications shape is refused", async () => {
    for (const body of [
      { notifications: { enabled: true, url: 12345 } },
      { notifications: "enabled" },
      { notifications: { enabled: true, headers: "nope" } },
    ]) {
      const res = await put(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(((await res.json()) as { code?: string }).code, "config-invalid");
    }
    // The refused writes must not have poisoned the stored config: the
    // read still answers with the previous, valid document.
    const after = await get();
    assert.equal(after.notifications.urlSet, true);
  });

  test("removed autoRetry key does not block applying the rest of an old file", async () => {
    writeFileSync(
      join(running.dataDir, "config.json"),
      `${JSON.stringify(
        {
          $schema: "/api/settings/schema",
          autoRetry: { enabled: true, maxAttempts: 2 },
          notifications: { enabled: true, url: "https://example.test/legacy-hook", timeoutMs: 2500 },
        },
        null,
        2
      )}\n`
    );
    const res = await fetch(`${running.base}/api/settings/apply`, {
      method: "POST",
      headers: bearer(running.token),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      applied: true,
      restarted: false,
      path: join(running.dataDir, "config.json"),
    });

    const config = await get();
    assert.equal(config.notifications.urlSet, true, "the valid part of the file was applied");
    assert.equal(config.notifications.timeoutMs, 2500);

    // Ignored means not stored: the removed keys do not come back through the
    // config read, while the file itself is left exactly as the user wrote it.
    const db = JSON.parse(readFileSync(join(running.dataDir, "db.json"), "utf8")) as {
      config?: Record<string, unknown>;
    };
    assert.equal("autoRetry" in (db.config ?? {}), false);
    const onDisk = JSON.parse(readFileSync(join(running.dataDir, "config.json"), "utf8")) as Record<string, unknown>;
    assert.ok("autoRetry" in onDisk);
  });

  test("Docker settings fail with a code instead of silently applying the other fields", async () => {
    const path = join(running.dataDir, "config.json");
    const original = readFileSync(path, "utf8");
    const current = await get();
    const legacy = { docker: { defaultImage: "old:latest" }, notifications: { timeoutMs: 37 } };
    for (const body of [legacy, { docker: null }]) {
      const res = await put(body);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, "config-invalid");
    }
    assert.equal(readFileSync(path, "utf8"), original);

    const edited = JSON.stringify(legacy);
    writeFileSync(path, edited);
    try {
      const headers = bearer(running.token);
      const validate = await fetch(`${running.base}/api/settings/validate`, { headers });
      const result = await validate.json();
      assert.equal(result.ok, false);
      assert.deepEqual(result.unknownKeys, ["docker"]);
      const apply = await fetch(`${running.base}/api/settings/apply`, { method: "POST", headers });
      assert.equal(apply.status, 400);
      assert.equal((await apply.json()).code, "config-invalid");
      assert.equal(readFileSync(path, "utf8"), edited, "do not rewrite the user's file");
      assert.deepEqual(await get(), current, "do not apply the remaining settings");
    } finally {
      writeFileSync(path, original);
    }
  });

  test("any other unknown config key is still refused by apply and validate", async () => {
    writeFileSync(
      join(running.dataDir, "config.json"),
      `${JSON.stringify(
        {
          $schema: "/api/settings/schema",
          autoRetrey: { enabled: true },
          notifications: { enabled: true, url: "https://example.test/typo" },
        },
        null,
        2
      )}\n`
    );

    const validate = (await (
      await fetch(`${running.base}/api/settings/validate`, { headers: bearer(running.token) })
    ).json()) as { ok: boolean; unknownKeys: string[] };
    assert.equal(validate.ok, false);
    assert.deepEqual(validate.unknownKeys, ["autoRetrey"]);

    const res = await fetch(`${running.base}/api/settings/apply`, {
      method: "POST",
      headers: bearer(running.token),
    });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error?: string }).error ?? "", /Unknown configuration key\(s\): autoRetrey/);
  });
});

describe("workspace lock compatibility", () => {
  test("GET /api/workspace-locks returns records written by an older build", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "af-locks-"));
    const lock = {
      id: "wslock_old",
      workspaceId: "ws_old",
      taskId: "task_old",
      runId: "run_old",
      acquiredAt: "2026-01-01T00:00:00.000Z",
    };
    writeFileSync(join(dataDir, "db.json"), JSON.stringify({ workspaceLocks: [lock] }));
    const app = await createApp({ dataDir });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const token = readFileSync(tokenPath(dataDir), "utf8").trim();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/workspace-locks`, { headers: bearer(token) });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), [lock], "stored records are returned as-is, not replaced with an empty list");

      const unauth = await fetch(`http://127.0.0.1:${port}/api/workspace-locks`);
      assert.equal(unauth.status, 401, "the read keeps the normal API authentication");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

test("historical Docker metadata is readable but never executable or opened as a workspace", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "af-retired-docker-"));
  const volumePath = join(dataDir, "old-volume");
  const nativePath = join(dataDir, "old-state");
  const staticDir = join(dataDir, "web");
  for (const dir of [volumePath, nativePath, staticDir]) mkdirSync(dir);
  writeFileSync(join(staticDir, "index.html"), "<title>App shell</title>");
  const at = "2026-01-01T00:00:00.000Z";
  const docker = {
    id: "rt_old_docker", kind: "docker", name: "Old Docker", image: "old:latest",
    enabled: true, usableInTask: true, containerized: true, createdAt: at, updatedAt: at,
  };
  const pi = { ...docker, id: "rt_old_pi", name: "Container Pi", kind: "pi" };
  const host = { id: "rt_host", kind: "pi", name: "Host Pi", enabled: true, usableInTask: true, createdAt: at, updatedAt: at };
  const volume = {
    id: "ws_old", name: "Old volume", type: "volume", path: volumePath, mountPath: "/workspace",
    persistent: true, status: "ready", createdAt: at,
  };
  const task = { id: "task_old", title: "Old task", prompt: "Old prompt", runtimeId: docker.id, workspaceId: volume.id, createdAt: at };
  const state = { id: "ns_old", runtimeId: docker.id, runtimeKind: "docker", path: nativePath, mountPath: "/state", createdAt: at, updatedAt: at };
  const run = {
    id: "run_old", taskId: task.id, taskTitle: task.title, status: "completed", runtimeId: docker.id, workspaceId: volume.id,
    containerId: "old-container", nativeStateId: state.id, artifactIds: [], eventCount: 0, createdAt: at, updatedAt: at,
  };
  const board = {
    id: "ws_board", name: "Local board", type: "local", path: dataDir,
    board: { workspaceType: "git" }, createdAt: at,
  };
  const card = {
    id: "card_old", workspaceId: board.id, taskId: task.id, runId: run.id,
    title: task.title, prompt: task.prompt, column: "review", agentId: "pi", executionMode: "worktree",
    createdAt: at, updatedAt: at,
  };
  const session = {
    id: run.id, runId: run.id, cardId: card.id, agentId: "pi", cwd: volumePath,
    status: "stopped", executionMode: "worktree", nativeSessionId: "old-session",
    interactiveTui: true, transport: "pty", startedAt: at,
  };
  writeFileSync(join(dataDir, "db.json"), JSON.stringify({
    runtimes: [docker, pi, host], workspaces: [volume, board], tasks: [task], runs: [run], nativeStates: [state],
    kanbanCards: [card], kanbanSessions: [session],
  }));
  const legacyConfig = JSON.stringify({ docker: { defaultImage: "old:latest" }, providers: [] });
  writeFileSync(join(dataDir, "config.json"), legacyConfig);

  const accesses: string[] = [];
  function track(operation: string, path: unknown): void {
    if (typeof path === "string" && [volumePath, nativePath].some((dir) => path === dir || path.startsWith(`${dir}/`))) {
      accesses.push(`${operation}: ${path}`);
    }
  }
  const realpath = fs.realpathSync;
  t.mock.method(fs, "realpathSync", Object.assign((...args: Parameters<typeof realpath>) => {
    track("realpathSync", args[0]);
    return realpath(...args);
  }, { native: realpath.native }));
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (path: Parameters<typeof exists>[0]) => {
    track("existsSync", path);
    return exists(path);
  });
  for (const operation of ["stat", "mkdir", "readFile", "rm"] as const) {
    const original = fsp[operation] as (...args: any[]) => unknown;
    t.mock.method(fsp, operation, (...args: any[]) => {
      track(operation, args[0]);
      return original(...args);
    });
  }
  syncBuiltinESMExports();

  let running: Running | undefined;
  try {
    const started = running = await startApp(dataDir, staticDir);
    const request = (method: string, path: string, body?: unknown) => fetch(`${started.base}${path}`, {
      method, headers: { ...bearer(started.token), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const get = async (path: string) => {
      const res = await request("GET", path);
      assert.equal(res.status, 200, path);
      return res.json();
    };
    const rejects = async (method: string, path: string, code: string, body?: unknown) => {
      const res = await request(method, path, body);
      assert.equal(res.status, 400, `${method} ${path}`);
      assert.equal((await res.json()).code, code, `${method} ${path}`);
    };

    assert.equal(readFileSync(join(dataDir, "config.json"), "utf8"), legacyConfig, "boot leaves old config on disk");
    assert.deepEqual(await get(`/api/runtimes/${docker.id}`), docker);
    assert.deepEqual(await get(`/api/runtimes/${pi.id}`), pi);
    assert.deepEqual(await get(`/api/workspaces/${volume.id}`), volume);
    assert.deepEqual(await get(`/api/runs/${run.id}`), run);
    assert.deepEqual(await get(`/api/native-states/${state.id}`), state);
    assert.deepEqual(await get(`/api/native-states?runtimeId=${docker.id}`), [state]);
    assert.deepEqual(await get(`/api/native-states?runtimeId=${host.id}`), []);
    const selectable = await get("/api/runtimes?usableInTask=true") as Array<{ id: string }>;
    assert.ok(selectable.some(({ id }) => id === host.id));
    for (const runtime of [docker, pi]) {
      assert.ok(selectable.every(({ id }) => id !== runtime.id));
      const result = await get(`/api/runtimes/${runtime.id}/isolation`);
      assert.equal(result.status, "unavailable");
      assert.equal(result.executionBackend, "isolated");
      assert.equal("containerized" in result, false);
      await rejects("POST", "/api/runs", "runtime-unavailable", { runtimeId: runtime.id, prompt: "Do not execute" });
      await rejects("PUT", `/api/runtimes/${runtime.id}`, "runtime-unavailable", { name: "Do not rewrite" });
    }
    assert.equal((await get(`/api/runtimes/${host.id}/isolation`)).status, "host");
    for (const [method, path] of [
      ["GET", "/api/docker/status"], ["GET", "/API/docker/status"],
      ["GET", "/api/containers/kept"], ["DELETE", `/api/native-states/${state.id}`],
    ]) {
      assert.equal((await request(method, path)).status, 404, `${method} ${path}`);
    }

    for (const [input, code] of [
      [{ kind: "docker" }, "runtime-unavailable"],
      [{ kind: "pi", containerized: true }, "runtime-unavailable"],
      [{ kind: "pi", executionBackend: "isolated" }, "runtime-unavailable"],
      [{ kind: "pi", containerized: false }, "config-invalid"],
      [{ kind: "pi", image: "old:latest" }, "config-invalid"],
      [{ kind: "pi", config: { containerCommand: ["pi"] } }, "config-invalid"],
    ] as const) {
      await rejects("POST", "/api/runtimes", code, { name: "Not supported", ...input });
    }
    await rejects("PUT", `/api/runtimes/${host.id}`, "config-invalid", { image: "old:latest" });
    const create = { name: "New volume", type: "volume", path: volumePath };
    await rejects("POST", "/api/workspaces", "workspace-unavailable", create);
    await rejects("POST", "/api/workspaces/import", "workspace-unavailable", create);
    await rejects("POST", "/api/workspaces", "config-invalid", { ...create, type: "local", mountPath: "/work" });
    await rejects("PUT", `/api/workspaces/${volume.id}`, "workspace-unavailable", { path: volumePath });
    await rejects("DELETE", `/api/workspaces/${volume.id}`, "workspace-unavailable");
    await rejects("POST", `/api/workspaces/${volume.id}/save`, "workspace-unavailable");
    await rejects("GET", `/api/harness/pi/threads?workspaceId=${volume.id}`, "workspace-unavailable");
    await rejects("POST", "/api/harness/pi/threads/import", "workspace-unavailable", { workspaceId: volume.id, threadId: "old" });
    await rejects("POST", "/api/runs", "workspace-unavailable", { runtimeId: host.id, workspaceId: volume.id, prompt: "Do not execute" });
    const oldOptions = { runtimeId: host.id, prompt: "Do not execute", lifecycle: { mode: "keep-alive" } };
    await rejects("POST", "/api/runs", "config-invalid", oldOptions);
    await rejects("POST", `/api/tasks/${task.id}/continue`, "config-invalid", oldOptions);
    await rejects("POST", `/api/tasks/${task.id}/retry-run`, "config-invalid", oldOptions);
    await rejects("POST", `/api/kanban/cards/${card.id}/start`, "runtime-unavailable");
    const local = await request("POST", "/api/workspaces", { name: "New local directory", type: "local", path: join(dataDir, "new-local") });
    assert.equal(local.status, 201, "creating a local directory still works without probing legacy paths");
    assert.deepEqual(await get(`/api/workspaces/${volume.id}`), volume, "no workspace updates landed");
    assert.deepEqual(await get(`/api/native-states/${state.id}`), state, "no state updates landed");
    assert.deepEqual(accesses, [], "history endpoints and refused operations must not touch volume or native-state paths");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (running) await running.close();
    else rmSync(dataDir, { recursive: true, force: true });
  }
});

describe("token storage", () => {
  test("is generated once, kept at mode 0600 and never written to db.json", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "af-token-"));
    try {
      const first = await loadOrCreateToken(dataDir);
      assert.match(first, /^[0-9a-f]{64}$/);
      assert.equal((statSync(tokenPath(dataDir)).mode & 0o777).toString(8), "600");
      assert.equal(await loadOrCreateToken(dataDir), first, "an existing token is reused, never re-rolled");

      const app = await createApp({ dataDir });
      void app;
      const db = readFileSync(join(dataDir, "db.json"), "utf8");
      assert.equal(db.includes(first), false, "the token must never reach db.json");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("async handler failures", () => {
  test("answer 500 instead of leaving the request hanging", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "af-fail-"));
    let restore = false;
    try {
      const app = await createApp({ dataDir });
      const server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;
      const token = readFileSync(tokenPath(dataDir), "utf8").trim();

      // Make the store's atomic write fail: no temp file can be created in a
      // read-only data directory. This is the exact failure the error
      // middleware exists for — an `await` inside a handler rejecting.
      chmodSync(dataDir, 0o500);
      restore = true;
      let writable = false;
      try {
        writeFileSync(join(dataDir, "probe"), "x");
        writable = true;
      } catch {
        writable = false;
      }
      if (writable) return; // running as root: the directory stays writable, nothing to assert

      const providers = (await (
        await fetch(`${base}/api/providers`, { headers: bearer(token) })
      ).json()) as Array<{ id: string }>;
      const id = providers[0].id;

      // `POST /api/providers/:id/enable` writes to the store through an `ah`
      // wrapper. Without the wrapper and the error middleware this request
      // would hang forever.
      const res = await withTimeout(
        fetch(`${base}/api/providers/${id}/enable`, { method: "POST", headers: bearer(token) }),
        5_000
      );
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { code?: string }).code, "internal-error");

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      if (restore) chmodSync(dataDir, 0o700);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("shutdown teardown", () => {
  test("stops the process tree a run started", async () => {
    // A stand-in for a harness CLI: the shell spawns a grandchild, exactly
    // like a harness spawning its own helpers.
    const child = spawn("sh", ["-c", "sleep 60"], { stdio: "ignore" });
    try {
      await once(child, "spawn");
      const pids = descendantPids(process.pid);
      assert.ok(pids.includes(child.pid!), `expected ${child.pid} among ${pids.join(",")}`);
      const killed = killDescendants(process.pid);
      assert.ok(killed.includes(child.pid!));
      await once(child, "exit");
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("is a no-op when nothing is running, and idempotent", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "af-shutdown-"));
    try {
      const { shutdown } = await createServer({ dataDir });
      // Nothing is running: repeated teardown must not throw.
      shutdown();
      shutdown();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("stops an in-flight run without recording it as a user cancellation", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "af-shutdown-run-"));
    let server: Server | undefined;
    try {
      const handle = await createServer({ dataDir });
      server = await new Promise<Server>((resolve) => {
        const s = handle.app.listen(0, "127.0.0.1", () => resolve(s));
      });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const token = readFileSync(tokenPath(dataDir), "utf8").trim();
      const headers = { ...bearer(token), "Content-Type": "application/json" };

      // A mock runtime that runs long enough to still be executing.
      const created = await fetch(`${base}/api/runtimes`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Slow Mock", kind: "mock", enabled: true, usableInTask: true, config: { modelCalls: 60, delayMs: 700 } }),
      });
      const runtime = (await created.json()) as { id: string };
      const submitted = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          headers,
          body: JSON.stringify({ runtimeId: runtime.id, prompt: "long running work" }),
        })
      ).json()) as { run: { id: string } };
      const runId = submitted.run.id;

      // Wait until the run is genuinely executing.
      const deadline = Date.now() + 10_000;
      let status = "pending";
      while (status !== "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        status = ((await (await fetch(`${base}/api/runs/${runId}`, { headers: bearer(token) })).json()) as { status: string }).status;
      }
      assert.equal(status, "running", "the run never started executing");

      handle.shutdown();

      const after = (await (await fetch(`${base}/api/runs/${runId}`, { headers: bearer(token) })).json()) as { status: string; error?: string };
      // The whole point: a shutdown is not a user action (v11 §32). The run
      // keeps its non-terminal state so the next start's
      // `recoverInterrupted()` can read the task's phase and name the honest
      // next step.
      assert.notEqual(after.status, "cancelled", "a shutdown must never be recorded as a user cancellation");
      assert.equal(after.status, "running");
      assert.equal(after.error, undefined);
    } finally {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

/** A promise that rejects if `work` does not settle in time (no hanging test). */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`request did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits for one named event (avoids importing node:events for two uses). */
function once(emitter: { once(event: string, listener: (...args: never[]) => void): unknown }, event: string): Promise<unknown> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

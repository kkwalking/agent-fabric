import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { Run, Task, Workspace } from "@agentfabric/core";
import { createServer } from "./app.js";

/**
 * A board workspace, as the board routes return it: the ordinary `Workspace`
 * plus the board's card counts. There is no board-owned workspace type.
 */
type BoardProject = Workspace & {
  cardCounts: Record<"backlog" | "in_progress" | "review" | "trash", number>;
  runningCards: number;
};

interface Harness {
  dir: string;
  baseUrl: string;
  token: string;
  server: Server;
  shutdown: () => void;
  cleanup: () => Promise<void>;
}

/**
 * A fake Claude CLI: prints a marker, then stays alive like an interactive
 * TUI. The board only needs the PTY contract, not the real agent.
 */
async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

async function makeHarness(
  claudeScript = "#!/bin/sh\nprintf 'FAKE_CLAUDE_TUI\\n'\nsleep 30\n"
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "af-kanban-http-"));
  const bin = join(dir, "bin");
  const project = join(dir, "project");
  mkdirSync(bin);
  mkdirSync(project);
  const fakeClaude = join(bin, "claude");
  writeFileSync(fakeClaude, claudeScript);
  chmodSync(fakeClaude, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  try {
    const port = await getFreePort();
    const { app, shutdown, upgrade } = await createServer({
      dataDir: dir,
      hookBaseUrl: `http://127.0.0.1:${port}/kanban-hooks/ingest`,
    });
    const server = createHttpServer(app);
    server.on("upgrade", upgrade);
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const token = readFileSync(join(dir, "token"), "utf8").trim();
    return {
      dir,
      baseUrl: `http://127.0.0.1:${address.port}`,
      token,
      server,
      shutdown,
      cleanup: async () => {
        shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        process.env.PATH = previousPath;
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    process.env.PATH = previousPath;
    throw err;
  }
}

async function api<T>(h: Harness, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${h.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${h.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${res.status} ${data?.code ?? ""} ${data?.error ?? text}`);
  return data as T;
}

test("board HTTP + terminal websocket end to end with a fake CLI", async () => {
  const h = await makeHarness();
  try {
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    assert.equal(project.board?.workspaceType, "none");

    const { card } = await api<{ card: { id: string; column: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "do the thing",
      agentId: "claude",
    });
    assert.equal(card.column, "backlog");

    // Starting is an operation, not a column move.
    await assert.rejects(() => api(h, "POST", `/api/kanban/cards/${card.id}/move`, { column: "in_progress" }), /409/);

    const { session } = await api<{ session: { id: string; status: string; interactiveTui: boolean } }>(
      h,
      "POST",
      `/api/kanban/cards/${card.id}/start`,
      {}
    );
    assert.equal(session.status, "running");
    assert.equal(session.interactiveTui, true);

    // Unauthenticated websocket upgrades are refused.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/${session.id}/terminal`);
      ws.on("unexpected-response", (_req, res) => {
        res.resume();
        resolve();
      });
      ws.on("error", () => resolve());
      ws.on("open", () => {
        ws.close();
        assert.fail("unauthenticated websocket must not open");
      });
    });

    const ws = new WebSocket(`ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/${session.id}/terminal`, {
      headers: { Cookie: `af_token=${h.token}` },
    });
    const frames: Array<{ kind: "text" | "binary"; value: string }> = [];
    const restore = await new Promise<{ type: string; data: string; cols: number; rows: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no restore frame; got ${JSON.stringify(frames)}`)), 5_000);
      ws.on("message", (data, isBinary) => {
        const text = Buffer.from(data as Buffer).toString(isBinary ? "utf8" : "utf8");
        frames.push({ kind: isBinary ? "binary" : "text", value: text });
        if (!isBinary) {
          const parsed = JSON.parse(text) as { type?: string };
          if (parsed.type === "restore") {
            clearTimeout(timer);
            resolve(parsed as never);
          }
        }
      });
      ws.on("error", reject);
    });
    assert.ok(restore.cols > 0);
    assert.ok(restore.rows > 0);

    // Replay or a live chunk must carry the fake agent's marker.
    const restoredText =
      Buffer.from(restore.data, "base64").toString("utf8") +
      frames.filter((frame) => frame.kind === "binary").map((frame) => frame.value).join("");
    if (!restoredText.includes("FAKE_CLAUDE_TUI")) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`did not see FAKE_CLAUDE_TUI: ${JSON.stringify(frames)}`)), 5_000);
        ws.on("message", (data, isBinary) => {
          if (isBinary && Buffer.from(data as Buffer).toString("utf8").includes("FAKE_CLAUDE_TUI")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    }

    ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));

    const { session: stopped } = await api<{ session: { status: string } }>(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
    assert.equal(stopped.status, "stopped");
    const latest = await api<{ session: { status: string } }>(h, "GET", `/api/kanban/cards/${card.id}/session`);
    assert.equal(latest.session.status, "stopped");
    ws.close();
  } finally {
    await h.cleanup();
  }
});

test("a signalled agent exit is a failure, not a clean Review", async () => {
  // The agent kills itself with SIGTERM. node-pty reports this as
  // exitCode 0 + signal 15 on Unix; treating it as a clean finish would move
  // the card to Review and lie about why the agent stopped.
  const h = await makeHarness("#!/bin/sh\nprintf 'SIGNAL_AGENT\\n'\nkill -TERM $$\n");
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string; column: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "kill yourself", agentId: "claude" }
    );
    await api(h, "POST", `/api/kanban/cards/${card.id}/start`, {});

    let status = "running";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const { session } = await api<{ session: { status: string } }>(h, "GET", `/api/kanban/cards/${card.id}/session`);
      status = session.status;
      if (["failed", "awaiting_review", "stopped", "interrupted"].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(status, "failed");

    const { cards } = await api<{ cards: Array<{ id: string; column: string }> }>(
      h,
      "GET",
      `/api/kanban/workspaces/${project.id}/cards`
    );
    assert.equal(cards.find((c) => c.id === card.id)?.column, "in_progress");
  } finally {
    await h.cleanup();
  }
});

function initGitRepo(dir: string): void {
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "e2e@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "E2E"]);
  writeFileSync(join(dir, "README.md"), "worktree fixture\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
}

async function pollSession(
  h: Harness,
  cardId: string,
  predicate: (session: { status: string }) => boolean,
  timeoutMs = 5_000
): Promise<{ status: string }> {
  const deadline = Date.now() + timeoutMs;
  let last: { status: string } = { status: "unknown" };
  while (Date.now() < deadline) {
    const result = await api<{ session: { status: string } }>(h, "GET", `/api/kanban/cards/${cardId}/session`);
    last = result.session;
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`session did not reach the expected state; last=${JSON.stringify(last)}`);
}

/** Waits for a task's stored projection to satisfy `predicate`. */
async function pollTask(
  h: Harness,
  taskId: string,
  predicate: (task: Task) => boolean,
  timeoutMs = 5_000
): Promise<Task> {
  const deadline = Date.now() + timeoutMs;
  let last: Task | undefined;
  while (Date.now() < deadline) {
    last = await api<Task>(h, "GET", `/api/tasks/${taskId}`);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`task projection did not reach the expected state; last=${JSON.stringify(last?.execution)}`);
}

/** Waits for a card to reach `column` (one transition is several writes). */
async function pollColumn(h: Harness, workspaceId: string, cardId: string, column: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  let last = "unknown";
  while (Date.now() < deadline) {
    const { cards } = await api<{ cards: Array<{ id: string; column: string }> }>(
      h,
      "GET",
      `/api/kanban/workspaces/${workspaceId}/cards`
    );
    last = cards.find((c) => c.id === cardId)?.column ?? "missing";
    if (last === column) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}

test("worktree mode runs in a git worktree and leaves the project tree untouched", async () => {
  const h = await makeHarness();
  try {
    const projectDir = join(h.dir, "project");
    initGitRepo(projectDir);
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: projectDir,
    });
    assert.equal(project.board?.workspaceType, "git");

    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "work in a worktree",
      agentId: "claude",
      executionMode: "worktree",
    });
    const { session } = await api<{ session: { id: string; cwd: string; status: string } }>(
      h,
      "POST",
      `/api/kanban/cards/${card.id}/start`,
      {}
    );
    assert.equal(session.status, "running");
    assert.ok(
      session.cwd.startsWith(join(h.dir, "kanban", "worktrees")),
      `session cwd should be a worktree path, got ${session.cwd}`
    );
    const inside = execFileSync("git", ["-C", session.cwd, "rev-parse", "--is-inside-work-tree"]).toString().trim();
    assert.equal(inside, "true");
    const sourceStatus = execFileSync("git", ["-C", projectDir, "status", "--porcelain"]).toString().trim();
    assert.equal(sourceStatus, "", "the source working tree must not be touched by the worktree task");

    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("a card whose folder vanished fails with the folder, not a spawn error", async () => {
  // Moving or deleting the project folder used to surface as `spawn <binary>
  // ENOENT` or "Agent exited with code 1", which sends the user to look at the
  // harness. The folder is what is missing, so that is what the error must name.
  const h = await makeHarness();
  try {
    const projectDir = join(h.dir, "vanishing");
    mkdirSync(projectDir);
    initGitRepo(projectDir);
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: projectDir,
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "the folder is about to go away",
      agentId: "claude",
    });
    rmSync(projectDir, { recursive: true, force: true });

    const res = await rawApi(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    assert.notEqual(res.status, 200, "starting in a folder that is gone must fail");
    assert.equal(res.data.code, "kanban-workspace-path-invalid", JSON.stringify(res.data));
    assert.match(String(res.data.error), /no longer exists/, "the message names the missing folder");
    assert.match(String(res.data.error), new RegExp(projectDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "and says which one");
  } finally {
    await h.cleanup();
  }
});

test("concurrent starts of one card spawn exactly one agent and one Task", async () => {
  // `startAttempt` reads `card.taskId`, and when there is none it creates a Task
  // and only later links them — read-modify-write across awaits. Five simultaneous
  // starts used to all observe `taskId === undefined` and each create a Task: one
  // card became five Tasks with five live agents. A double-click is enough; no
  // adversarial timing is needed. The second start must be refused (it is a
  // duplicate), not silently spawn a second process.
  const h = await makeHarness();
  try {
    const projectDir = join(h.dir, "project");
    initGitRepo(projectDir);
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: projectDir,
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "concurrent start probe",
      agentId: "claude",
    });

    const attempts = await Promise.all(
      Array.from({ length: 5 }, () => rawApi(h, "POST", `/api/kanban/cards/${card.id}/start`, {}))
    );
    // Starting an already-live card is a documented no-op that returns the live
    // session, so every response may be 200. What must never happen is a second
    // agent, a second session, a second Task or a second Run.
    const sessionIds = new Set(
      attempts.map((a) => (a.data as { session?: { id: string } }).session?.id).filter(Boolean)
    );
    assert.equal(sessionIds.size, 1, `every start must name the same session, got ${[...sessionIds].join(", ")}`);
    for (const a of attempts) {
      assert.equal(a.status, 200, `start returned ${a.status}: ${JSON.stringify(a.data)}`);
    }

    // One card is one Task, however many times start was called.
    const tasks = await api<Array<{ id: string }>>(h, "GET", "/api/tasks");
    assert.equal(tasks.length, 1, `one card must be one Task, got ${tasks.length}`);
    const runs = await api<Array<unknown>>(h, "GET", `/api/tasks/${tasks[0]!.id}/runs`);
    assert.equal(runs.length, 1, `and one Run, got ${runs.length}`);
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("a worktree card that resumes stays in its own worktree, not the board root", async () => {
  // Isolation is the whole point of worktree mode. The resume path used to record
  // the board root as the session's `cwd` and correct only a local variable, so
  // the *next* resume of that card ran the agent in the user's own working tree
  // and the worktree on disk became unreachable. This drives start → stop →
  // start (the resume) and asserts the second attempt is still in the worktree.
  const h = await makeHarness();
  try {
    const projectDir = join(h.dir, "resume-worktree");
    mkdirSync(projectDir);
    initGitRepo(projectDir);
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: projectDir,
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "resume me in a worktree",
      agentId: "claude",
      executionMode: "worktree",
    });

    const first = await api<{ session: { id: string; cwd: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    const worktree = first.session.cwd;
    assert.ok(worktree.startsWith(join(h.dir, "kanban", "worktrees")), `first cwd: ${worktree}`);

    // A harness session id makes the next start a *resume* of this session.
    const settings = readFileSync(join(h.dir, "kanban", "provisioning", first.session.id, "claude-settings.json"), "utf8");
    const hookToken = (settings.match(/x-kanban-hook-token: ([a-f0-9]+)/) ?? [])[1]!;
    await fetch(`${h.baseUrl}/kanban-hooks/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kanban-hook-token": hookToken },
      body: JSON.stringify({ sessionId: first.session.id, event: "to_review", nativeSessionId: "claude-wt-1" }),
    });

    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
    const parked = await api<{ session: { cwd: string } }>(h, "GET", `/api/kanban/cards/${card.id}/session`);
    assert.equal(parked.session.cwd, worktree, "a stopped worktree session still records its worktree");

    const resumed = await api<{ session: { id: string; cwd: string } }>(
      h,
      "POST",
      `/api/kanban/cards/${card.id}/start`,
      {}
    );
    assert.equal(resumed.session.id, first.session.id, "the resume reopens the same record");
    assert.equal(resumed.session.cwd, worktree, "the resume runs in its own worktree, not the board root");
    assert.notEqual(resumed.session.cwd, projectDir, "the board root is never the working directory of a worktree card");
    const inside = execFileSync("git", ["-C", resumed.session.cwd, "rev-parse", "--is-inside-work-tree"]).toString().trim();
    assert.equal(inside, "true");
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("Claude Stop hook moves the card to Review; typing moves it back to In Progress", async () => {
  const hookScript = [
    "#!/bin/sh",
    "printf 'HOOK_AGENT\\n'",
    'curl -sS -m 3 -X POST "$AGENTFABRIC_KANBAN_HOOK_URL" -H \'content-type: application/json\' -H "x-kanban-hook-token: $AGENTFABRIC_KANBAN_HOOK_TOKEN" -d "{\\"sessionId\\":\\"$AGENTFABRIC_KANBAN_SESSION_ID\\",\\"event\\":\\"to_review\\"}" >/dev/null 2>&1',
    "sleep 30",
    "",
  ].join("\n");
  const h = await makeHarness(hookScript);
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string; column: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "finish a turn", agentId: "claude" }
    );
    const { session } = await api<{ session: { id: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});

    // The generated Claude settings actually carry the Stop hook.
    const settings = readFileSync(
      join(h.dir, "kanban", "provisioning", session.id, "claude-settings.json"),
      "utf8"
    );
    assert.match(settings, /"Stop"/);
    assert.match(settings, /to_review/);

    const awaiting = await pollSession(h, card.id, (s) => s.status === "awaiting_review");
    assert.equal(awaiting.status, "awaiting_review");
    // The column move is a second write of the same transition.
    assert.equal(await pollColumn(h, project.id, card.id, "review"), "review");

    // The hook endpoint refuses a wrong/absent session token.
    const unauthorized = await fetch(`${h.baseUrl}/kanban-hooks/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: session.id, event: "to_review" }),
    });
    assert.equal(unauthorized.status, 403);

    // Typing into the still-live TUI is a new turn → back to In Progress.
    const ws = new WebSocket(`ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/${session.id}/terminal`, {
      headers: { Cookie: `af_token=${h.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    ws.send(Buffer.from("x", "utf8"));
    const running = await pollSession(h, card.id, (s) => s.status === "running");
    assert.equal(running.status, "running");
    // The status write and the column move are two writes of one transition:
    // the card is back in Progress once both have landed.
    const column = await pollColumn(h, project.id, card.id, "in_progress");
    assert.equal(column, "in_progress");
    ws.close();
  } finally {
    await h.cleanup();
  }
});

test("a Claude permission/AskUserQuestion dialog parks the card in Review", async () => {
  // Verified against Claude Code 2.1.302: a pending dialog emits
  // PreToolUse → PermissionRequest → (human answers) → PostToolUse → Stop.
  // Stop does not fire while the dialog waits, and AskUserQuestion sends no
  // Notification at all — PermissionRequest is the only hook that sees it.
  const hookScript = [
    "#!/bin/sh",
    "printf 'HOOK_AGENT\\n'",
    'curl -sS -m 3 -X POST "$AGENTFABRIC_KANBAN_HOOK_URL" -H \'content-type: application/json\' -H "x-kanban-hook-token: $AGENTFABRIC_KANBAN_HOOK_TOKEN" -d "{\\"sessionId\\":\\"$AGENTFABRIC_KANBAN_SESSION_ID\\",\\"event\\":\\"needs_attention\\"}" >/dev/null 2>&1',
    "sleep 30",
    "",
  ].join("\n");
  const h = await makeHarness(hookScript);
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string; column: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "ask me a question", agentId: "claude" }
    );
    const { session } = await api<{ session: { id: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});

    // The generated settings watch the dialog hook itself, not just the
    // permission_prompt notification.
    const settings = JSON.parse(
      readFileSync(join(h.dir, "kanban", "provisioning", session.id, "claude-settings.json"), "utf8")
    ) as { hooks: Record<string, unknown> };
    assert.ok(settings.hooks.PermissionRequest, "AskUserQuestion is only visible through PermissionRequest");
    assert.match(JSON.stringify(settings.hooks.PermissionRequest), /needs_attention/);
    assert.match(JSON.stringify(settings.hooks.Notification), /permission_prompt/);

    const waiting = await pollSession(h, card.id, (s) => s.status === "needs_attention");
    assert.equal(waiting.status, "needs_attention");
    assert.equal(
      await pollColumn(h, project.id, card.id, "review"),
      "review",
      "a pending question parks the card in Review: the next move is the user's"
    );
  } finally {
    await h.cleanup();
  }
});

test("two Direct cards can run in one project at the same time", async () => {
  const h = await makeHarness();
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const cards = [];
    for (const prompt of ["first", "second"]) {
      const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
        prompt,
        agentId: "claude",
      });
      cards.push(card);
    }
    const sessions = [];
    for (const card of cards) {
      const { session } = await api<{ session: { id: string; status: string } }>(
        h,
        "POST",
        `/api/kanban/cards/${card.id}/start`,
        {}
      );
      assert.equal(session.status, "running");
      sessions.push(session);
    }
    const { cards: boardCards } = await api<{ cards: Array<{ id: string; column: string }> }>(
      h,
      "GET",
      `/api/kanban/workspaces/${project.id}/cards`
    );
    for (const card of cards) {
      assert.equal(boardCards.find((entry) => entry.id === card.id)?.column, "in_progress");
    }
    for (const card of cards) await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("a clean exit (node-pty signal 0) moves the card to Review", async () => {
  const h = await makeHarness("#!/bin/sh\nprintf 'CLEAN_EXIT_AGENT\\n'\nexit 0\n");
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "finish cleanly",
      agentId: "claude",
    });
    await api(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    const settled = await pollSession(h, card.id, (s) => s.status === "awaiting_review");
    assert.equal(settled.status, "awaiting_review");
    // Session status and column are two writes of one transition: a single
    // GET right after the status lands can still catch the old column.
    const column = await pollColumn(h, project.id, card.id, "review");
    assert.equal(column, "review");
  } finally {
    await h.cleanup();
  }
});

/** Raw request helper: these tests assert on error statuses, so no throwing. */
async function rawApi(
  h: Harness,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${h.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${h.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

test("the project picker lists folders and flags Git repositories", async () => {
  const h = await makeHarness();
  try {
    const scanRoot = join(h.dir, "scan");
    mkdirSync(join(scanRoot, "plain"), { recursive: true });
    mkdirSync(join(scanRoot, "repo", ".git"), { recursive: true });
    mkdirSync(join(scanRoot, ".hidden"), { recursive: true });
    writeFileSync(join(scanRoot, "file.txt"), "not a folder");

    const { listing } = await api<{
      listing: {
        currentPath: string;
        parentPath: string | null;
        entries: Array<{ name: string; path: string; isGitRepository: boolean }>;
      };
    }>(h, "GET", `/api/kanban/fs?path=${encodeURIComponent(scanRoot)}`);

    assert.equal(listing.currentPath, scanRoot);
    assert.equal(listing.parentPath, h.dir);
    assert.deepEqual(
      listing.entries.map((entry) => entry.name),
      ["plain", "repo"]
    );
    assert.equal(listing.entries[0]?.isGitRepository, false);
    assert.equal(listing.entries[1]?.isGitRepository, true);
    assert.equal(listing.entries[1]?.path, join(scanRoot, "repo"));

    const missing = await rawApi(h, "GET", `/api/kanban/fs?path=${encodeURIComponent(join(scanRoot, "nope"))}`);
    assert.equal(missing.status, 400);
    assert.equal(missing.data.code, "kanban-path-invalid");
  } finally {
    await h.cleanup();
  }
});

test("a Backlog card's edit form round-trips through PATCH, and only while it is editable", async () => {
  const h = await makeHarness();
  try {
    const repo = join(h.dir, "edit-repo");
    mkdirSync(repo);
    initGitRepo(repo);
    const branch = execFileSync("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: repo,
    });
    const { card } = await api<{ card: { id: string; title: string; column: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "first draft of the task", agentId: "claude" }
    );
    assert.equal(card.column, "backlog");

    // The edit form seeds itself from the card, so every field it can change
    // must be on the card the list endpoint returns.
    const listed = await api<{ cards: Array<Record<string, unknown>> }>(
      h,
      "GET",
      `/api/kanban/workspaces/${project.id}/cards`
    );
    for (const key of ["prompt", "title", "agentId", "executionMode", "column"]) {
      assert.ok(key in listed.cards[0]!, `card JSON is missing ${key}`);
    }

    // A full save: prompt, title, agent, execution mode and base ref.
    const { card: edited } = await api<{ card: Record<string, any> }>(
      h,
      "PATCH",
      `/api/kanban/cards/${card.id}`,
      {
        prompt: "  the task, rewritten  ",
        title: "A clearer title",
        agentId: "claude",
        model: "",
        reasoningEffort: "",
        permissionModeId: "",
        executionMode: "worktree",
        baseRef: branch,
      }
    );
    assert.equal(edited.prompt, "  the task, rewritten  ");
    assert.equal(edited.title, "A clearer title");
    assert.equal(edited.executionMode, "worktree");
    assert.equal(edited.baseRef, branch);
    assert.equal(edited.model, undefined, "an empty model clears it");
    assert.equal(edited.column, "backlog");

    // Empty strings clear optional fields instead of storing "".
    const { card: cleared } = await api<{ card: Record<string, any> }>(
      h,
      "PATCH",
      `/api/kanban/cards/${card.id}`,
      { executionMode: "direct", baseRef: "" }
    );
    assert.equal(cleared.baseRef, undefined);
    assert.equal(cleared.executionMode, "direct");

    // A cleared title is not stored as an empty string: it is derived from the
    // prompt, exactly as creation derives it. Storing `""` produced a card whose
    // Task inherited the empty title (only `undefined` is defaulted when the Task
    // is created), so the sidebar and the task list showed a blank row while the
    // board's own display fallback hid it.
    const { card: untitled } = await api<{ card: Record<string, any> }>(
      h,
      "PATCH",
      `/api/kanban/cards/${card.id}`,
      { title: "" }
    );
    assert.equal(untitled.title, "the task, rewritten", "a cleared title is re-derived from the prompt");
    // …and a clear in the *same* save that changes the prompt derives from the
    // new one. The prompt is put back afterwards so the later assertions about a
    // started card being unchanged still compare against the same value.
    const { card: retitled } = await api<{ card: Record<string, any> }>(
      h,
      "PATCH",
      `/api/kanban/cards/${card.id}`,
      { title: "", prompt: "a different job" }
    );
    assert.equal(retitled.title, "a different job");
    await api(h, "PATCH", `/api/kanban/cards/${card.id}`, { prompt: "  the task, rewritten  " });

    // Failures are loud, not silently ignored.
    const emptyPrompt = await rawApi(h, "PATCH", `/api/kanban/cards/${card.id}`, { prompt: "   " });
    assert.equal(emptyPrompt.status, 409);
    assert.equal(emptyPrompt.data.code, "kanban-session-not-startable");
    const unknownAgent = await rawApi(h, "PATCH", `/api/kanban/cards/${card.id}`, { agentId: "nope" });
    assert.equal(unknownAgent.status, 400);
    assert.equal(unknownAgent.data.code, "kanban-agent-unknown");

    // A started card is no longer editable: the session owns what it ran on.
    await api(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
    const afterStart = await rawApi(h, "PATCH", `/api/kanban/cards/${card.id}`, {
      prompt: "rewrite after the agent ran",
    });
    assert.equal(afterStart.status, 409);
    const unchanged = await api<{ cards: Array<{ id: string; prompt: string }> }>(
      h,
      "GET",
      `/api/kanban/workspaces/${project.id}/cards`
    );
    assert.equal(unchanged.cards[0]?.prompt, "  the task, rewritten  ");
  } finally {
    await h.cleanup();
  }
});

test("a worktree card checks out its base ref, and an unknown ref fails loudly", async () => {
  const h = await makeHarness();
  try {
    const repo = join(h.dir, "base-ref-repo");
    mkdirSync(repo);
    initGitRepo(repo);
    const mainBranch = execFileSync("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "feature/base"]);
    writeFileSync(join(repo, "feature.txt"), "from the base ref\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "feature"]);
    execFileSync("git", ["-C", repo, "checkout", "-q", mainBranch]);

    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", { rootPath: repo });
    assert.equal(project.board?.workspaceType, "git");

    const { git } = await api<{ git: { currentBranch: string | null; branches: string[]; defaultBranch: string | null } }>(
      h,
      "GET",
      `/api/kanban/workspaces/${project.id}/git`
    );
    assert.deepEqual([...git.branches].sort(), ["feature/base", mainBranch].sort());
    assert.equal(git.currentBranch, mainBranch);

    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "start from the feature branch",
      agentId: "claude",
      executionMode: "worktree",
      baseRef: "feature/base",
    });
    const { session } = await api<{ session: { id: string; status: string; cwd: string } }>(
      h,
      "POST",
      `/api/kanban/cards/${card.id}/start`,
      {}
    );
    // The checkout is the base ref's tree, not the project HEAD.
    assert.ok(session.cwd.includes(join("kanban", "worktrees")));
    assert.ok(existsSync(join(session.cwd, "feature.txt")));
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});

    const { card: badCard } = await api<{ card: { id: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "bad ref", agentId: "claude", executionMode: "worktree", baseRef: "does-not-exist" }
    );
    const failed = await rawApi(h, "POST", `/api/kanban/cards/${badCard.id}/start`, {});
    assert.equal(failed.status, 404);
    assert.equal(failed.data.code, "base-ref-not-found");
    const latest = await api<{ session: { status: string; error: string } }>(
      h,
      "GET",
      `/api/kanban/cards/${badCard.id}/session`
    );
    assert.equal(latest.session.status, "failed");
    assert.match(latest.session.error, /does-not-exist/);
  } finally {
    await h.cleanup();
  }
});

test("moving a card to Done keeps the process when there is nothing to resume from", async () => {
  // Releasing is only safe when the conversation can be resumed. An agent that
  // never reported a harness session id (no hooks, e.g. Pi) would lose its only
  // copy of the conversation, so its process stays.
  const h = await makeHarness("#!/bin/sh\nprintf AGENT_UP\nsleep 60\n");
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "archive me",
      agentId: "claude",
    });
    await api(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    await api(h, "POST", `/api/kanban/cards/${card.id}/move`, { column: "trash" });
    const parked = await api<{ session: { status: string; nativeSessionId?: string } }>(
      h,
      "GET",
      `/api/kanban/cards/${card.id}/session`
    );
    assert.equal(parked.session.status, "running", "no resume id → keep the process rather than lose the conversation");
    assert.equal(parked.session.nativeSessionId, undefined);

    // Restoring the card still works, and the session is still the same one.
    await api(h, "POST", `/api/kanban/cards/${card.id}/move`, { column: "review" });
    const { session } = await api<{ session: { status: string } }>(h, "GET", `/api/kanban/cards/${card.id}/session`);
    assert.equal(session.status, "running");
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("Done releases the process and restoring relaunches with --resume", async () => {
  // The whole point of recording the harness session id: archive the card, give
  // the process back, and bring the conversation back on restore.
  const h = await makeHarness("#!/bin/sh\nprintf AGENT_UP\nsleep 60\n");
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "archive me",
      agentId: "claude",
    });
    const { session } = await api<{ session: { id: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});

    // A Claude hook records the harness session id.
    const settings = readFileSync(join(h.dir, "kanban", "provisioning", session.id, "claude-settings.json"), "utf8");
    const hookToken = (settings.match(/x-kanban-hook-token: ([a-f0-9]+)/) ?? [])[1];
    await fetch(`${h.baseUrl}/kanban-hooks/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kanban-hook-token": hookToken! },
      body: JSON.stringify({ sessionId: session.id, event: "to_review", nativeSessionId: "claude-session-abc" }),
    });

    // Archiving releases the process: nothing left running, id retained.
    await api(h, "POST", `/api/kanban/cards/${card.id}/move`, { column: "trash" });
    const parked = await api<{ session: { status: string; nativeSessionId?: string } }>(
      h,
      "GET",
      `/api/kanban/cards/${card.id}/session`
    );
    assert.equal(parked.session.status, "stopped");
    assert.equal(parked.session.nativeSessionId, "claude-session-abc");

    // Restoring and starting relaunches Claude with `--resume <id>`, and the
    // fake CLI records the argv it was given.
    await api(h, "POST", `/api/kanban/cards/${card.id}/move`, { column: "review" });
    const argvFile = join(h.dir, "argv.txt");
    writeFileSync(
      join(h.dir, "bin", "claude"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${argvFile}\nprintf RESUMED\\n\nsleep 60\n`
    );
    chmodSync(join(h.dir, "bin", "claude"), 0o755);
    await api(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !existsSync(argvFile)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const argv = readFileSync(argvFile, "utf8");
    assert.match(argv, /--resume/);
    assert.match(argv, /claude-session-abc/);
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("a hook-reported harness session id is recorded on the session", async () => {
  const h = await makeHarness();
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "record my id",
      agentId: "claude",
    });
    const { session } = await api<{ session: { id: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});

    // The generated Claude hook reads the harness payload off stdin; assert the
    // command carries the plumbing that forwards its session id.
    const settings = readFileSync(join(h.dir, "kanban", "provisioning", session.id, "claude-settings.json"), "utf8");
    assert.match(settings, /nativeSessionId/, "the hook must forward the harness session id");

    // The endpoint stores it when a hook supplies one.
    const token = readFileSync(join(h.dir, "token"), "utf8").trim();
    void token;
    const hookToken = (settings.match(/x-kanban-hook-token: ([a-f0-9]+)/) ?? [])[1];
    assert.ok(hookToken, "hook token must be embedded in the settings");
    const res = await fetch(`${h.baseUrl}/kanban-hooks/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kanban-hook-token": hookToken },
      body: JSON.stringify({ sessionId: session.id, event: "to_review", nativeSessionId: "claude-session-123" }),
    });
    assert.equal(res.status, 200);
    const stored = await api<{ session: { nativeSessionId?: string } }>(h, "GET", `/api/kanban/cards/${card.id}/session`);
    assert.equal(stored.session.nativeSessionId, "claude-session-123");
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("clearing Done deletes only trashed card records", async () => {
  const h = await makeHarness();
  try {
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card: kept } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "keep me",
      agentId: "claude",
    });
    const { card: trashed } = await api<{ card: { id: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "clear me", agentId: "claude" }
    );
    await api(h, "POST", `/api/kanban/cards/${trashed.id}/move`, { column: "trash" });

    const cleared = await api<{ deleted: number }>(h, "POST", `/api/kanban/workspaces/${project.id}/trash/clear`, {});
    assert.equal(cleared.deleted, 1);

    const { cards } = await api<{ cards: Array<{ id: string; column: string }> }>(
      h,
      "GET",
      `/api/kanban/workspaces/${project.id}/cards`
    );
    assert.deepEqual(cards.map((card) => card.id), [kept.id]);
    // The folder itself is untouched: clearing Done is a record operation.
    assert.ok(existsSync(join(h.dir, "project")));

    const again = await api<{ deleted: number }>(h, "POST", `/api/kanban/workspaces/${project.id}/trash/clear`, {});
    assert.equal(again.deleted, 0);
  } finally {
    await h.cleanup();
  }
});

test("the agent chat socket shares the terminal socket's auth and transport guards", async () => {
  const h = await makeHarness();
  try {
    // No token: the upgrade is rejected before any session logic runs.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/nope/agent`);
      ws.on("unexpected-response", (_req, res) => {
        res.resume();
        assert.equal(res.statusCode, 401);
        resolve();
      });
      ws.on("error", () => resolve());
      ws.on("open", () => {
        ws.close();
        assert.fail("unauthenticated agent socket opened");
      });
    });

    // A valid token still cannot open a chat on a session that does not exist.
    const unknown = await new Promise<string[]>((resolve) => {
      const seen: string[] = [];
      const ws = new WebSocket(
        `ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/does-not-exist/agent`,
        { headers: { authorization: `Bearer ${h.token}` } }
      );
      ws.on("message", (raw) => seen.push(raw.toString()));
      ws.on("close", () => resolve(seen));
      ws.on("error", () => resolve(seen));
    });
    const notFound = unknown.map((frame) => JSON.parse(frame)).find((frame) => frame.type === "agent_error");
    assert.equal(notFound?.code, "kanban-session-not-found");

    // A PTY session is a terminal, not a chat: the agent socket says so
    // instead of silently streaming nothing.
    const { workspace: project } = await api<{ workspace: { id: string } }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "stay alive",
      agentId: "claude",
    });
    const { session } = await api<{ session: { id: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    const frames = await new Promise<string[]>((resolve) => {
      const seen: string[] = [];
      const ws = new WebSocket(
        `ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/${session.id}/agent`,
        { headers: { authorization: `Bearer ${h.token}` } }
      );
      ws.on("message", (raw) => seen.push(raw.toString()));
      ws.on("close", () => resolve(seen));
      ws.on("error", () => resolve(seen));
    });
    const wrongTransport = frames.map((frame) => JSON.parse(frame)).find((frame) => frame.type === "agent_error");
    assert.equal(wrongTransport?.code, "kanban-session-not-agent");
  } finally {
    await h.cleanup();
  }
});

test("a malformed session id in a socket upgrade is rejected without taking the server down", async () => {
  const h = await makeHarness();
  try {
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${new URL(h.baseUrl).port}/api/kanban/sessions/%E0%A4%A/agent`,
        { headers: { authorization: `Bearer ${h.token}` } }
      );
      ws.on("unexpected-response", (_req, res) => {
        res.resume();
        assert.equal(res.statusCode, 400);
        resolve();
      });
      ws.on("error", () => resolve());
      ws.on("open", () => {
        ws.close();
        assert.fail("malformed session id opened a socket");
      });
    });
    // The upgrade listener ran inside the HTTP server; an exception there would
    // have exited the process, so a healthy answer proves it was contained.
    const health = await fetch(`${h.baseUrl}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await h.cleanup();
  }
});

/**
 * Starting a card creates a Task in the card's board workspace. This test
 * checks that
 *
 * - adding a folder creates a board workspace whose `path` is that folder;
 * - `start` produces one Task in the folder's external Workspace, plus one Run;
 * - rerunning the card adds a Run under the same Task;
 * - a failed session leaves the Run and `Task.execution` saying so, and the
 *   read path returns exactly what was written.
 */
test("a started card is a Task of its Workspace, with one Run per start", async () => {
  const h = await makeHarness();
  try {
    const projectDir = join(h.dir, "project");
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: projectDir,
    });

    // 2. The board project is a Workspace backed by the folder.
    assert.ok(project.board);
    assert.equal(project.path, projectDir);
    const { card } = await api<{ card: { id: string; workspaceId?: string } }>(
      h,
      "POST",
      `/api/kanban/workspaces/${project.id}/cards`,
      { prompt: "do the thing", agentId: "claude" }
    );
    // The card records the folder it works in at creation time.
    assert.ok(card.workspaceId);

    const started = await api<{ session: { id: string; runId: string }; card: { taskId?: string; runId?: string } }>(
      h,
      "POST",
      `/api/kanban/cards/${card.id}/start`,
      {}
    );
    // The session handle's id IS its Run's id.
    assert.equal(started.session.runId, started.session.id);
    assert.equal(started.card.runId, started.session.id);
    const taskId = started.card.taskId;
    assert.ok(taskId);

    // 3. The Task is visible through both task APIs.
    const allTasks = await api<Task[]>(h, "GET", "/api/tasks");
    assert.deepEqual(allTasks.map((task) => task.id), [taskId]);
    const task = await api<Task>(h, "GET", `/api/tasks/${taskId}`);
    assert.equal(task.title, "do the thing");
    // The folder is the card's external Workspace, and it is the folder.
    const workspaces = await api<Workspace[]>(h, "GET", "/api/workspaces");
    const workspace = workspaces.find((entry) => entry.id === task.workspaceId);
    assert.ok(workspace);
    assert.equal(workspace.path, projectDir);
    assert.equal(workspace.ownership, "external");
    // The projection is written at start, not derived on read.
    assert.equal(task.execution?.phase, "agent.running");
    assert.equal(task.execution?.agent?.status, "running");
    assert.equal((task.metadata as { board?: { cardId?: string } } | undefined)?.board?.cardId, card.id);
    assert.ok((task.metadata as { lastActivityAt?: string } | undefined)?.lastActivityAt);

    const firstRuns = await api<Run[]>(h, "GET", `/api/tasks/${taskId}/runs`);
    assert.deepEqual(firstRuns.map((run) => run.id), [started.session.id]);
    assert.equal(firstRuns[0]?.status, "running");
    assert.equal(firstRuns[0]?.purpose, "development");

    // 4. A restart is a second run of the same task, not a second task.
    await api(h, "POST", `/api/kanban/cards/${card.id}/start`, { restart: true });
    const tasksAfterRerun = await api<Task[]>(h, "GET", "/api/tasks");
    assert.equal(tasksAfterRerun.length, 1);
    const secondRuns = await api<Run[]>(h, "GET", `/api/tasks/${taskId}/runs`);
    assert.equal(secondRuns.length, firstRuns.length + 1);
    assert.equal(secondRuns.filter((run) => run.taskId === taskId).length, 2);
    // The attempt count follows the restarts instead of being pinned at 1: the
    // task page read "1 attempt" however many times a card was started.
    const afterRerun = await api<Task>(h, "GET", `/api/tasks/${taskId}`);
    assert.equal(afterRerun.execution?.agent?.attempts, 2, "a restart is the second attempt");
    assert.equal(afterRerun.execution?.agent?.runId, secondRuns[1]?.id, "execution names the newest run");
    await api(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
  } finally {
    await h.cleanup();
  }
});

test("a failed board session writes the failure into its Run and Task", async () => {
  // The agent kills itself: the session fails, and both the Run and the Task's
  // execution must say so. The read path returns the stored projection.
  const h = await makeHarness("#!/bin/sh\nprintf 'FAIL_AGENT\\n'\nexit 3\n");
  try {
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "fail on purpose",
      agentId: "claude",
    });
    const started = await api<{ card: { taskId?: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    const taskId = started.card.taskId;
    assert.ok(taskId);

    await pollSession(h, card.id, (session) => session.status === "failed");

    // The session status is written first; its Run and the Task projection
    // follow in the same transition. Poll the Task so this asserts the whole
    // projection instead of racing its second write.
    const task = await pollTask(h, taskId, (t) => t.execution?.status === "failed");
    assert.equal(task.execution?.phase, "failed");
    assert.equal(task.execution?.status, "failed");
    assert.equal(task.execution?.failure?.stage, "agent");
    // The code names what actually happened — the process exited non-zero —
    // instead of one generic bucket every distinct death used to share.
    assert.equal(task.execution?.failure?.code, "kanban-agent-exited");
    assert.equal(task.execution?.agent?.status, "failed");
    assert.ok(task.execution?.agent?.attempts === 1, "a first start is attempt 1");

    const runs = await api<Run[]>(h, "GET", `/api/tasks/${taskId}/runs`);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "failed");
    // A Run's terminal status and its phase agree. A failed run that kept
    // reporting `agent.running` was the last raw value a reader saw, so the Run
    // Inspector printed "Agent running" beside a "failed" badge.
    assert.equal(runs[0]?.phase, "failed");

    // Deleting the card sends the Task to the recycle bin, never a hard delete.
    await api(h, "DELETE", `/api/kanban/cards/${card.id}`);
    const liveTasks = await api<Task[]>(h, "GET", "/api/tasks");
    assert.deepEqual(liveTasks, []);
    const deletedTasks = await api<Task[]>(h, "GET", "/api/tasks?deleted=true");
    assert.deepEqual(deletedTasks.map((task) => task.id), [taskId]);
  } finally {
    await h.cleanup();
  }
});

test("cancelling a board card's task neither lies nor leaves the agent running", async () => {
  // A board card's Run is created `running` and its agent is a child process, so
  // it is never a supervisor run. `cancelTask` used to rewrite the Task to
  // `cancelled` + `agent-cancelled` anyway: nothing was stopped, the agent kept
  // writing, and the task page offered a retry for work still in flight.
  const h = await makeHarness();
  try {
    const { workspace: project } = await api<{ workspace: BoardProject }>(h, "POST", "/api/kanban/workspaces", {
      rootPath: join(h.dir, "project"),
    });
    const { card } = await api<{ card: { id: string } }>(h, "POST", `/api/kanban/workspaces/${project.id}/cards`, {
      prompt: "keep running",
      agentId: "claude",
    });
    const started = await api<{ card: { taskId?: string } }>(h, "POST", `/api/kanban/cards/${card.id}/start`, {});
    const taskId = started.card.taskId;
    assert.ok(taskId);
    await pollSession(h, card.id, (session) => session.status === "running");

    // Cancel through the task API must say where a board stop actually lives
    // rather than pretend to have cancelled it.
    const cursor = await fetch(`${h.baseUrl}/api/tasks/${taskId}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    const body = (await cursor.json()) as { code?: string; error?: string };
    assert.equal(cursor.status, 409, `a board card cannot be cancelled through the task API (${cursor.status})`);
    assert.equal(body.code, "task-not-cancellable");

    // …and the truth on disk is unchanged: the session and the task are still
    // running, with no invented failure.
    const session = (await api<{ session: { status: string } }>(
      h,
      "GET",
      `/api/kanban/cards/${card.id}/session`
    )).session;
    assert.equal(session.status, "running");
    const task = await api<Task>(h, "GET", `/api/tasks/${taskId}`);
    assert.notEqual(task.execution?.status, "cancelled");
    assert.equal(task.execution?.failure, undefined);

    // The real stop path does work, and it is the one the message names.
    const stopped = await api<{ session: { status: string } }>(h, "POST", `/api/kanban/cards/${card.id}/stop`, {});
    assert.equal(stopped.session.status, "stopped");
  } finally {
    await h.cleanup();
  }
});

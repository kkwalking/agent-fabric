import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { HandoffService, hostHarnessCatalog, Store, WorkspaceService } from "@agentfabric/core";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { createServer } from "./app.js";

const token = "a".repeat(64);
const modern = "2026-07-28";
const legacy = "2025-11-25";
const prefix = "io.modelcontextprotocol/";
const skillUri = "skill://delegate-to-fabric/SKILL.md";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function start(dataDir: string) {
  const handle = await createServer({ dataDir });
  const server = await new Promise<ReturnType<typeof handle.app.listen>>((resolve) => {
    const socket = handle.app.listen(0, "127.0.0.1", () => resolve(socket));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    admin: readFileSync(join(dataDir, "token"), "utf8").trim(),
    async close() {
      handle.shutdown();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

async function rpc(base: string, method: string, params: Record<string, unknown> = {}, options: {
  modern?: boolean; authorization?: string | null; headers?: Record<string, string>; path?: string;
  id?: number | string; capabilities?: Record<string, unknown>;
} = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(options.authorization === null ? {} : { Authorization: options.authorization ?? `Bearer ${token}` }),
    "MCP-Protocol-Version": options.modern ? modern : legacy,
  };
  if (options.modern) {
    headers["Mcp-Method"] = method;
    if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
    if (method === "resources/read") headers["Mcp-Name"] = String(params.uri);
    if (method.startsWith("tasks/")) headers["Mcp-Name"] = String(params.taskId);
    params = {
      ...params,
      _meta: {
        [prefix + "protocolVersion"]: modern,
        [prefix + "clientInfo"]: { name: "test", version: "1" },
        [prefix + "clientCapabilities"]: options.capabilities ?? {},
      },
    };
  }
  const response = await fetch(base + (options.path ?? "/mcp"), {
    method: "POST",
    headers: { ...headers, ...options.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: options.id ?? 1, method, params }),
  });
  return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? await response.json() : null };
}

test("delegates real adapter runs through HTTP to Codex, Claude Code and Pi fixtures", { timeout: 30_000 }, async () => {
  const fx = makeFixtures();
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-state"), FAKE_PI_SLEEP_MS: "600" });
  const dataDir = join(fx.dir, "fabric");
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const store = await Store.open(dataDir);
    const ws = new WorkspaceService(store);
    const visibleDir = join(fx.dir, "visible");
    const hiddenDir = join(fx.dir, "hidden");
    mkdirSync(visibleDir); mkdirSync(hiddenDir);
    const workspace = await ws.create({ type: "local", name: "Visible", path: visibleDir });
    const hidden = await ws.create({ type: "local", name: "Private", path: hiddenDir });
    const runtimes = hostHarnessCatalog().list();
    const options = runtimes.filter((r) => ["codex", "claude-code", "pi"].includes(r.kind));
    assert.equal(options.length, 3);

    server = await start(dataDir);
    assert.equal((await rpc(server.base, "tools/list")).status, 404);
    await server.close(); server = undefined;
    writeFileSync(join(dataDir, "mcp-delegation.json"), JSON.stringify({
      tokenSha256: sha256(token), workspaceIds: [workspace.id], harnesses: options.map((r) => r.id),
    }), { mode: 0o600 });
    server = await start(dataDir);
    assert.equal((await rpc(server.base, "tools/list", {}, { authorization: `Bearer ${server.admin}` })).status, 401);
    assert.equal((await rpc(server.base, "tools/list", {}, { authorization: "", headers: { Cookie: `af_token=${server.admin}` }, path: "/MCP" })).status, 401);
    assert.equal((await rpc(server.base, "tools/list", {}, { headers: { Origin: "https://example.invalid" } })).status, 403);
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(server!.base + "/mcp", { headers: { Host: "example.invalid" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHost, 403);
    assert.equal((await fetch(server.base + "/api/tasks", { headers: { Authorization: `Bearer ${token}` } })).status, 401);
    const init = await rpc(server.base, "initialize", { protocolVersion: legacy, capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.body.result.protocolVersion, legacy);
    assert.equal(init.body.result.capabilities.extensions, undefined);
    assert.equal((await rpc(server.base, "tools/list")).body.result.tools.length, 4);

    const discovery = await rpc(server.base, "server/discover", {}, { modern: true });
    assert.equal(discovery.status, 200);
    assert.deepEqual(discovery.body.result.capabilities.extensions[prefix + "skills"], {});
    assert.equal((await rpc(server.base, "tools/list", {}, { modern: true, headers: { "Mcp-Method": "ping" } })).body.error.code, -32020);
    const listed = (await rpc(server.base, "skills/list", {}, { modern: true })).body.result.skills[0];
    const loaded = (await rpc(server.base, "skills/get", { uri: skillUri }, { modern: true })).body.result.skill;
    assert.deepEqual(loaded, listed);
    const content = (await rpc(server.base, "resources/read", { uri: skillUri }, { modern: true })).body.result.contents[0].text;
    assert.equal(loaded.resources[0].digest, "sha256:" + sha256(content));
    assert.equal(loaded.resources[0].size, Buffer.byteLength(content));

    const call = async (name: string, args?: object, useModern = false) => {
      const res = await rpc(server!.base, "tools/call", { name, arguments: args }, { modern: useModern });
      assert.equal(res.status, 200);
      return res.body.result.structuredContent;
    };
    const inventory = await call("list_workspaces");
    assert.deepEqual(inventory.workspaces, [{ id: workspace.id, name: "Visible" }]);
    assert.deepEqual(inventory.harnesses.map((r: { kind: string }) => r.kind).sort(), ["claude-code", "codex", "pi"]);
    const baseArgs = { workspaceId: workspace.id, harness: options[0].id, requestId: "test", goal: "Summarize a fixture." };
    assert.equal((await call("submit_task", { ...baseArgs, workspaceId: hidden.id })).code, "workspace-not-allowed");
    assert.equal((await call("submit_task", { ...baseArgs, cwd: "/tmp" })).code, "invalid-arguments");
    assert.equal((await call("submit_task", { ...baseArgs, harness: runtimes.find((r) => r.kind === "opencode")!.id })).code, "runtime-not-allowed");
    assert.equal((await call("get_task", { runId: "missing" })).code, "run-not-found");

    const settled = async (runId: string) => {
      for (let i = 0; i < 160; i++) {
        const result = await call("get_task", { runId });
        if (!["pending", "starting", "running"].includes(result.status)) return result;
        await delay(50);
      }
      assert.fail("Run did not reach a terminal state");
    };
    const adminGet = async (path: string) => {
      const response = await fetch(server!.base + path, { headers: { Authorization: `Bearer ${server!.admin}` } });
      assert.equal(response.status, 200);
      return response.json();
    };
    const accepted = [];
    for (const runtime of options) {
      const args = { ...baseArgs, requestId: runtime.kind, harness: runtime.id, ...(runtime.kind === "pi" ? { harnessModel: "local/pi-fixture-model" } : {}) };
      const [first, retry] = await Promise.all([call("submit_task", args, true), call("submit_task", args)]);
      assert.ok(first.runId, JSON.stringify(first));
      assert.equal(first.runId, retry.runId);
      assert.equal((await call("submit_task", { ...args, goal: "Different" })).code, "request-id-conflict");
      if (runtime.kind === "pi") assert.equal((await call("submit_task", { ...args, harnessModel: "other/model" })).code, "request-id-conflict");
      const done = await settled(first.runId);
      assert.equal(done.status, "completed", JSON.stringify(await adminGet(`/api/runs/${first.runId}`)));
      assert.match(done.answer, runtime.kind === "pi" ? /^pi fresh session/ : /^(codex|claude) ok:/);
      const runs = await adminGet(`/api/tasks/${first.taskId}/runs`);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].continuity, "new");
      assert.equal(runs[0].harness, runtime.id);
      accepted.push({ args, runId: first.runId });
    }

    const pi = options.find((r) => r.kind === "pi")!;
    const pending = await call("submit_task", { ...baseArgs, requestId: "cancel-me", harness: pi.id });
    assert.ok(pending.runId);
    assert.equal((await call("cancel_task", { runId: pending.runId })).cancellationRequested, true);
    assert.equal((await settled(pending.runId)).status, "cancelled");
    await server.close(); server = await start(dataDir);
    for (const { args, runId } of accepted) {
      const retry = await call("submit_task", args);
      assert.equal(retry.runId, runId);
      assert.equal(retry.status, "completed");
    }
  } finally {
    await server?.close();
    restore();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("agent endpoint dispatches one goal per task and rejects collaboration, options and other runtimes", { timeout: 40_000 }, async () => {
  const fx = makeFixtures();
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-state"), FAKE_PI_SLEEP_MS: "600" });
  const dataDir = join(fx.dir, "fabric");
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    mkdirSync(join(fx.dir, "visible"));
    const store = await Store.open(dataDir);
    const workspace = await new WorkspaceService(store).create({ type: "local", name: "Visible", path: join(fx.dir, "visible") });
    const runtimes = hostHarnessCatalog().list().filter((r) => r.enabled);
    const allowed = runtimes.filter((r) => ["codex", "claude-code", "pi"].includes(r.kind));
    assert.equal(allowed.length, 3);
    writeFileSync(join(dataDir, "mcp-delegation.json"), JSON.stringify({
      tokenSha256: sha256(token), workspaceIds: [workspace.id], harnesses: allowed.map((r) => r.id),
      sessionWorkspaceIds: [workspace.id],
    }), { mode: 0o600 });
    server = await start(dataDir);
    const agentPath = "/mcp/agent";
    const rpcAgent = (method: string, params: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
      rpc(server!.base, method, params, { path: agentPath, ...options });
    const callAgent = async (name: string, args?: object) => {
      const response = await rpcAgent("tools/call", callParams(name, args ?? {}), { modern: true });
      assert.equal(response.status, 200);
      return response.body.result;
    };

    assert.equal((await rpcAgent("tools/list", {}, { authorization: null })).status, 401);
    assert.equal((await rpcAgent("tools/list", {}, { headers: { Origin: "https://example.invalid" } })).status, 403);
    const tools = (await rpcAgent("tools/list", {}, { modern: true })).body.result.tools;
    assert.deepEqual(tools.map((tool: { name: string }) => tool.name), ["list_workspaces", "submit_task", "get_task"]);
    assert.equal(tools[1].inputSchema.properties.harnessModel, undefined);
    assert.deepEqual((await rpcAgent("tools/call", callParams("cancel_task", { runId: "x" }))).body.error.code, -32602);
    for (const name of ["continue_session", "list_sessions", "generate_handoff", "list_handoffs", "get_handoff"]) {
      assert.equal((await rpcAgent("tools/call", callParams(name, {}))).body.error.code, -32602, name);
    }
    const plainResources = await rpcAgent("resources/list", {}, { modern: true });
    assert.deepEqual(plainResources.body.result.resources.map((entry: { uri: string }) => entry.uri), [skillUri]);

    const discovery = (await rpcAgent("server/discover", {}, { modern: true })).body.result;
    assert.deepEqual(discovery.capabilities.extensions, { [prefix + "skills"]: {} });
    const skillCaps = { extensions: { [prefix + "skills"]: {} } };
    const listedSkill = (await rpcAgent("skills/list", {}, { modern: true, capabilities: skillCaps })).body.result.skills[0];
    assert.equal(listedSkill.uri, skillUri);
    const readSkill = await rpcAgent("resources/read", { uri: skillUri }, { modern: true, capabilities: skillCaps });
    assert.match(readSkill.body.result.contents[0].text, /\/mcp\/agent/);

    const inventory = (await callAgent("list_workspaces")).structuredContent;
    assert.deepEqual(inventory.workspaces, [{ id: workspace.id, name: "Visible" }]);
    assert.deepEqual(inventory.sessionWorkspaceIds, [workspace.id]);
    assert.deepEqual(inventory.harnesses.map((r: { kind: string }) => r.kind).sort(), ["claude-code", "codex", "pi"]);

    const base = { workspaceId: workspace.id, harness: allowed[0].id, requestId: "agent-1", goal: "Summarize the fixture." };
    assert.equal((await callAgent("submit_task", { ...base, harnessModel: "any/model" })).structuredContent.code, "invalid-arguments");
    assert.equal((await callAgent("submit_task", { ...base, cwd: "/tmp" })).structuredContent.code, "invalid-arguments");
    const other = runtimes.find((r) => r.kind !== "codex" && !allowed.some((a) => a.id === r.id));
    if (other) assert.equal((await callAgent("submit_task", { ...base, harness: other.id })).structuredContent.code, "runtime-not-allowed");

    const settled = async (runId: string) => {
      for (let i = 0; i < 200; i++) {
        const result = (await callAgent("get_task", { runId })).structuredContent;
        if (!["pending", "starting", "running"].includes(result.status)) return result;
        await delay(50);
      }
      assert.fail("Run did not reach a terminal state");
    };
    for (const runtime of allowed) {
      const args = { ...base, requestId: "agent-" + runtime.kind, harness: runtime.id };
      const [first, retry] = await Promise.all([callAgent("submit_task", args), callAgent("submit_task", args)]);
      assert.ok(first.structuredContent.runId, JSON.stringify(first));
      assert.equal(first.structuredContent.runId, retry.structuredContent.runId);
      assert.equal((await callAgent("submit_task", { ...args, goal: "Different" })).structuredContent.code, "request-id-conflict");
      const done = await settled(first.structuredContent.runId);
      assert.equal(done.status, "completed", JSON.stringify(done));
      assert.match(done.answer, runtime.kind === "pi" ? /^pi fresh session/ : /^(codex|claude) ok:/);
    }
    await server.close(); server = undefined;
    server = await start(dataDir);
    const replay = (await rpc(server.base, "tools/call", callParams("get_task", { runId: "run_mcp_missing" }), { path: agentPath })).body.result;
    assert.equal(replay.structuredContent.code, "run-not-found");
  } finally {
    await server?.close();
    restore();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});



const tasksCaps = { extensions: { [prefix + "tasks"]: {} } };
const formCaps = { elicitation: { form: {} } };
const bothCaps = { ...tasksCaps, ...formCaps };
const filesCaps = { extensions: { [prefix + "files"]: { upload: {} } } };
const modernCaps = (capabilities: Record<string, unknown> = {}) => ({ modern: true, capabilities });
const callParams = (name: string, args: object) => ({ name, arguments: args });

async function delegationFixture(options: Record<string, unknown> = {}) {
  const fx = makeFixtures();
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-state"), FAKE_PI_SLEEP_MS: "900" });
  const dataDir = join(fx.dir, "fabric");
  const wsDir = join(fx.dir, "workspaces");
  mkdirSync(wsDir);
  const store = await Store.open(dataDir);
  const service = new WorkspaceService(store);
  const workspace = await service.create({ type: "local", name: "Visible", path: wsDir });
  const privateDir = join(fx.dir, "private"); mkdirSync(privateDir);
  const hidden = await service.create({ type: "local", name: "Private", path: privateDir });
  const runtime = hostHarnessCatalog().list().find((r) => r.kind === "pi")!;
  const writeConfig = (overrides: Record<string, unknown> = {}) => writeFileSync(join(dataDir, "mcp-delegation.json"), JSON.stringify({
    tokenSha256: sha256(token), workspaceIds: [workspace.id], harnesses: [runtime.id], ...options, ...overrides,
  }), { mode: 0o600 });
  writeConfig();
  return {
    workspace, hidden, runtime, fx, dataDir, writeConfig,
    args: { workspaceId: workspace.id, harness: runtime.id, requestId: "request-1", goal: "Summarize the temporary fixture." },
    clean() { restore(); rmSync(fx.dir, { recursive: true, force: true }); },
  };
}

function skillFile(root: string, name: string, text: string | Buffer = `---\nname: ${name}\ndescription: Document a fixture\n---\n# Fixture\n`) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), text);
}

test("custom Skills use one authenticated manifest and legacy fallback without serving siblings", async () => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = join(f.fx.dir, "skills");
    const outside = join(f.fx.dir, "outside");
    const alpha = "﻿---\r\nname: alpha\r\ndescription: >-\r\n  Explain café\r\n  fixtures.\r\nmetadata: { author: Alice }\r\nextra: [one, 2]\r\n---\r\n# Café\r\n";
    skillFile(root, "alpha", alpha);
    skillFile(root, "zeta");
    skillFile(outside, "hidden");
    symlinkSync(join(outside, "hidden"), join(root, "hidden"), "dir");
    writeFileSync(join(root, "alpha", "secret.txt"), "NEVER_PUBLISH");
    skillFile(join(root, "alpha"), "nested");
    server = await start(f.dataDir);
    assert.deepEqual((await rpc(server.base, "skills/list", {}, { modern: true })).body.result.skills.map((s: { uri: string }) => s.uri), [skillUri]);
    await server.close(); server = undefined;
    f.writeConfig({ skillsDir: root });
    server = await start(f.dataDir);
    const { base } = server;
    const alphaUri = "skill://alpha/SKILL.md";
    const zetaUri = "skill://zeta/SKILL.md";
    const list = await rpc(base, "skills/list", {}, { modern: true });
    assert.deepEqual(list.body.result.skills.map((s: { uri: string }) => s.uri), [skillUri, alphaUri, zetaUri]);
    assert.ok(!JSON.stringify(list.body).includes(f.fx.dir));
    assert.deepEqual(list.body.result.skills[1].frontmatter, { name: "alpha", description: "Explain café fixtures.", metadata: { author: "Alice" }, extra: ["one", 2] });
    assert.equal((await rpc(base, "skills/list", {}, { modern: true, authorization: "" })).status, 401);
    assert.equal((await rpc(base, "skills/get", { uri: alphaUri }, { modern: true, authorization: `Bearer ${server.admin}` })).status, 401);
    assert.equal((await rpc(base, "resources/read", { uri: alphaUri }, { authorization: "" })).status, 401);
    assert.equal((await rpc(base, "skills/list")).body.error.code, -32601);
    assert.deepEqual((await rpc(base, "resources/list")).body.result.resources.map((s: { uri: string }) => s.uri), [skillUri, alphaUri, zetaUri]);
    for (const [index, uri] of [[1, alphaUri], [2, zetaUri]] as const) {
      const got = await rpc(base, "skills/get", { uri }, { modern: true });
      assert.deepEqual(got.body.result.skill, list.body.result.skills[index]);
      const modernRead = await rpc(base, "resources/read", { uri }, { modern: true });
      const legacyRead = await rpc(base, "resources/read", { uri });
      assert.deepEqual(modernRead.body.result.contents, legacyRead.body.result.contents);
      const text = legacyRead.body.result.contents[0].text;
      assert.equal(got.body.result.skill.resources[0].digest, "sha256:" + sha256(text));
      assert.equal(got.body.result.skill.resources[0].size, Buffer.byteLength(text));
      assert.equal(got.body.result.skill.resources.length, 1);
      if (uri === alphaUri) assert.equal(text, alpha);
    }
    for (const uri of ["skill://hidden/SKILL.md", "skill://alpha/nested/SKILL.md", "skill://alpha/../zeta/SKILL.md", "skill://alpha/%53KILL.md", "skill://alpha/secret.txt", `file://${outside}/hidden/SKILL.md`]) {
      for (const method of ["skills/get", "resources/read"]) assert.equal((await rpc(base, method, { uri }, { modern: true })).body.error.code, -32602);
    }
    rmSync(join(root, "zeta", "SKILL.md"));
    symlinkSync(join(outside, "hidden", "SKILL.md"), join(root, "zeta", "SKILL.md"));
    assert.match((await rpc(base, "resources/read", { uri: zetaUri })).body.result.contents[0].text, /^---\nname: zeta/);
  } finally { await server?.close(); f.clean(); }
});

test("malformed, reserved, linked and oversized Skill configurations fail closed", async () => {
  const f = await delegationFixture();
  try {
    const root = join(f.fx.dir, "skills");
    const outside = join(f.fx.dir, "outside");
    skillFile(outside, "outside-skill");
    const invalid = async (pattern: RegExp) => assert.rejects(createServer({ dataDir: f.dataDir }), (error: unknown) => {
      assert.equal((error as NodeJS.ErrnoException).code, "mcp-skills-config-invalid");
      assert.match((error as Error).message, pattern);
      assert.ok(!(error as Error).message.includes(f.fx.dir));
      return true;
    });
    f.writeConfig({ skillsDir: "relative" }); await invalid(/absolute directory/);
    f.writeConfig({ skillsDir: root }); await invalid(/could not read/);
    symlinkSync(outside, root, "dir"); await invalid(/symlink/); rmSync(root);
    skillFile(root, "delegate-to-fabric"); await invalid(/reserved/); rmSync(root, { recursive: true });
    skillFile(root, "bad--name"); await invalid(/invalid Skill directory name/); rmSync(root, { recursive: true });
    skillFile(root, "bad", "---\nname: wrong\ndescription: yes\n---\n"); await invalid(/frontmatter/);
    skillFile(root, "bad", "---\nname: bad\nname: bad\ndescription: text\n---\n"); await invalid(/valid JSON-compatible YAML/);
    skillFile(root, "bad", Buffer.from([0xfe])); await invalid(/UTF-8/);
    skillFile(root, "bad", "x".repeat(128 * 1024 + 1)); await invalid(/128 KiB/);
    const leaf = join(root, "bad", "SKILL.md"); rmSync(leaf);
    symlinkSync(join(outside, "outside-skill", "SKILL.md"), leaf); await invalid(/no symlinks/); rmSync(leaf);
    linkSync(join(outside, "outside-skill", "SKILL.md"), leaf); await invalid(/hard links/); rmSync(root, { recursive: true });
    for (let i = 0; i < 65; i++) skillFile(root, `skill-${i}`);
    await invalid(/more than 64/); rmSync(root, { recursive: true }); mkdirSync(root);
    for (let i = 0; i < 257; i++) writeFileSync(join(root, `ignored-${i}`), "");
    await invalid(/more than 256/);
  } finally { f.clean(); }
});

async function settledTask(base: string, taskId: string, capabilities = tasksCaps) {
  for (let i = 0; i < 100; i++) {
    const value = (await rpc(base, "tasks/get", { taskId }, modernCaps(capabilities))).body;
    assert.equal(value.error, undefined, JSON.stringify(value));
    if (["completed", "cancelled"].includes(value.result.status)) return value.result;
    await delay(50);
  }
  return assert.fail("MCP task did not reach a terminal state");
}

test("MCP Tasks require per-request negotiation, persist results, and share legacy idempotency", { timeout: 20_000 }, async () => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f.dataDir);
    const base = server.base;
    const discover = await rpc(base, "server/discover", {}, { modern: true });
    assert.deepEqual(discover.body.result.capabilities.extensions[prefix + "tasks"], {});
    assert.ok(!Object.hasOwn(discover.body.result.capabilities.extensions, prefix + "files"));
    const params = callParams("submit_task", f.args);
    const [a, b, old] = await Promise.all([
      rpc(base, "tools/call", params, modernCaps(tasksCaps)), rpc(base, "tools/call", params, modernCaps(tasksCaps)), rpc(base, "tools/call", params),
    ]);
    assert.equal(a.body.result.resultType, "task");
    const taskId = a.body.result.taskId;
    assert.equal(b.body.result.taskId, taskId);
    assert.equal(old.body.result.resultType, undefined);
    assert.ok(old.body.result.structuredContent.runId);
    assert.equal((await rpc(base, "tasks/get", { taskId }, { modern: true })).body.error.code, -32021);
    assert.equal((await rpc(base, "tasks/get", { taskId })).body.error.code, -32601);
    assert.equal((await rpc(base, "tasks/get", { taskId }, { ...modernCaps(tasksCaps), headers: { "Mcp-Name": "wrong" } })).body.error.code, -32020);
    assert.equal((await rpc(base, "tasks/get", { taskId }, { ...modernCaps(tasksCaps), authorization: "" })).status, 401);
    assert.equal((await rpc(base, "tasks/get", { taskId: "0".repeat(64) }, modernCaps(tasksCaps))).body.error.code, -32602);
    assert.equal((await rpc(base, "tools/call", callParams("submit_task", { ...f.args, workspaceId: f.hidden.id }), modernCaps(tasksCaps))).body.result.structuredContent.code, "workspace-not-allowed");
    assert.equal((await rpc(base, "tools/call", callParams("submit_task", { ...f.args, goal: "Changed" }), modernCaps(tasksCaps))).body.result.structuredContent.code, "request-id-conflict");
    const done = await settledTask(base, taskId);
    assert.equal(done.status, "completed");
    assert.equal(done.result.structuredContent.runId, old.body.result.structuredContent.runId);
    assert.match(done.result.structuredContent.answer, /^pi fresh session/);
    const runs = await fetch(base + `/api/tasks/${old.body.result.structuredContent.taskId}/runs`, { headers: { Authorization: `Bearer ${server.admin}` } });
    assert.equal((await runs.json() as unknown[]).length, 1);
    const cancelling = await rpc(base, "tools/call", callParams("submit_task", { ...f.args, requestId: "cancel-running" }), modernCaps(tasksCaps));
    const toCancel = cancelling.body.result.taskId;
    assert.deepEqual((await rpc(base, "tasks/cancel", { taskId: toCancel }, modernCaps(tasksCaps))).body.result, { resultType: "complete" });
    assert.equal((await settledTask(base, toCancel)).status, "cancelled");
    await server.close(); server = undefined;
    server = await start(f.dataDir);
    assert.deepEqual((await rpc(server.base, "tasks/get", { taskId }, modernCaps(tasksCaps))).body.result, done);
    await server.close(); server = undefined;
    const replacement = "b".repeat(64);
    f.writeConfig({ tokenSha256: sha256(replacement) }); server = await start(f.dataDir);
    assert.equal((await rpc(server.base, "tasks/get", { taskId }, { ...modernCaps(tasksCaps), authorization: `Bearer ${replacement}` })).body.error.code, -32602);
    await server.close(); server = undefined;
    f.writeConfig({ workspaceIds: [f.hidden.id] }); server = await start(f.dataDir);
    assert.equal((await rpc(server.base, "tasks/get", { taskId }, modernCaps(tasksCaps))).body.error.code, -32602);
  } finally { await server?.close(); f.clean(); }
});

test("Elicitation checks exact approval on both MRTR and durable tasks/update", { timeout: 20_000 }, async () => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f.dataDir);
    const tool = "submit_confirmed_task";
    const call = (requestId: string, opts = modernCaps(formCaps), extra: object = {}, id = 1) =>
      rpc(server!.base, "tools/call", { ...callParams(tool, { ...f.args, requestId }), ...extra }, { ...opts, id });
    const adminCount = async () => {
      const res = await fetch(server!.base + "/api/tasks", { headers: { Authorization: `Bearer ${server!.admin}` } });
      return (await res.json() as unknown[]).length;
    };
    assert.equal((await call("no-cap", modernCaps())).body.error.code, -32021);
    assert.equal((await call("old", { modern: false, capabilities: {} })).body.error.code, -32602);
    assert.equal((await call("url-only", modernCaps({ elicitation: { url: {} } }))).body.error.code, -32021);
    const first = (await call("mrtr")).body.result;
    assert.equal(first.resultType, "input_required");
    const [key] = Object.keys(first.inputRequests);
    assert.equal(first.inputRequests[key].method, "elicitation/create");
    assert.equal(first.inputRequests[key].params.requestedSchema.properties.confirmed.type, "boolean");
    const accept = { requestState: first.requestState, inputResponses: { [key]: { action: "accept", content: { confirmed: true } } } };
    assert.equal((await call("mrtr", modernCaps(formCaps), accept)).body.error.code, -32602);
    assert.equal((await call("tampered", modernCaps(formCaps), accept, 2)).body.error.code, -32602);
    assert.equal((await call("mrtr", modernCaps(formCaps), { ...accept, requestState: "0".repeat(64) }, 2)).body.error.code, -32602);
    assert.equal(await adminCount(), 0);
    const accepted = await Promise.all([call("mrtr", modernCaps(formCaps), accept, 2), call("mrtr", modernCaps(formCaps), accept, 3)]);
    assert.equal(accepted.filter((r) => r.body.result?.structuredContent.runId).length, 1);
    assert.equal(accepted.filter((r) => r.body.error?.code === -32602).length, 1);
    const mrtrRunId = accepted.find((r) => r.body.result)?.body.result.structuredContent.runId;
    for (const action of ["decline", "cancel"]) {
      const issued = (await call(`mrtr-${action}`)).body.result;
      const response = { requestState: issued.requestState, inputResponses: { [Object.keys(issued.inputRequests)[0]]: { action } } };
      const declined = await call(`mrtr-${action}`, modernCaps(formCaps), response, 2);
      assert.equal(declined.body.result.isError, true);
      assert.equal((await call(`mrtr-${action}`, modernCaps(formCaps), response, 3)).body.error.code, -32602);
    }
    assert.equal(await adminCount(), 1);
    for (let i = 0; i < 100; i++) {
      const status = (await rpc(server.base, "tools/call", callParams("get_task", { runId: mrtrRunId }))).body.result.structuredContent.status;
      if (status === "completed") break;
      if (i === 99) assert.fail("MRTR run did not finish");
      await delay(50);
    }
    const task = async (requestId: string) => (await call(requestId, modernCaps(bothCaps))).body.result.taskId;
    const requestInput = async (taskId: string) => (await rpc(server!.base, "tasks/get", { taskId }, modernCaps(bothCaps))).body.result;
    const taskId = await task("durable");
    const waiting = await requestInput(taskId);
    assert.equal(waiting.status, "input_required");
    const [waitingKey] = Object.keys(waiting.inputRequests);
    await server.close(); server = undefined;
    server = await start(f.dataDir);
    assert.deepEqual(await requestInput(taskId), waiting);
    const update = (taskId: string, inputResponses: object, caps: Record<string, unknown> = bothCaps) =>
      rpc(server!.base, "tasks/update", { taskId, inputResponses }, modernCaps(caps));
    const answer = { [waitingKey]: { action: "accept", content: { confirmed: true } } };
    assert.equal((await update(taskId, answer, { ...tasksCaps, elicitation: { url: {} } })).body.error.code, -32021);
    await update(taskId, { other: { action: "accept", content: { confirmed: true } } });
    assert.equal((await requestInput(taskId)).status, "input_required");
    assert.equal((await update(taskId, { [waitingKey]: { action: "accept", content: { confirmed: true, workspaceId: f.hidden.id } } })).body.error.code, -32602);
    await Promise.all([update(taskId, answer), update(taskId, answer)]);
    assert.equal((await settledTask(server.base, taskId)).status, "completed");
    const cancelled = await task("cancel-before-run");
    const cancelledKey = Object.keys((await requestInput(cancelled)).inputRequests)[0];
    await rpc(server.base, "tasks/cancel", { taskId: cancelled }, modernCaps(tasksCaps));
    await update(cancelled, { [cancelledKey]: { action: "accept", content: { confirmed: true } } });
    assert.equal((await requestInput(cancelled)).status, "cancelled");
    const decline = await task("decline-task");
    await update(decline, { [Object.keys((await requestInput(decline)).inputRequests)[0]]: { action: "decline" } });
    assert.equal((await requestInput(decline)).result.structuredContent.code, "confirmation-declined");
    assert.equal(await adminCount(), 2);
  } finally { await server?.close(); f.clean(); }
});

test("Uploads validate negotiated metadata, raw PUT and one-time attachment publication", async (t) => {
  const f = await delegationFixture({ fileUploads: true });
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f.dataDir);
    const { base, admin } = server;
    const files = (await rpc(base, "server/discover", {}, { modern: true })).body.result.capabilities.extensions[prefix + "files"];
    assert.deepEqual(files, { upload: {} });
    assert.equal((await rpc(base, "tools/list")).body.result.tools.length, 4);
    assert.equal((await rpc(base, "tools/list", {}, { modern: true })).body.result.tools.length, 4);
    const tool = (await rpc(base, "tools/list", {}, modernCaps(filesCaps))).body.result.tools.find((x: { name: string }) => x.name === "stage_attachment");
    assert.equal(tool.inputSchema.properties.file["x-mcp-file"].maxSize, 1048576);
    const bytes = Buffer.from([0, 255, 8, 16, 32]);
    const digest = { algorithm: "sha-256", value: createHash("sha256").update(bytes).digest("base64url") };
    const args = { workspaceId: f.workspace.id, file: { id: "one", name: "fixture.bin", mimeType: "application/octet-stream", size: bytes.length, digest } };
    const call = (arguments_: object = args, extra: object = {}, id = 1, opts = modernCaps(filesCaps)) =>
      rpc(base, "tools/call", { ...callParams("stage_attachment", arguments_), ...extra }, { ...opts, id });
    assert.equal((await call(args, {}, 1, modernCaps())).body.error.code, -32021);
    assert.equal((await call({ ...args, workspaceId: f.hidden.id })).body.result.structuredContent.code, "workspace-not-allowed");
    for (const file of [{ ...args.file, name: "../outside" }, { ...args.file, size: 1048577 }, { ...args.file, data: "AA==" }]) {
      assert.equal((await call({ ...args, file })).body.result.isError, true);
    }
    const issued = (await call()).body.result;
    assert.equal(issued.resultType, "upload_required");
    const [target] = issued.uploads;
    assert.equal(target.credentials, "include");
    assert.match(target.path, /^\/uploads\/[0-9a-f]{64}$/);
    const put = (body: Buffer, auth = `Bearer ${token}`, path = target.path, headers = {}) => fetch(base + "/mcp" + path, {
      method: "PUT", headers: { Authorization: auth, ...target.headers, ...headers }, body: new Uint8Array(body),
    });
    const extra = { requestState: issued.requestState };
    assert.equal((await call(args, extra, 2)).body.result.structuredContent.code, "upload-not-ready");
    assert.equal((await put(bytes, `Bearer ${admin}`)).status, 401);
    assert.equal((await put(bytes, `Bearer ${token}`, target.path, { Origin: "https://example.invalid" })).status, 403);
    assert.equal((await put(bytes, `Bearer ${token}`, target.path + "%2f..%2fother")).status, 404);
    assert.equal((await put(bytes.subarray(0, 3))).status, 400);
    assert.equal((await put(Buffer.alloc(bytes.length))).status, 422);
    assert.deepEqual((await Promise.all([put(bytes), put(bytes)])).map((r) => r.status).sort(), [204, 409]);
    assert.equal((await call(args, extra, 1)).body.error.code, -32602);
    assert.equal((await call({ ...args, file: { ...args.file, id: "different" } }, extra, 2)).body.error.code, -32602);
    const retried = await Promise.all([call(args, extra, 2), call(args, extra, 3)]);
    assert.equal(retried.filter((r) => r.body.error?.code === -32602).length, 1);
    const receipt = retried.find((r) => r.body.result)?.body.result.structuredContent;
    assert.deepEqual(receipt.digest, digest);
    assert.equal(receipt.size, bytes.length);
    assert.equal(receipt.workspaceId, f.workspace.id);
    assert.deepEqual(Object.keys(receipt).sort(), ["attachmentId", "digest", "expiresAt", "size", "workspaceId"]);
    assert.equal((await put(bytes)).status, 404);
    const pull = (id: string, auth: string) => fetch(base + "/api/mcp-attachments/" + id, { headers: { Authorization: auth } });
    assert.equal((await pull(receipt.attachmentId, `Bearer ${token}`)).status, 401);
    const received = await pull(receipt.attachmentId, `Bearer ${admin}`);
    assert.equal(received.status, 200);
    assert.equal(received.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await received.arrayBuffer()), bytes);
    assert.equal((await pull(target.path.split("/").at(-1), `Bearer ${admin}`)).status, 404);
    const empty = (await call({ ...args, file: { ...args.file, size: 0, digest: undefined } })).body.result;
    assert.equal(empty.resultType, "complete");
    assert.equal(empty.structuredContent.size, 0);
    const expires = (await call()).body.result;
    const now = Date.now();
    const clock = t.mock.method(Date, "now", () => now + 31 * 60_000);
    assert.equal((await put(bytes, `Bearer ${token}`, expires.uploads[0].path)).status, 404);
    assert.equal((await call(args, { requestState: expires.requestState }, 2)).body.error.code, -32602);
    assert.equal((await pull(receipt.attachmentId, `Bearer ${admin}`)).status, 404);
    clock.mock.restore();
  } finally { await server?.close(); f.clean(); }
});

test("a failed task-state write cannot acknowledge a handle or launch a run", async (t) => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f.dataDir);
    const insert = Store.prototype.insert;
    const disk = t.mock.method(Store.prototype, "insert", async function (this: Store, ...args: Parameters<typeof insert>) {
      if (args[0] === "mcpDelegationTasks") {
        // Model the store's mutation-before-save behavior when the write fails.
        this.list(args[0]).push(args[1]);
        throw new Error("fixture: write failed");
      }
      return insert.apply(this, args);
    });
    const submit = () => rpc(server!.base, "tools/call", callParams("submit_task", f.args), modernCaps(tasksCaps));
    for (let i = 0; i < 2; i++) assert.equal((await submit()).body.error.code, -32603);
    assert.equal(disk.mock.callCount(), 1);
    const tasks = await fetch(server.base + "/api/tasks", { headers: { Authorization: `Bearer ${server.admin}` } });
    assert.deepEqual(await tasks.json(), []);
  } finally { await server?.close(); f.clean(); }
});

test("scoped session tools resume the existing native session and export a transcript without adopting it", { timeout: 30_000 }, async () => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  const sessionId = "11111111-1111-1111-1111-111111111111";
  const fixtureText = "Inspect the fixture output format.";
  function writePiTranscript(cwd: string) {
    const slug = "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
    const root = join(f.fx.dir, "pi-state", "sessions", slug);
    mkdirSync(root, { recursive: true });
    const file = join(root, sessionId + ".jsonl");
    writeFileSync(file, [
      { type: "session", version: 3, id: sessionId, timestamp: "2026-09-01T10:00:00.000Z", cwd },
      { type: "message", id: "a", parentId: null, message: { role: "user", content: fixtureText } },
      { type: "message", id: "b", parentId: "a", message: { role: "assistant", content: [{ type: "text", text: "The fixture produces one JSON record." }] } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    return file;
  }
  try {
    f.writeConfig({ workspaceIds: [f.workspace.id, f.hidden.id], sessionWorkspaceIds: [f.workspace.id] });
    server = await start(f.dataDir);
    const admin = async (path: string, body?: object) => {
      const response = await fetch(server!.base + path, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${server!.admin}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      const data = await response.json();
      assert.ok(response.ok, JSON.stringify(data));
      return data;
    };
    const call = async (name: string, args: object, modern = false) =>
      (await rpc(server!.base, "tools/call", callParams(name, args), { modern })).body.result;
    const settle = async (id: string) => {
      for (let i = 0; i < 120; i++) {
        const run = await admin(`/api/runs/${id}`);
        if (!["pending", "starting", "running"].includes(run.status)) {
          assert.equal(run.status, "completed", run.error);
          return run;
        }
        await delay(35);
      }
      assert.fail("Run did not settle");
    };
    const inventory = (await call("list_workspaces", {})).structuredContent;
    assert.deepEqual(inventory.sessionWorkspaceIds, [f.workspace.id]);
    assert.deepEqual((await rpc(server.base, "tools/list", {}, { modern: true })).body.result.tools
      .filter((tool: {name: string}) => ["list_sessions", "continue_session", "generate_handoff"].includes(tool.name))
      .map((tool: {name: string}) => tool.name), ["list_sessions", "continue_session", "generate_handoff"]);

    const runInput = { prompt: "Start a session from the workbench.", harness: "pi", harnessModel: "local/pi-fixture-model" };
    const first = await admin("/api/runs", { ...runInput, workspaceId: f.workspace.id });
    const other = await admin("/api/runs", { ...runInput, workspaceId: f.hidden.id });
    const original = await settle(first.run.id);
    await settle(other.run.id);

    const found = (await call("list_sessions", { workspaceId: f.workspace.id }, true)).structuredContent;
    const row = found.sessions.find((x: { taskId: string }) => x.taskId === first.task.id);
    assert.equal(row.runId, first.run.id);
    assert.deepEqual(Object.keys(row).sort(), ["harness", "runId", "taskId", "title"]);
    assert.equal((await call("list_sessions", { workspaceId: f.hidden.id })).isError, true);
    assert.equal((await call("get_task", { runId: first.run.id })).structuredContent.code, "run-not-found");

    const input = { taskId: first.task.id, fromRunId: first.run.id, message: "@confidential.txt and then inspect the fixture.", requestId: "resume-1" };
    assert.equal((await call("continue_session", { ...input, taskId: other.task.id, fromRunId: other.run.id })).isError, true);
    const concurrent = await Promise.all([call("continue_session", input, true), call("continue_session", input)]);
    assert.equal(concurrent[0].isError, undefined, JSON.stringify(concurrent[0]));
    assert.equal(concurrent[0].structuredContent.runId, concurrent[1].structuredContent.runId);
    const id = concurrent[0].structuredContent.runId;
    const resumed = await settle(id);
    assert.equal(resumed.continuity, "resume");
    const originalRef = await admin(`/api/runtime-sessions/${original.runtimeSessionRefId}`);
    const resumedRef = await admin(`/api/runtime-sessions/${resumed.runtimeSessionRefId}`);
    assert.ok(originalRef.nativeSessionRef);
    assert.equal(resumedRef.nativeSessionRef, originalRef.nativeSessionRef);
    assert.equal(resumed.userPrompt, input.message);
    assert.ok(!resumed.inputInstruction.startsWith("@"), "external strings cannot become Pi file arguments");
    assert.equal((await call("get_task", { runId: id })).structuredContent.status, "completed");
    assert.equal((await call("continue_session", { ...input, requestId: "new-key" })).isError, true);
    assert.equal((await call("continue_session", { ...input, message: "different message" })).structuredContent.code, "request-id-conflict");

    const path = writePiTranscript(f.workspace.path!);
    const hiddenPath = writePiTranscript(f.hidden.path!);
    const scope = { workspaceId: f.workspace.id, harness: "pi" };
    const before = await admin("/api/tasks");
    const byId = await call("generate_handoff", { ...scope, sessionId }, true);
    const byPath = await call("generate_handoff", { ...scope, sessionPath: path });
    for (const result of [byId, byPath]) {
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.match(result.structuredContent.handoffText, /Inspect the fixture output format/);
      assert.equal(result.content[0].text, result.structuredContent.handoffText);
    }
    assert.equal((await call("generate_handoff", { ...scope, sessionId, sessionPath: path })).structuredContent.code, "invalid-arguments");
    assert.equal((await call("generate_handoff", { ...scope, sessionId, targetHarness: "codex" })).structuredContent.code, "runtime-not-allowed");
    const denied = await call("generate_handoff", { ...scope, sessionPath: hiddenPath });
    assert.equal(denied.isError, true);
    assert.ok(!JSON.stringify(denied).includes(f.fx.dir));
    assert.deepEqual(await admin("/api/tasks"), before, "Handoff export must not adopt a transcript");
    assert.deepEqual(await admin("/api/handoffs"), [], "Handoff export must not arm or persist a handoff");

    const localPath = "/mcp/handoff";
    const noAuth = { path: localPath, authorization: null };
    assert.equal((await rpc(server.base, "tools/list", {}, noAuth)).status, 404);
    await server.close();
    server = undefined;

    const lanHost = process.env.FABRIC_TEST_LAN_HOST;
    const lanPort = Number(process.env.FABRIC_TEST_LAN_PORT ?? 17839);
    if (lanHost) {
      f.writeConfig({ workspaceIds: [f.workspace.id, f.hidden.id], sessionWorkspaceIds: [f.workspace.id],
        handoffLan: { host: lanHost, port: lanPort } });
    }

    const store = await Store.open(f.dataDir);
    const saved = await new HandoffService(store).create({
      taskId: first.task.id, fromRunId: id, workspaceId: f.workspace.id,
      source: "agentfabric", content: { progressSummary: "Saved Handoff fixture." },
    });
    server = await start(f.dataDir);
    assert.equal((await call("continue_session", input)).structuredContent.runId, id, "retry survives restart");
    if (lanHost) {
      const lanBase = `http://${lanHost}:${lanPort}`;
      assert.equal((await rpc(lanBase, "tools/list", {}, noAuth)).status, 401);
      assert.equal((await rpc(lanBase, "tools/list", {}, { path: localPath, authorization: "Bearer " + "z".repeat(64) })).status, 401);
      assert.equal((await rpc(lanBase, "tools/list", {}, { path: localPath, headers: { Origin: lanBase } })).status, 403);
      const discovery = await rpc(lanBase, "tools/list", {}, { path: localPath });
      assert.deepEqual(discovery.body.result.tools.map((tool: { name: string }) => tool.name), ["generate_handoff"]);
      for (const name of ["submit_task", "continue_session", "list_handoffs", "get_handoff"]) {
        const response = await rpc(lanBase, "tools/call", callParams(name, {}), { path: localPath });
        assert.equal(response.body.error.code, -32602);
      }
      const wrongWorkspace = await rpc(lanBase, "tools/call", callParams("generate_handoff", {
        ...scope, workspaceId: f.hidden.id, sessionPath: hiddenPath,
      }), { path: localPath });
      assert.equal(wrongWorkspace.body.result.structuredContent.code, "workspace-not-allowed");
      const exported = await rpc(lanBase, "tools/call", callParams("generate_handoff", { ...scope, sessionId }), { path: localPath });
      assert.equal(exported.body.result.structuredContent.handoffText, byId.structuredContent.handoffText);
      const exportedByPath = await rpc(lanBase, "tools/call", callParams("generate_handoff", { ...scope, sessionPath: path }), { path: localPath });
      assert.equal(exportedByPath.body.result.structuredContent.handoffText, exported.body.result.structuredContent.handoffText);
      assert.equal((await fetch(lanBase + "/api/health")).status, 404);
      assert.equal((await fetch(lanBase + "/mcp")).status, 404);
    }
    const saveMcp = (localHandoff: boolean | string) => fetch(server!.base + "/api/config", {
      method: "PUT",
      headers: { Authorization: `Bearer ${server!.admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mcp: { localHandoff } }),
    });
    assert.equal((await rpc(server.base, "tools/list", {}, noAuth)).status, 404);
    assert.equal((await saveMcp("true")).status, 400);
    assert.equal((await saveMcp(true)).status, 200);
    assert.equal((await rpc(server.base, "tools/list", {}, { authorization: "" })).status, 401);
    const blockedHeaders: Record<string, string>[] = [
      { Origin: server.base }, { Host: "192.168.1.100" }, { "X-Forwarded-For": "192.168.1.100" },
    ];
    for (const headers of blockedHeaders) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(server!.base + localPath, { headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 403, JSON.stringify(headers));
    }
    const localList = await rpc(server.base, "tools/list", {}, { ...noAuth, modern: true });
    assert.deepEqual(localList.body.result.tools.map((tool: { name: string }) => tool.name),
      ["list_workspaces", "generate_handoff", "list_handoffs", "get_handoff"]);
    const localCall = (name: string, args: object = {}) =>
      rpc(server!.base, "tools/call", callParams(name, args), noAuth).then(({ body }) => body);
    assert.equal((await localCall("submit_task")).error.code, -32602);
    assert.ok((await localCall("list_workspaces")).result.structuredContent.workspaces
      .some((workspace: { id: string }) => workspace.id === f.workspace.id));
    const localExport = (await localCall("generate_handoff", { ...scope, sessionId })).result;
    assert.match(localExport.structuredContent.handoffText, /Inspect the fixture output format/);
    assert.ok(localExport.structuredContent.handoffText.includes(
      `Original session working directory on the source host: ${JSON.stringify(f.workspace.path)}`,
    ));
    assert.ok(!byId.structuredContent.handoffText.includes(f.workspace.path!));
    assert.equal((await localCall("generate_handoff", { ...scope, sessionPath: hiddenPath })).result.isError, true);
    const savedRows = (await localCall("list_handoffs", { taskId: first.task.id, limit: 1 })).result.structuredContent.handoffs;
    assert.deepEqual(savedRows.map((handoff: { id: string }) => handoff.id), [saved.id]);
    assert.equal((await localCall("list_handoffs", { limit: 101 })).result.structuredContent.code, "invalid-arguments");
    assert.match((await localCall("get_handoff", { handoffId: saved.id })).result.structuredContent.handoffText, /Saved Handoff fixture/);
    assert.equal((await localCall("get_handoff", { handoffId: "missing" })).result.structuredContent.code, "handoff-not-found");
    await server.close();
    server = undefined;
    if (lanHost) {
      await assert.rejects(rpc(`http://${lanHost}:${lanPort}`, "tools/list", {}, { path: localPath }));
    }
    server = await start(f.dataDir);
    assert.equal((await rpc(server.base, "tools/list", {}, noAuth)).status, 200, "the switch survives restart");
    assert.equal((await saveMcp(false)).status, 200);
    assert.equal((await rpc(server.base, "tools/list", {}, noAuth)).status, 404, "disable takes effect immediately");
  } finally {
    await server?.close();
    f.clean();
  }
});

test("session scope must be a subset of the MCP workspaces", async () => {
  const f = await delegationFixture();
  try {
    f.writeConfig({ sessionWorkspaceIds: [f.hidden.id] });
    await assert.rejects(() => createServer({ dataDir: f.dataDir }), { code: "mcp-session-config-invalid" });
  } finally {
    f.clean();
  }
});

test("MCP delegation API generates and rotates one shared Token and requires a restart", { timeout: 30_000 }, async () => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    rmSync(join(f.dataDir, "mcp-delegation.json"));
    server = await start(f.dataDir);
    const base = () => server!.base;
    const api = async (method: "GET" | "PUT", body?: unknown, authorization = `Bearer ${server!.admin}`) => {
      const response = await fetch(base() + "/api/mcp/delegation", {
        method,
        headers: { Authorization: authorization, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    assert.equal((await api("GET", undefined, "Bearer wrong")).status, 401);
    assert.equal((await api("PUT", {}, "Bearer wrong")).status, 401);
    const initial = await api("GET");
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      configured: false, workspaceIds: [], harnesses: [], sessionWorkspaceIds: [], fileUploads: false, restartRequired: false,
    });

    const invalid: Array<[unknown, number, string]> = [
      [{ workspaceIds: [f.workspace.id], harnesses: ["pi"], extra: true }, 400, "config-invalid"],
      [{ workspaceIds: [], harnesses: ["pi"] }, 400, "config-invalid"],
      [{ workspaceIds: ["missing"], harnesses: ["pi"] }, 404, "workspace-not-found"],
      [{ workspaceIds: [f.workspace.id], harnesses: [] }, 400, "config-invalid"],
      [{ workspaceIds: [f.workspace.id], harnesses: ["unknown"] }, 400, "config-invalid"],
      [{ workspaceIds: [f.workspace.id], harnesses: ["pi"], sessionWorkspaceIds: "all" }, 400, "config-invalid"],
      [{ workspaceIds: [f.workspace.id], harnesses: ["pi"], sessionWorkspaceIds: [f.hidden.id] }, 400, "mcp-session-config-invalid"],
      [{ workspaceIds: [f.workspace.id], harnesses: ["pi"], fileUploads: "yes" }, 400, "mcp-files-config-invalid"],
      [{ workspaceIds: [f.workspace.id], harnesses: ["pi"], rotateToken: "yes" }, 400, "config-invalid"],
    ];
    for (const [body, status, code] of invalid) {
      const result = await api("PUT", body);
      assert.equal(result.status, status, JSON.stringify(body));
      assert.equal(result.body.code, code, JSON.stringify(result.body));
    }
    assert.equal((await api("GET")).body.configured, false);

    const saved = await api("PUT", {
      workspaceIds: [f.workspace.id], harnesses: ["pi"], sessionWorkspaceIds: [f.workspace.id], fileUploads: true,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const rawToken = saved.body.token;
    assert.match(String(rawToken), /^[a-f0-9]{64}$/);
    assert.equal(saved.body.configured, true);
    assert.equal(saved.body.tokenSha256, sha256(String(rawToken)));
    assert.equal(saved.body.restartRequired, true);
    assert.equal(saved.body.fileUploads, true);
    assert.deepEqual(saved.body.sessionWorkspaceIds, [f.workspace.id]);
    const file = join(f.dataDir, "mcp-delegation.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(stored.tokenSha256, sha256(String(rawToken)));
    assert.ok(!readFileSync(file, "utf8").includes(String(rawToken)));
    assert(!("token" in stored));
    const readBack = await api("GET");
    assert.equal(readBack.body.configured, true);
    assert.equal(readBack.body.restartRequired, true);
    assert.ok(!("token" in readBack.body));
    assert.equal((await rpc(base(), "tools/list", {}, { authorization: `Bearer ${rawToken}` })).status, 404,
      "the running server does not use the saved config before restart");

    await server.close();
    server = await start(f.dataDir);
    assert.equal((await api("GET")).body.restartRequired, false);
    const full = await rpc(base(), "tools/list", {}, { authorization: `Bearer ${rawToken}` });
    assert.equal(full.status, 200);
    const names = full.body.result.tools.map((tool: { name: string }) => tool.name);
    for (const name of ["list_workspaces", "submit_task", "get_task", "cancel_task", "list_sessions", "continue_session", "generate_handoff"]) {
      assert.ok(names.includes(name), name);
    }
    const agent = await rpc(base(), "tools/list", {}, { authorization: `Bearer ${rawToken}`, path: "/mcp/agent" });
    assert.deepEqual(agent.body.result.tools.map((tool: { name: string }) => tool.name), ["list_workspaces", "submit_task", "get_task"]);

    const unchanged = await api("PUT", {
      workspaceIds: [f.workspace.id], harnesses: ["pi"], sessionWorkspaceIds: [f.workspace.id], fileUploads: true,
    });
    assert.equal(unchanged.status, 200);
    assert.ok(!("token" in unchanged.body));
    assert.equal(unchanged.body.tokenSha256, sha256(String(rawToken)));
    assert.equal(unchanged.body.restartRequired, false);

    const rotated = await api("PUT", {
      workspaceIds: [f.workspace.id], harnesses: ["pi"], sessionWorkspaceIds: [], fileUploads: false, rotateToken: true,
    });
    assert.equal(rotated.status, 200);
    const nextToken = rotated.body.token;
    assert.match(String(nextToken), /^[a-f0-9]{64}$/);
    assert.notEqual(nextToken, rawToken);
    assert.equal(rotated.body.tokenSha256, sha256(String(nextToken)));
    assert.equal(rotated.body.restartRequired, true);
    assert.equal(rotated.body.fileUploads, false);
    assert.deepEqual(rotated.body.sessionWorkspaceIds, []);
    assert.ok(!readFileSync(file, "utf8").includes(String(nextToken)));

    await server.close();
    server = await start(f.dataDir);
    assert.equal((await rpc(base(), "tools/list", {}, { authorization: `Bearer ${rawToken}` })).status, 401);
    const nextList = await rpc(base(), "tools/list", {}, { authorization: `Bearer ${nextToken}` });
    assert.equal(nextList.status, 200);
    assert.ok(!nextList.body.result.tools.some((tool: { name: string }) => tool.name === "list_sessions"));
  } finally {
    await server?.close();
    f.clean();
  }
});

test("MCP delegation API preserves fields that Settings does not edit", async () => {
  const f = await delegationFixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const skillsDir = join(f.fx.dir, "skills");
    mkdirSync(skillsDir);
    f.writeConfig({ skillsDir });
    server = await start(f.dataDir);
    const api = async (body: unknown) => {
      const response = await fetch(server!.base + "/api/mcp/delegation", {
        method: "PUT",
        headers: { Authorization: `Bearer ${server!.admin}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const read = await fetch(server.base + "/api/mcp/delegation", { headers: { Authorization: `Bearer ${server.admin}` } });
    const before = await read.json() as Record<string, unknown>;
    assert.equal(before.configured, true);
    assert.equal(before.tokenSha256, sha256(token));
    assert.equal(before.restartRequired, false);
    const updated = await api({ workspaceIds: [f.workspace.id], harnesses: ["pi"], sessionWorkspaceIds: [], fileUploads: false });
    assert.equal(updated.status, 200);
    assert.ok(!("token" in updated.body));
    assert.equal(updated.body.tokenSha256, sha256(token));
    assert.equal(updated.body.restartRequired, false);
    const stored = JSON.parse(readFileSync(join(f.dataDir, "mcp-delegation.json"), "utf8"));
    assert.equal(stored.skillsDir, skillsDir);
    assert.equal(stored.tokenSha256, sha256(token));
  } finally {
    await server?.close();
    f.clean();
  }
});

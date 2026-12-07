import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { codexThreadSource, claudeCodeThreadSource, piThreadSource, buildRegistry } from "@agentfabric/runtimes";
import { EventBus, ModelService, ProviderService, RunService, Store, WorkspaceService } from "./index.js";
import { makeFixtures, testCompletionFactory, useBins } from "./testkit.js";

test("scoped native Handoff exports Codex, Claude Code and Pi without importing or launching", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "af-native-export-"));
  const project = join(dir, "allowed-project");
  const other = join(dir, "unapproved-project");
  const codexDir = join(dir, "codex"), claudeDir = join(dir, "claude"), piDir = join(dir, "pi");
  const codexFile = join(codexDir, "sessions", "rollout-test-codex-example.jsonl");
  const claudeFile = join(claudeDir, project.replace(/[^a-zA-Z0-9]/g, "-"), "claude-example.jsonl");
  const piSlug = (cwd: string) => "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  const piFile = join(piDir, piSlug(project), "date_pi-example.jsonl");
  const threads = join(dir, "codex-fixture.json");
  const workspaceName = "Native export scope";
  const nativeGoal = "Repair settings menu keyboard navigation.";
  const nativeReply = "Focus now returns to the previously selected menu item.";
  const privateToolResult = "this-sensitive-tool-output-must-not-be-exported";
  const write = async (file: string, bytes: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  };
  const writeLines = (file: string, lines: object[]) => write(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const codexTurn = { items: [
    { type: "userMessage", content: [{ type: "text", text: nativeGoal }] },
    { type: "agentMessage", text: nativeReply },
    { type: "commandExecution", command: "ignored shell command", aggregatedOutput: privateToolResult },
  ] };
  const claudeTurns = (sessionId: string, cwd: string) => [
    { sessionId, cwd, type: "user", message: { role: "user", content: nativeGoal } },
    { sessionId, cwd, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: nativeReply }, { type: "thinking", thinking: privateToolResult }] } },
  ];
  const piTurns = (id: string, cwd: string) => [
    { type: "session", version: 3, id, cwd },
    { type: "message", id: "turn-user", parentId: null, message: { role: "user", content: nativeGoal } },
    { type: "message", id: "turn-answer", parentId: "turn-user", message: { role: "assistant", content: [
      { type: "text", text: nativeReply }, { type: "thinking", thinking: privateToolResult },
    ] } },
  ];
  const fx = makeFixtures();
  const restoreEnv = useBins(fx, {
    FAKE_CODEX_THREADS_FILE: threads, CODEX_HOME: codexDir,
    AGENTFABRIC_CLAUDE_PROJECTS_DIR: claudeDir, AGENTFABRIC_PI_SESSIONS_DIR: piDir,
  });
  t.after(async () => {
    restoreEnv();
    await rm(dir, { force: true, recursive: true });
    await rm(fx.dir, { force: true, recursive: true });
  });
  await Promise.all([mkdir(project), mkdir(other)]);
  await write(codexFile, "this should be read via Codex app-server, not parsed as transcript");
  await write(threads, JSON.stringify({ threads: [
    { id: "codex-example", path: codexFile, cwd: project, source: "cli", turns: [codexTurn] },
    { id: "codex-other", cwd: other, source: "cli", turns: [codexTurn] },
  ] }));
  await writeLines(claudeFile, claudeTurns("claude-example", project));
  await writeLines(piFile, piTurns("pi-example", project));

  const store = await Store.open(join(dir, "fabric"));
  let modelCalls = 0;
  const service = new RunService(store, new EventBus(), buildRegistry(), () => {
    modelCalls++;
    throw new Error("no explicit model configured");
  }, { codex: codexThreadSource, "claude-code": claudeCodeThreadSource, pi: piThreadSource });
  const workspaces = new WorkspaceService(store);
  const workspace = await workspaces.create({ name: workspaceName, type: "local", path: project });
  const otherWorkspace = await workspaces.create({ name: "Another project", type: "local", path: other });

  for (const [harness, sessionId, sessionPath] of [
    ["codex", "codex-example", codexFile],
    ["claude-code", "claude-example", claudeFile],
    ["pi", "pi-example", piFile],
  ]) {
    for (const selector of [{ sessionId }, { sessionPath }]) {
      const result = await service.exportNativeHandoff({ workspaceId: workspace.id, harness, ...selector });
      assert.match(result.handoffText, /Repair settings menu/);
      assert.match(result.handoffText, /Focus now returns/);
      assert.doesNotMatch(result.handoffText, /this-sensitive-tool-output/);
      assert.equal(result.handoffText.includes(project), false, "working directory is not exported as metadata");
    }
    await assert.rejects(
      service.exportNativeHandoff({ workspaceId: otherWorkspace.id, harness, sessionId }),
      { code: "task-not-found" },
    );
  }
  assert.equal(modelCalls, 0);
  assert.deepEqual(store.list("tasks"), []);
  assert.deepEqual(store.list("runs"), []);
  assert.deepEqual(store.list("handoffs"), []);

  const foreign = join(other, "foreign.jsonl");
  await writeLines(foreign, piTurns("pi-example", project));
  await assert.rejects(service.exportNativeHandoff({ workspaceId: workspace.id, harness: "pi", sessionPath: foreign }), { code: "task-not-found" });

  const symlinkPath = join(dirname(piFile), "symlink.jsonl");
  await symlink(foreign, symlinkPath);
  await assert.rejects(service.exportNativeHandoff({ workspaceId: workspace.id, harness: "pi", sessionPath: symlinkPath }), { code: "task-not-found" });
  const hardLinkPath = join(dirname(piFile), "hardlink.jsonl");
  await link(foreign, hardLinkPath);
  await assert.rejects(service.exportNativeHandoff({ workspaceId: workspace.id, harness: "pi", sessionPath: hardLinkPath }), { code: "task-not-found" });

  await writeLines(join(dirname(piFile), "other-date_pi-example.jsonl"), piTurns("pi-example", project));
  await assert.rejects(service.exportNativeHandoff({ workspaceId: workspace.id, harness: "pi", sessionId: "pi-example" }), { code: "task-not-found" });
  await assert.rejects(service.exportNativeHandoff({ workspaceId: workspace.id, harness: "pi", sessionId: "pi-example", sessionPath: piFile }), { code: "config-invalid" });

  const alias = join(dir, "scope-alias");
  await symlink(project, alias);
  const canonicalPi = join(piDir, piSlug(project), "date_canonical-example.jsonl");
  await writeLines(canonicalPi, piTurns("canonical-example", alias));
  assert.match((await service.exportNativeHandoff({ workspaceId: workspace.id, harness: "pi", sessionId: "canonical-example" })).handoffText, /Focus now returns/);
});


test("native history uses no implicit provider and needs an explicit model only for an oversized context", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "af-native-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await Store.open(join(dir, "store"));
  const workspace = await new WorkspaceService(store).create({ type: "local", path: dir, name: "Model scope" });
  const providers = new ProviderService(store);
  const models = new ModelService(store);
  const implicit = await providers.create({ name: "implicit", type: "openai-compatible", baseUrl: "http://localhost:1" });
  await models.create({ name: "implicit", providerId: implicit.id });
  const explicitProvider = await providers.create({ name: "explicit", type: "openai-compatible", baseUrl: "http://localhost:2" });
  const explicit = await models.create({ name: "explicit", providerId: explicitProvider.id });
  const detail = {
    id: "oversized", cwd: dir, items: [],
    turns: Array.from({ length: 50 }, (_, i) => ({
      userText: "Inspect component " + i,
      items: [{ kind: "agent-message" as const, text: ("Debugging component " + i + "; changed and retested the layout. ").repeat(300) }],
    })),
  };
  let calledModels: string[] = [];
  const service = new RunService(store, new EventBus(), buildRegistry(), (opts) => {
    calledModels.push(opts.model.id);
    return testCompletionFactory(opts);
  }, { pi: {
    kind: "pi", listThreads: async () => [], readThread: async () => { throw new Error("must use scoped reader"); },
    readScopedThread: async () => detail,
  } });
  const input = { workspaceId: workspace.id, harness: "pi", sessionId: detail.id };
  await assert.rejects(service.exportNativeHandoff(input), { code: "handoff-unavailable" });
  assert.deepEqual(calledModels, []);
  await store.updateConfig({ handoff: { modelId: explicit.id } });
  assert.match((await service.exportNativeHandoff(input)).handoffText, /# Historical checkpoint/);
  assert.deepEqual(calledModels, [explicit.id]);
});

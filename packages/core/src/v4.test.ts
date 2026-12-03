/**
 * v4 closed-loop E2E tests (v4.md §26–§30): every user configuration
 * surface — Provider, Model, Agent Profile, Execution Policy, Runtime,
 * and Workspace — must genuinely reach the host harness.
 *
 * The fakes are observation-instrumented: the fake pi/opencode CLIs dump
 * the env, argv and generated harness config they received. Credentials are never
 * hand-injected into the harness — they must arrive through AgentFabric's
 * provider wiring (v4 §26: no manual harness auth.json / runtime env
 * credential bypasses).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  freshHarness,
  makeFixtures,
  useBins,
  waitForRun,
  type Fixtures,
  type Harness,
} from "./testkit.js";
import { ProfileService, ProviderService, ModelService, SecretService } from "./services.js";
import type { Run } from "./types.js";

interface HarnessDump {
  harness: "pi" | "opencode";
  argv: string[];
  pid: number;
  env: Record<string, string>;
  modelsJson?: { providers?: Record<string, Record<string, unknown>> };
  config?: Record<string, any>;
  cwd?: string;
}

function readDumps(path: string): HarnessDump[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HarnessDump);
}

/**
 * The effective effect for one v2 permission action, honoring the
 * last-match-wins rule order the CLI applies.
 */
function permissionEffect(cfg: Record<string, any>, action: string): string | undefined {
  const rules = (cfg.permissions ?? []) as Array<{ action: string; effect: string }>;
  let effect: string | undefined;
  for (const rule of rules) if (rule.action === action) effect = rule.effect;
  return effect;
}

/** One provider→model→runtime stack wired like a real user would. */
async function setupStack(
  h: Harness,
  fx: Fixtures,
  dumpPath: string,
  overrides: {
    provider?: Partial<Parameters<ProviderService["create"]>[0]>;
    modelParams?: Record<string, unknown>;
    runtimeEnv?: Record<string, string>;
  } = {}
) {
  const providers = new ProviderService(h.store);
  const models = new ModelService(h.store);
  const provider = await providers.create({
    name: "Custom Endpoïnt",
    type: "openai-completions",
    baseUrl: "https://api.custom-example.dev/v1",
    apiKey: "sk-live-e2e-key-42",
    headers: { "X-Org-Tag": "agentfabric-e2e" },
    ...overrides.provider,
  });
  const model = await models.create({
    providerId: provider.id,
    name: "ds-flash-e2e",
    alias: "ds-flash-e2e",
    parameters: { maxTokens: 4096, temperature: 0.7, ...overrides.modelParams },
  });
  const ws = await h.workspaces.create({
    name: "v4-e2e",
    type: "local",
    path: mkdtempSync(join(tmpdir(), "af-v4-ws-")),
  });
  const runtime = await h.runtimes.create({
    name: `v4-host-${Date.now()}`,
    kind: "pi",
    env: {
      PI_CODING_AGENT_DIR: join(fx.dir, "pi-agent"),
      FAKE_HARNESS_DUMP: dumpPath,
      ...overrides.runtimeEnv,
    },
  });
  return { provider, model, ws, runtime };
}

async function waitCompleted(h: Harness, runId: string): Promise<Run> {
  const run = await waitForRun(h.runService, runId);
  assert.equal(run.status, "completed", run.error ?? "run should complete");
  return run;
}

test("v4 §26: Provider → Model → Run — key, base URL and headers reach the pi harness", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "pi-dump.jsonl");
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath);

    const { run } = await h.runService.submit({
      prompt: "Reply with exactly: OK",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);

    const dumps = readDumps(dumpPath);
    assert.equal(dumps.length, 1, "the fake pi harness ran exactly once");
    const dump = dumps[0];

    // The provider API key arrived via AgentFabric's own wiring (v4 §2) —
    // the test never configured any harness credential itself.
    assert.equal(dump.env.AGENTFABRIC_PROVIDER_API_KEY, "sk-live-e2e-key-42");
    assert.equal(dump.env.AGENTFABRIC_PROVIDER, "Custom Endpoïnt");
    assert.equal(dump.env.AGENTFABRIC_MODEL, "ds-flash-e2e");

    // Provider selection uses the AgentFabric slug; models.json carries
    // the exact base URL, key reference, custom headers and the model
    // (v4 §1/§3/§4/§7).
    const argv = dump.argv;
    assert.ok(argv.includes("--provider"));
    assert.equal(argv[argv.indexOf("--provider") + 1], "custom-endpo-nt");
    assert.ok(argv.includes("--model"));
    assert.equal(argv[argv.indexOf("--model") + 1], "ds-flash-e2e");

    const entry = dump.modelsJson?.providers?.["custom-endpo-nt"];
    assert.ok(entry, "models.json holds the AgentFabric provider entry");
    assert.equal(entry!.baseUrl, "https://api.custom-example.dev/v1");
    assert.equal(entry!.apiKey, "$AGENTFABRIC_PROVIDER_API_KEY");
    assert.deepEqual(entry!.headers, { "X-Org-Tag": "agentfabric-e2e" });
    assert.equal(entry!.api, "openai-completions");
    assert.deepEqual(entry!.models, [{ id: "ds-flash-e2e", maxTokens: 4096 }]);

    // Unsupported model parameters are warned about, never silent (v4 §8).
    const warned = (await h.runService.events(run.id))
      .some(
        (e) =>
          e.type === "log" &&
          e.level === "warn" &&
          (e.data as any)?.kind === "config-warning" &&
          Array.isArray((e.data as any)?.unsupported) &&
          (e.data as any).unsupported.includes("temperature")
      );
    assert.ok(warned, "temperature is explicitly reported as unsupported");
  } finally {
    restore();
  }
});

test("v4 §27: custom OpenAI-compatible provider reaches host OpenCode", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "oc-dump.jsonl");
  try {
    const h = await freshHarness();
    const providers = new ProviderService(h.store);
    const models = new ModelService(h.store);
    const provider = await providers.create({
      name: "Edge Proxy",
      type: "openai-compatible",
      baseUrl: "https://proxy.internal.example/v3",
      apiKey: "sk-proxy-e2e-77",
      headers: { "X-Proxy-Auth": "tok" },
    });
    const model = await models.create({
      providerId: provider.id,
      name: "gpt-custom-e2e",
      parameters: { maxTokens: 2048 },
    });
    const ws = await h.workspaces.create({
      name: "v4-opencode-ws",
      type: "local",
      path: mkdtempSync(join(tmpdir(), "af-v4-oc-ws-")),
    });
    const runtime = await h.runtimes.create({
      name: `v4-oc-host-${Date.now()}`,
      kind: "opencode",
      env: { XDG_DATA_HOME: join(fx.dir, "oc-xdg"), FAKE_HARNESS_DUMP: dumpPath },
    });

    const { run } = await h.runService.submit({
      prompt: "Reply with exactly: OK",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);

    const dumps = readDumps(dumpPath);
    assert.equal(dumps.length, 1);
    const dump = dumps[0];
    assert.equal(dump.harness, "opencode");
    assert.equal(dump.env.AGENTFABRIC_PROVIDER_API_KEY, "sk-proxy-e2e-77");
    // v2's `run` otherwise spawns a background service that caches the
    // first config it read, so a later run of the same runtime would keep
    // the previous OPENCODE_CONFIG. --standalone keeps every run in its
    // own process — and it must follow the `run` subcommand (v2 rejects
    // it before).
    const runIdx = dump.argv.indexOf("run");
    assert.ok(runIdx >= 0);
    assert.equal(dump.argv[runIdx + 1], "--standalone");
    const modelIdx = dump.argv.indexOf("-m");
    assert.equal(dump.argv[modelIdx + 1], "edge-proxy/gpt-custom-e2e");

    const cfg = dump.config!;
    assert.ok(cfg, "the harness loaded the generated config");
    const entry = cfg.provider?.["edge-proxy"];
    assert.ok(entry, "provider entry present");
    assert.equal(entry.npm, "@ai-sdk/openai-compatible");
    assert.equal(entry.options.baseURL, "https://proxy.internal.example/v3");
    assert.equal(entry.options.apiKey, "{env:AGENTFABRIC_PROVIDER_API_KEY}");
    assert.deepEqual(entry.options.headers, { "X-Proxy-Auth": "tok" });
    assert.equal(entry.models?.["gpt-custom-e2e"]?.limit?.output, 2048);
  } finally {
    restore();
  }
});

test("v4 §5: a disabled provider blocks new runs with a clear error", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  try {
    const h = await freshHarness();
    const dumpPath = join(fx.dir, "noop.jsonl");
    const { provider, model, ws, runtime } = await setupStack(h, fx, dumpPath);
    const providers = new ProviderService(h.store);
    await providers.setEnabled(provider.id, false);

    await assert.rejects(
      () =>
        h.runService.submit({
          prompt: "should not start",
          runtimeId: runtime.id,
          modelId: model.id,
          workspaceId: ws.id,
        }),
      /Provider "Custom Endpoïnt" is disabled/
    );
    // No run record was created for the blocked submission.
    assert.equal(h.runService.list().filter((r) => r.modelId === model.id).length, 0);
    // Re-enabling unblocks the same submission path.
    await providers.setEnabled(provider.id, true);
    const { run } = await h.runService.submit({
      prompt: "now it works",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);
  } finally {
    restore();
  }
});

test("v4 §28: agent profile — system instructions, tools, env and secrets enter the pi harness", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "profile-dump.jsonl");
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath);
    const secrets = new SecretService(h.store);
    const secret = await secrets.create({ name: "PROFILE_TOKEN", value: "sec-val-991", scope: "env" });
    const profiles = new ProfileService(h.store);
    const profile = await profiles.create({
      name: "Senior Engineer",
      description: "v4 e2e profile",
      runtimeId: runtime.id,
      modelId: model.id,
      systemInstructions: "You are a senior engineer; always cite file paths.",
      tools: ["read", "edit"],
      env: { PROFILE_ENV_VAR: "profile-value" },
      secretIds: [secret.id],
      policy: { shell: "deny" },
    });

    const { task, run } = await h.runService.submit({
      prompt: "Review the repo.",
      profileId: profile.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);

    assert.equal(run.profileId, profile.id);
    assert.equal(run.systemInstructions, "You are a senior engineer; always cite file paths.");
    assert.equal(task.runtimeId, runtime.id, "profile preset the runtime");
    assert.equal(task.modelId, model.id, "profile preset the model");

    const dump = readDumps(dumpPath).at(-1)!;
    // System instructions really entered the harness input (v4 §10)…
    const sysIdx = dump.argv.indexOf("--append-system-prompt");
    assert.ok(sysIdx !== -1, "--append-system-prompt passed");
    assert.match(dump.argv[sysIdx + 1], /senior engineer/);
    // …the tool allowlist was honored (v4 §11)…
    const toolsIdx = dump.argv.indexOf("--tools");
    assert.equal(dump.argv[toolsIdx + 1], "read,edit");
    // …and shell=deny removed the execution tool (v4 §15).
    const exclIdx = dump.argv.indexOf("--exclude-tools");
    assert.equal(dump.argv[exclIdx + 1], "bash");
    // Env + secrets from the profile reached the process env (v4 §12).
    assert.equal(dump.env.PROFILE_ENV_VAR, "profile-value");
    assert.equal(dump.env.PROFILE_TOKEN, "sec-val-991");
  } finally {
    restore();
  }
});

test("v4 §28/§15/§16: agent profile drives the opencode config (agent, permission, tools)", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "oc-profile-dump.jsonl");
  try {
    const h = await freshHarness();
    const providers = new ProviderService(h.store);
    const models = new ModelService(h.store);
    const provider = await providers.create({
      name: "OC Profile Prov",
      type: "openai-completions",
      baseUrl: "https://ocp.example/v1",
      apiKey: "sk-ocp-1",
    });
    const model = await models.create({ providerId: provider.id, name: "m1" });
    const ws = await h.workspaces.create({
      name: "oc-profile-ws",
      type: "local",
      path: mkdtempSync(join(tmpdir(), "af-v4-opws-")),
    });
    const runtime = await h.runtimes.create({
      name: `v4-oc-profile-${Date.now()}`,
      kind: "opencode",
      env: { XDG_DATA_HOME: join(fx.dir, "oc-xdg"), FAKE_HARNESS_DUMP: dumpPath },
    });
    const profiles = new ProfileService(h.store);
    const profile = await profiles.create({
      name: "Reviewer",
      runtimeId: runtime.id,
      modelId: model.id,
      systemInstructions: "You are a meticulous code reviewer.",
      tools: ["read", "grep"],
      policy: { shell: "deny" },
    });

    const { run } = await h.runService.submit({
      prompt: "Review everything.",
      profileId: profile.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);

    const dump = readDumps(dumpPath).at(-1)!;
    const cfg = dump.config!;
    // The generated agent carries the profile's system prompt (v4 §10)…
    assert.equal(cfg.agent?.agentfabric?.prompt, "You are a meticulous code reviewer.");
    assert.equal(cfg.agent?.agentfabric?.model, "oc-profile-prov/m1");
    // …the resolved tool allowlist as explicit v2 permission rules
    // (v4 §11/§16): an allowlist denies everything it does not name.
    assert.deepEqual(
      {
        read: permissionEffect(cfg, "read"),
        grep: permissionEffect(cfg, "grep"),
        edit: permissionEffect(cfg, "edit"),
        shell: permissionEffect(cfg, "shell"),
      },
      { read: "allow", grep: "allow", edit: "deny", shell: "deny" }
    );
    const agentIdx = dump.argv.indexOf("--agent");
    assert.equal(dump.argv[agentIdx + 1], "agentfabric");
  } finally {
    restore();
  }
});

test("v4 §15/§16: headless opencode permission mapping follows the resolved shell policy", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "oc-permission-dump.jsonl");
  try {
    const h = await freshHarness();
    const providers = new ProviderService(h.store);
    const models = new ModelService(h.store);
    const provider = await providers.create({
      name: "OC Perm Prov",
      type: "openai-completions",
      baseUrl: "https://ocperm.example/v1",
      apiKey: "sk-ocperm-1",
    });
    const model = await models.create({ providerId: provider.id, name: "m1" });
    const ws = await h.workspaces.create({
      name: "oc-perm-ws",
      type: "local",
      path: mkdtempSync(join(tmpdir(), "af-v4-ocperm-")),
    });
    const runtime = await h.runtimes.create({
      name: `v4-oc-perm-${Date.now()}`,
      kind: "opencode",
      env: { XDG_DATA_HOME: join(fx.dir, "oc-perm-xdg"), FAKE_HARNESS_DUMP: dumpPath },
    });

    // Default policy (shell allow): the generated config must explicitly
    // allow bash *and* external_directory — opencode gates bash's
    // `workdir` parameter behind its external_directory permission
    // (built-in default "ask"), and a headless run auto-rejects asks.
    const first = await h.runService.submit({
      prompt: "Explore the workspace.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, first.run.id);

    // shell=ask is translated faithfully (and warned about).
    const second = await h.runService.submit({
      prompt: "Explore again.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      policy: { shell: "ask" },
    });
    await waitCompleted(h, second.run.id);

    const dumps = readDumps(dumpPath);
    assert.equal(dumps.length, 2);
    // shell=allow allows the shell tool and the external_directory access
    // the shell tool's workdir parameter needs.
    assert.deepEqual(dumps[0].config?.permissions, [
      { action: "shell", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "allow" },
    ]);
    assert.equal(dumps[0].argv.includes("--auto"), false, "no --auto without policy.autoApprove");
    // shell=ask is translated faithfully (the run is warned it cannot answer).
    assert.deepEqual(dumps[1].config?.permissions, [{ action: "shell", resource: "*", effect: "ask" }]);
  } finally {
    restore();
  }
});

test("v4 §7: the opencode model variant rides the -m selector (v2 removed --variant)", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "oc-variant-dump.jsonl");
  try {
    const h = await freshHarness();
    const providers = new ProviderService(h.store);
    const models = new ModelService(h.store);
    const provider = await providers.create({
      name: "Variant Prov",
      type: "openai-completions",
      baseUrl: "https://variant.example/v1",
      apiKey: "sk-var-1",
    });
    const model = await models.create({
      providerId: provider.id,
      name: "vm1",
      parameters: { maxTokens: 1024, reasoningEffort: "high" },
    });
    const ws = await h.workspaces.create({
      name: "oc-variant-ws",
      type: "local",
      path: mkdtempSync(join(tmpdir(), "af-v4-ocvar-")),
    });
    const runtime = await h.runtimes.create({
      name: `v4-oc-variant-${Date.now()}`,
      kind: "opencode",
      config: { variant: "medium" },
      env: { XDG_DATA_HOME: join(fx.dir, "oc-var-xdg"), FAKE_HARNESS_DUMP: dumpPath },
    });
    // A profile with system instructions forces the generated agent into
    // the config, so the agent.model assertion below is meaningful.
    const profiles = new ProfileService(h.store);
    const profile = await profiles.create({
      name: "VariantProfile",
      runtimeId: runtime.id,
      modelId: model.id,
      systemInstructions: "Be brief.",
    });

    const { run } = await h.runService.submit({
      prompt: "Reply OK",
      profileId: profile.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);

    const dump = readDumps(dumpPath).at(-1)!;
    // v2 hard-rejects `--variant` ("Unrecognized flag"), so it must never
    // appear; the variant goes into the -m selector as `#variant`. The
    // model-level reasoningEffort overrides the runtime-level variant.
    assert.equal(dump.argv.includes("--variant"), false, "v2 removed --variant");
    const modelIdx = dump.argv.indexOf("-m");
    assert.equal(dump.argv[modelIdx + 1], "variant-prov/vm1#high");
    // The generated agent's model field stays variant-free: v2 does not
    // parse `#` there and the CLI -m selector wins anyway.
    assert.equal(dump.config?.agent?.agentfabric?.model, "variant-prov/vm1");
  } finally {
    restore();
  }
});

test("v4 §16: the v2 tool vocabulary has no alias collisions in the generated config", async () => {
  // v2 folds `write`/`patch` into the single `edit` action and `bash`
  // into `shell`, last rule winning. Emitting both spellings let a
  // trailing alias silently override the canonical action — a user
  // allowlisting `edit` got it denied by the `patch` key. The generated
  // config must contain exactly one rule per action, under the canonical
  // name only.
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "oc-vocab-dump.jsonl");
  try {
    const h = await freshHarness();
    const providers = new ProviderService(h.store);
    const models = new ModelService(h.store);
    const provider = await providers.create({
      name: "Vocab Prov",
      type: "openai-completions",
      baseUrl: "https://vocab.example/v1",
      apiKey: "sk-vocab-1",
    });
    const model = await models.create({ providerId: provider.id, name: "vm2" });
    const ws = await h.workspaces.create({
      name: "oc-vocab-ws",
      type: "local",
      path: mkdtempSync(join(tmpdir(), "af-v4-ocvocab-")),
    });
    const runtime = await h.runtimes.create({
      name: `v4-oc-vocab-${Date.now()}`,
      kind: "opencode",
      env: { XDG_DATA_HOME: join(fx.dir, "oc-vocab-xdg"), FAKE_HARNESS_DUMP: dumpPath },
    });

    const { run } = await h.runService.submit({
      prompt: "Edit a file.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      policy: { toolPermissions: ["read", "edit"] },
    });
    await waitCompleted(h, run.id);

    const cfg = readDumps(dumpPath).at(-1)!.config!;
    const actions = (cfg.permissions as Array<{ action: string }>).map((r) => r.action);
    for (const action of actions) {
      assert.equal(actions.filter((a) => a === action).length, 1, `one rule per action (${action})`);
    }
    for (const alias of ["bash", "write", "patch", "task"]) {
      assert.equal(actions.includes(alias), false, `no v1 alias key in the config (${alias})`);
    }
    // The allowlisted `edit` really is allowed (the old alias collision
    // denied it via the trailing `patch` key).
    assert.equal(permissionEffect(cfg, "edit"), "allow");
    assert.equal(permissionEffect(cfg, "read"), "allow");
    assert.equal(permissionEffect(cfg, "subagent"), "deny");
  } finally {
    restore();
  }
});

test("a continuation shell policy override reaches the host harness", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "cont-dump.jsonl");
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath, {
      provider: { name: "Cont Prov", apiKey: "sk-cont-1" },
    });

    // The task initially allows the shell tool.
    const { task, run } = await h.runService.submit({
      prompt: "Remember CODEX-8. Reply OK.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      policy: { shell: "allow", toolPermissions: ["read", "bash"] },
    });
    await waitCompleted(h, run.id);
    const cont = await h.runService.continueTask(task.id, {
      prompt: "And the code?",
      policy: { shell: "deny" },
    });
    await waitCompleted(h, cont.run.id);
    const [first, second] = readDumps(dumpPath);
    assert.ok(first.argv.includes("--tools"));
    assert.equal(first.argv[first.argv.indexOf("--tools") + 1], "read,bash");
    assert.ok(second.argv.includes("--tools"));
    assert.equal(second.argv[second.argv.indexOf("--tools") + 1], "read");
  } finally {
    restore();
  }
});

test("v4 §28/§34: the provider key and task secrets never reach the run's event log", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "leak-dump.jsonl");
  const API_KEY = "sk-leak-canary-provider-key";
  const SECRET_VALUE = "leak-canary-task-secret";
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath, {
      provider: { name: "Leak Prov", apiKey: API_KEY },
    });
    const secrets = new SecretService(h.store);
    const secret = await secrets.create({ name: "TASK_TOKEN", value: SECRET_VALUE, scope: "runtime" });

    const { run } = await h.runService.submit({
      prompt: "Reply OK.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      secretIds: [secret.id],
    });
    const settled = await waitForRun(h.runService, run.id);
    assert.equal(settled.status, "completed", settled.error ?? "run completes");

    const dump = readDumps(dumpPath)[0];
    assert.equal(dump.env.AGENTFABRIC_PROVIDER_API_KEY, API_KEY);
    assert.equal(dump.env.TASK_TOKEN, SECRET_VALUE);
    const events = JSON.stringify(await h.runService.events(run.id));
    assert.equal(events.includes(API_KEY), false, "the provider API key is not in the event log");
    assert.equal(events.includes(SECRET_VALUE), false, "the task secret is not in the event log");
    assert.match(events, /shell\.command/, "the host launch command is recorded");
  } finally {
    restore();
  }
});

test("cancelling a run stops the host harness", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "cancel-dump.jsonl");
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath, {
      provider: { name: "Cancel Prov", apiKey: "sk-cxl-1" },
      runtimeEnv: { FAKE_PI_SLEEP_MS: "12000" },
    });

    const { run } = await h.runService.submit({
      prompt: "Remember VEGA-9. Reply OK.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      timeoutMs: 60_000,
    });
    const deadline = Date.now() + 5_000;
    while (readDumps(dumpPath).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const [started] = readDumps(dumpPath);
    assert.ok(started, "the Pi process started before cancellation");
    assert.equal(h.runService.get(run.id)!.status, "running");
    await h.runService.cancel(run.id);

    const finished = await waitForRun(h.runService, run.id);
    assert.equal(finished.status, "cancelled", finished.error);
    assert.throws(() => process.kill(started.pid, 0), { code: "ESRCH" });
  } finally {
    restore();
  }
});

test("a run timeout stops the host harness", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "timeout-dump.jsonl");
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath, {
      provider: { name: "Timeout Prov", apiKey: "sk-tmo-1" },
      runtimeEnv: { FAKE_PI_SLEEP_MS: "12000" },
    });

    const { run } = await h.runService.submit({
      prompt: "Remember LYRA-3. Reply OK.",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      timeoutMs: 1_500,
    });
    const finished = await waitForRun(h.runService, run.id);
    assert.equal(finished.status, "timeout", finished.error);
    const [started] = readDumps(dumpPath);
    assert.ok(started, "the Pi process started before the timeout");
    assert.throws(() => process.kill(started.pid, 0), { code: "ESRCH" });
  } finally {
    restore();
  }
});

test("v4 §7: supported model parameters reach the pi harness", async () => {
  const fx = makeFixtures();
  const restore = useBins(fx);
  const dumpPath = join(fx.dir, "params-dump.jsonl");
  try {
    const h = await freshHarness();
    const { model, ws, runtime } = await setupStack(h, fx, dumpPath, {
      provider: { name: "Param Prov", apiKey: "sk-par-1" },
      modelParams: { maxTokens: 777, contextWindow: 200000, thinking: "high", temperature: 0.9 },
    });

    const { run } = await h.runService.submit({
      prompt: "Reply OK",
      runtimeId: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
    });
    await waitCompleted(h, run.id);

    const dump = readDumps(dumpPath).at(-1)!;
    const entry = dump.modelsJson!.providers!["param-prov"]!;
    const modelEntry = (entry.models as Array<Record<string, unknown>>).find((m) => m.id === "ds-flash-e2e")!;
    assert.equal(modelEntry.maxTokens, 777);
    assert.equal(modelEntry.contextWindow, 200000);
    const thinkIdx = dump.argv.indexOf("--thinking");
    assert.equal(dump.argv[thinkIdx + 1], "high");
    // temperature remains explicitly warned (never silently ignored).
    assert.ok(
      (await h.runService.events(run.id))
        .some((e) => e.level === "warn" && ((e.data as any)?.unsupported ?? []).includes("temperature"))
    );
  } finally {
    restore();
  }
});

import { RuntimeService } from "./runtimeFixtures.js";
/**
 * REAL closed-loop E2E for v4 (v4.md §26–§30, acceptance §33): every
 * configuration created through AgentFabric must actually take effect in
 * real host Pi and OpenCode executions with credentials
 * coming exclusively from AgentFabric Provider records (no manual harness
 * auth, no runtime-env credential bypasses).
 *
 * Gated like v3.real:
 *   AGENTFABRIC_REAL_INTEGRATION=1   — master switch
 *   pi / opencode on PATH            — local harness tests
 *   DeepSeek key (AGENTFABRIC_REAL_DEEPSEEK_KEY / DEEPSEEK_API_KEY or the
 *   local opencode auth.json)        — real model calls (cheap provider)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Store } from "./store.js";
import { EventBus } from "./eventbus.js";
import { RuntimeRegistry } from "./runtime.js";
import { RunService } from "./orchestrator.js";
import {
  ModelService,
  ProfileService,
  ProviderService,
  RuntimeSessionService,
  WorkspaceService,
} from "./services.js";
import { opencodeAdapter } from "../../runtimes/src/opencode.js";
import { piAdapter } from "../../runtimes/src/pi.js";
import type { Run } from "./types.js";

const exec = promisify(execFile);
const RUN_TIMEOUT_MS = 6 * 60_000;

const enabled = process.env.AGENTFABRIC_REAL_INTEGRATION === "1";

async function binaryWorks(bin: string, args = ["--version"]): Promise<boolean> {
  try {
    await exec(bin, args, { timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/** DeepSeek key for real (cheap) model calls — never printed. */
function deepseekKey(): string | undefined {
  if (process.env.AGENTFABRIC_REAL_DEEPSEEK_KEY) return process.env.AGENTFABRIC_REAL_DEEPSEEK_KEY;
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), ".local", "share", "opencode", "auth.json"), "utf8"));
    const key = auth?.deepseek?.key;
    return typeof key === "string" && key ? key : undefined;
  } catch {
    return undefined;
  }
}

const piOk = enabled && (await binaryWorks("pi"));
const opencodeOk = enabled && (await binaryWorks("opencode"));
const key = enabled ? deepseekKey() : undefined;

function gate(ready: boolean, missing: string): string | false {
  if (ready) return false;
  if (!enabled) return "set AGENTFABRIC_REAL_INTEGRATION=1 to run real-harness integration tests";
  return `missing requirements: ${missing}`;
}

interface RealHarness {
  store: Store;
  runService: RunService;
  runtimes: RuntimeService;
  providers: ProviderService;
  models: ModelService;
  profiles: ProfileService;
  workspaces: WorkspaceService;
}

/** No seedDefaults — runs use only providers configured here (v4 §26). */
async function realHarness(): Promise<RealHarness> {
  const store = await Store.open(mkdtempSync(join(tmpdir(), "af-real4-")));
  const bus = new EventBus();
  const registry = new RuntimeRegistry();
  registry.register(piAdapter);
  registry.register(opencodeAdapter);
  const runService = new RunService(store, bus, registry, undefined, {}, new RuntimeService(store));
  return {
    store,
    runService,
    runtimes: new RuntimeService(store),
    providers: new ProviderService(store),
    models: new ModelService(store),
    profiles: new ProfileService(store),
    workspaces: new WorkspaceService(store),
  };
}

async function waitForRunReal(runService: RunService, runId: string): Promise<Run> {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let current = runService.get(runId)!;
  while (["pending", "starting", "running"].includes(current.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    current = runService.get(runId)!;
  }
  return current;
}

async function agentMessages(runService: RunService, runId: string): Promise<string> {
  return (await runService.events(runId))
    .filter((e) => e.type === "agent.message")
    .map((e) => String(e.data?.content ?? ""))
    .join("\n");
}

async function configInjectionEvent(runService: RunService, runId: string): Promise<Record<string, unknown> | undefined> {
  const evt = (await runService.events(runId))
    .find((e) => e.type === "log" && (e.data as Record<string, unknown>)?.kind === "config-injected");
  return evt?.data as Record<string, unknown> | undefined;
}

/* ------------------------------------------------------------------ */
/* §1–§3/§26: Provider → Model → Run on real local pi                   */
/* ------------------------------------------------------------------ */

test(
  "REAL v4 §1/§2/§3/§26: pi run uses the AgentFabric provider end-to-end (key, base URL, model)",
  { skip: gate(piOk && Boolean(key), "pi CLI + DeepSeek key") },
  async () => {
    const h = await realHarness();
    // A custom OpenAI-compatible endpoint — pi has no built-in provider
    // under this name, so the run only works if AgentFabric's generated
    // models.json (base URL + env-referenced key + model id) reaches pi.
    const provider = await h.providers.create({
      name: "AF Real DS",
      type: "openai-completions",
      baseUrl: "https://api.deepseek.com",
      apiKey: key!,
      headers: { "X-AgentFabric": "real-e2e" },
    });
    const model = await h.models.create({
      providerId: provider.id,
      name: "deepseek-chat",
      alias: "deepseek-chat",
      parameters: { maxTokens: 1024 },
    });
    const ws = await h.workspaces.create({ name: "v4-real-pi", type: "local", path: mkdtempSync(join(tmpdir(), "af-v4-rpi-")) });
    const runtime = await h.runtimes.create({
      name: "v4-real-pi",
      kind: "pi",
      // Deliberately NO credential env here: the key must arrive through
      // the AgentFabric provider wiring only (v4 §26).
    });

    const { task, run } = await h.runService.submit({
      prompt: "Remember the secret word TERRA-44. Reply with exactly: OK",
      harness: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
    });
    const finished = await waitForRunReal(h.runService, run.id);
    assert.equal(finished.status, "completed", finished.error);
    assert.match(await agentMessages(h.runService, run.id), /OK/, "pi replied");

    // The provider config really was injected (v4 §1/§3).
    const injected = await configInjectionEvent(h.runService, run.id);
    assert.ok(injected, "config-injected event present");
    assert.equal(injected!.slug, "af-real-ds");
    assert.equal(injected!.baseUrl, "https://api.deepseek.com");
    assert.equal(injected!.hasCustomHeaders, true);

    // Real usage flowed through the custom endpoint (v4 §27: run succeeds
    // against the configured provider).
    assert.ok((finished.usage?.inputTokens ?? 0) > 0, "real input tokens recorded");
    assert.ok((finished.usage?.modelRequests ?? 0) >= 1);

    // Native session still works on top of the injected provider.
    const rs = new RuntimeSessionService(h.store);
    assert.ok(rs.list({ taskId: task.id })[0], "native session persisted");
  }
);

/* ------------------------------------------------------------------ */
/* §1/§27: custom OpenAI-compatible provider on real local opencode     */
/* ------------------------------------------------------------------ */

test(
  "REAL v4 §27: opencode run against a custom provider (base URL + env key + model)",
  { skip: gate(opencodeOk && Boolean(key), "opencode CLI + DeepSeek key") },
  async () => {
    const h = await realHarness();
    const provider = await h.providers.create({
      name: "AF Real OC",
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: key!,
    });
    const model = await h.models.create({ providerId: provider.id, name: "deepseek-chat" });
    const ws = await h.workspaces.create({ name: "v4-real-oc", type: "local", path: mkdtempSync(join(tmpdir(), "af-v4-roc-")) });
    // Isolate opencode state from the user's own install (state plumbing,
    // not credentials — the provider credential still comes from AF).
    const runtime = await h.runtimes.create({
      name: "v4-real-oc",
      kind: "opencode",
      env: { XDG_DATA_HOME: mkdtempSync(join(tmpdir(), "af-v4-oc-xdg-")) },
    });

    const { run } = await h.runService.submit({
      prompt: "First run the shell command `echo READY`, then reply with exactly: PONG",
      harness: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
      policy: { autoApprove: true },
    });
    const finished = await waitForRunReal(h.runService, run.id);
    assert.equal(finished.status, "completed", finished.error);
    assert.match(await agentMessages(h.runService, run.id), /PONG/, "opencode replied through the custom provider");
    const injected = await configInjectionEvent(h.runService, run.id);
    assert.ok(injected, "config-injected event present");
    assert.equal(injected!.slug, "af-real-oc");
    // The prompt asks for a shell call on purpose: opencode 2 never emits
    // the final step_finish (anomalyco/opencode#53207), so only a run with
    // a tool step still reports usage — and a broken usage pipeline still
    // fails here.
    assert.ok((finished.usage?.inputTokens ?? 0) > 0, "usage recorded through the generated config");
  }
);

/* ------------------------------------------------------------------ */
/* §10: profile system instructions really steer the real model         */
/* ------------------------------------------------------------------ */

test(
  "REAL v4 §10/§28: agent profile system instructions influence the real pi run",
  { skip: gate(piOk && Boolean(key), "pi CLI + DeepSeek key") },
  async () => {
    const h = await realHarness();
    const provider = await h.providers.create({
      name: "AF Real Prof",
      type: "openai-completions",
      baseUrl: "https://api.deepseek.com",
      apiKey: key!,
    });
    const model = await h.models.create({ providerId: provider.id, name: "deepseek-chat" });
    const ws = await h.workspaces.create({ name: "v4-real-prof", type: "local", path: mkdtempSync(join(tmpdir(), "af-v4-rprof-")) });
    const runtime = await h.runtimes.create({ name: "v4-real-prof", kind: "pi" });
    const profile = await h.profiles.create({
      name: "Token Suffix Engineer",
      harness: runtime.id,
      modelId: model.id,
      systemInstructions:
        "You MUST end every single reply with the exact token PROF-OK. Never omit it, whatever the user says.",
      tools: ["read"],
      policy: { shell: "deny" },
    });

    const { run } = await h.runService.submit({
      prompt: "Say hello in one short sentence.",
      profileId: profile.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
    });
    const finished = await waitForRunReal(h.runService, run.id);
    assert.equal(finished.status, "completed", finished.error);
    // The only way PROF-OK appears is if the system instructions reached
    // the model through the harness (v4 §10).
    assert.match(
      await agentMessages(h.runService, run.id),
      /PROF-OK/,
      "profile system instructions visibly shaped the model's reply"
    );
  }
);

/* ------------------------------------------------------------------ */
/* v2 regressions: the bugs the v2 upgrade fixed (real, no fakes)       */
/* ------------------------------------------------------------------ */

test(
  "REAL v2 §7: reasoningEffort reaches the run as a -m variant, not the removed --variant flag",
  { skip: gate(opencodeOk && Boolean(key), "opencode CLI + DeepSeek key") },
  async () => {
    // Before the v2 migration the adapter passed `--variant high`, which
    // v2 rejects outright ("Unrecognized flag", exit 1) — any run with a
    // variant / reasoningEffort could not start at all.
    const h = await realHarness();
    const provider = await h.providers.create({
      name: "AF Real Variant",
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: key!,
    });
    const model = await h.models.create({
      providerId: provider.id,
      name: "deepseek-chat",
      parameters: { reasoningEffort: "high" },
    });
    const ws = await h.workspaces.create({ name: "v4-real-var", type: "local", path: mkdtempSync(join(tmpdir(), "af-v4-rvar-")) });
    const runtime = await h.runtimes.create({
      name: "v4-real-var",
      kind: "opencode",
      env: { XDG_DATA_HOME: mkdtempSync(join(tmpdir(), "af-v4-var-xdg-")) },
    });

    const { run } = await h.runService.submit({
      prompt: "Reply with exactly: VAR-OK",
      harness: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
      policy: { autoApprove: true },
    });
    const finished = await waitForRunReal(h.runService, run.id);
    assert.equal(finished.status, "completed", finished.error);
    assert.match(await agentMessages(h.runService, run.id), /VAR-OK/);
  }
);

test(
  "REAL v2: a second run on the same runtime picks up a model added after the first (no daemon config cache)",
  { skip: gate(opencodeOk && Boolean(key), "opencode CLI + DeepSeek key") },
  async () => {
    // v2's `run` otherwise serves through a background `opencode serve`
    // daemon that caches the first config it read: run #2 with a model
    // added to the provider after run #1 failed with "Model unavailable".
    // `--standalone` keeps each run in its own process reading the current
    // generated config.
    const h = await realHarness();
    const provider = await h.providers.create({
      name: "AF Real Switch",
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: key!,
    });
    const firstModel = await h.models.create({ providerId: provider.id, name: "deepseek-chat" });
    const ws = await h.workspaces.create({ name: "v4-real-switch", type: "local", path: mkdtempSync(join(tmpdir(), "af-v4-rsw-")) });
    const runtime = await h.runtimes.create({
      name: "v4-real-switch",
      kind: "opencode",
      env: { XDG_DATA_HOME: mkdtempSync(join(tmpdir(), "af-v4-sw-xdg-")) },
    });

    const run1 = await h.runService.submit({
      prompt: "Reply with exactly: ONE",
      harness: runtime.id,
      modelId: firstModel.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
      policy: { autoApprove: true },
    });
    const done1 = await waitForRunReal(h.runService, run1.run.id);
    assert.equal(done1.status, "completed", done1.error);

    // This model only exists *after* run #1 — the config run #1 read did
    // not contain it.
    const secondModel = await h.models.create({ providerId: provider.id, name: "deepseek-reasoner" });
    const run2 = await h.runService.submit({
      prompt: "Reply with exactly: TWO",
      harness: runtime.id,
      modelId: secondModel.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
      policy: { autoApprove: true },
    });
    const done2 = await waitForRunReal(h.runService, run2.run.id);
    assert.equal(done2.status, "completed", done2.error);
    assert.match(await agentMessages(h.runService, run2.run.id), /TWO/);
  }
);

test(
  "REAL v2 §16: an allowlisted `edit` really writes files (no alias-collision denial)",
  { skip: gate(opencodeOk && Boolean(key), "opencode CLI + DeepSeek key") },
  async () => {
    // The v1 vocabulary listed `edit`/`write`/`patch` as separate tools;
    // v2 folds them into one `edit` action with last-match-wins, so the
    // trailing `patch` key silently denied what the user allowed. Shell is
    // denied here, so the only way the file can appear is the edit action
    // — the file on disk is the unforgeable proof.
    const h = await realHarness();
    const provider = await h.providers.create({
      name: "AF Real Edit",
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: key!,
    });
    const model = await h.models.create({ providerId: provider.id, name: "deepseek-chat" });
    const wsPath = mkdtempSync(join(tmpdir(), "af-v4-redit-"));
    const ws = await h.workspaces.create({ name: "v4-real-edit", type: "local", path: wsPath });
    const runtime = await h.runtimes.create({
      name: "v4-real-edit",
      kind: "opencode",
      env: { XDG_DATA_HOME: mkdtempSync(join(tmpdir(), "af-v4-edit-xdg-")) },
    });

    const { run } = await h.runService.submit({
      prompt: "Use your file editing tool to create a file named proof.txt in the workspace containing exactly: EDIT-OK",
      harness: runtime.id,
      modelId: model.id,
      workspaceId: ws.id,
      timeoutMs: RUN_TIMEOUT_MS,
      policy: { shell: "deny", toolPermissions: ["read", "edit"] },
    });
    const finished = await waitForRunReal(h.runService, run.id);
    assert.equal(finished.status, "completed", finished.error);
    const proof = join(wsPath, "proof.txt");
    assert.ok(existsSync(proof), "the allowlisted edit action really created the file");
    assert.match(readFileSync(proof, "utf8"), /EDIT-OK/);
  }
);

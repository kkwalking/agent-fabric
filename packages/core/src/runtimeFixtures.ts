/** Mutable adapter descriptors used only by core test fixtures. */
import { Store, newId } from "./store.js";
import { DomainError } from "./errors.js";
import { assertRuntimeExecutionAvailable, ProviderService, ModelService, now } from "./services.js";
import { isRetiredRuntime } from "./types.js";
import type { ID, Runtime, RuntimeKind } from "./types.js";

export interface NewRuntimeInput {
  name: string;
  kind: RuntimeKind;
  description?: string;
  cwd?: string;
  credentialSource?: Runtime["credentialSource"];
  defaultModelId?: ID;
  enabled?: boolean;
  /** See `Runtime.usableInTask`; defaults to the kind-level table below. */
  usableInTask?: boolean;
  capabilities?: Runtime["capabilities"];
  /** Explicit context window of the model this runtime runs (v9 §5). */
  contextWindow?: number;
  env?: Record<string, string>;
  secretIds?: ID[];
  config?: Record<string, unknown>;
}

/**
 * A Task is the unit of work and a runtime is how it runs, so every runtime a
 * user is meant to own is usable in a task. The exception is wiring, not
 * configuration: `mock` is the test double.
 *
 * This used to be a per-kind table the Runtimes page let a user override per
 * record — a switch that could only ever break things, since turning it off
 * removed the runtime from every composer.
 */
const USABLE_IN_TASK_BY_KIND: Record<RuntimeKind, boolean> = {
  opencode: true,
  pi: true,
  codex: true,
  "claude-code": true,
  dsh: true,
  mock: false,
  custom: true,
};

export function defaultUsableInTask(kind: Runtime["kind"]): boolean {
  return kind === "docker" ? false : USABLE_IN_TASK_BY_KIND[kind] ?? false;
}

function assertRuntimeInput(input: Partial<NewRuntimeInput>): void {
  const fields = input as Record<string, unknown>;
  if (fields.kind === "docker" || fields.containerized === true) {
    throw new DomainError("runtime-unavailable", "Container runtime execution has been retired. Choose a supported runtime.");
  }
  if (["containerized", "image", "command", "executionBackend", "networkPolicy", "filesystemPolicy", "resourceLimits"]
    .some((key) => Object.hasOwn(fields, key)) ||
    ["mountPath", "nativeStateMountPath", "containerCommand", "image"].some((key) => input.config && Object.hasOwn(input.config, key))) {
    throw new DomainError("config-invalid", "Container runtime configuration is no longer supported.");
  }
  if (Object.hasOwn(fields, "kind") && !Object.hasOwn(USABLE_IN_TASK_BY_KIND, input.kind ?? "")) {
    throw new DomainError("config-invalid", "Unsupported runtime kind.");
  }
}

export class RuntimeService {
  constructor(private store: Store) {}

  list(): Runtime[] {
    return this.store.list<Runtime>("runtimes");
  }

  enabled(): Runtime[] {
    return this.list().filter((r) => r.enabled && !isRetiredRuntime(r));
  }

  get(id: ID): Runtime | undefined {
    return this.store.get<Runtime>("runtimes", id);
  }

  async create(input: NewRuntimeInput): Promise<Runtime> {
    assertRuntimeInput(input);
    if (!input.kind) throw new DomainError("config-invalid", "A runtime needs a supported kind.");
    const runtime: Runtime = {
      id: newId("rt"),
      name: input.name,
      kind: input.kind,
      description: input.description,
      cwd: input.cwd,
      credentialSource: input.credentialSource,
      defaultModelId: input.defaultModelId,
      enabled: input.enabled ?? true,
      usableInTask: input.usableInTask ?? defaultUsableInTask(input.kind),
      capabilities: input.capabilities,
      contextWindow: input.contextWindow,
      env: input.env,
      secretIds: input.secretIds,
      config: input.config,
      createdAt: now(),
      updatedAt: now(),
    };
    return this.store.insert("runtimes", runtime);
  }

  async update(id: ID, patch: Partial<NewRuntimeInput>): Promise<Runtime | undefined> {
    this.assertNotRetired(id);
    assertRuntimeInput(patch);
    return this.store.update<Runtime>("runtimes", id, { ...patch, updatedAt: now() });
  }

  async remove(id: ID): Promise<boolean> {
    this.assertNotRetired(id);
    return this.store.remove("runtimes", id);
  }

  async setEnabled(id: ID, enabled: boolean): Promise<Runtime | undefined> {
    this.assertNotRetired(id);
    return this.store.update<Runtime>("runtimes", id, { enabled, updatedAt: now() });
  }

  private assertNotRetired(id: ID): void {
    const runtime = this.get(id);
    if (runtime && isRetiredRuntime(runtime)) assertRuntimeExecutionAvailable(runtime);
  }
}

export async function seedDefaults(store: Store): Promise<void> {
  // Existing installs (pre-v6/v7) get the harness-native local runtimes
  // seeded too — idempotent, keyed by kind.
  const existing = store.list<Runtime>("runtimes");
  const runtimeService = new RuntimeService(store);
  if (existing.length > 0) {
    if (!existing.some((r) => !isRetiredRuntime(r) && r.kind === "codex")) {
      await runtimeService.create({
        name: "Codex (ChatGPT)",
        kind: "codex",
        description: "Codex CLI on this machine — runs on its own ChatGPT login and subscription (no AgentFabric provider needed)",
        credentialSource: "harness-native",
        enabled: true,
        env: {},
      });
    }
    if (!existing.some((r) => !isRetiredRuntime(r) && r.kind === "claude-code")) {
      await runtimeService.create({
        name: "Claude Code (Claude.ai)",
        kind: "claude-code",
        description: "Claude Code CLI on this machine — runs on its own Claude.ai login and subscription (no AgentFabric provider needed)",
        credentialSource: "harness-native",
        enabled: true,
        env: {},
      });
    }
    if (!existing.some((r) => !isRetiredRuntime(r) && r.kind === "dsh")) {
      await runtimeService.create({
        name: "DSH (DeepSeek)",
        kind: "dsh",
        description: "DSH (DeepSeek Harness) headless CLI on this machine — runs one task per invocation on its own DeepSeek account and subscription (no AgentFabric provider needed)",
        credentialSource: "harness-native",
        enabled: true,
        env: {},
      });
    }
    // `usableInTask` is a property of the *kind* now, not of the record: a
    // Task is the unit of work and a runtime is how it runs, so the answer for
    // `codex` cannot differ between two codex records. The value is still
    // written into the record (reads never derive it), but it is seeded on
    // every boot rather than only when absent — otherwise a record written
    // under the old per-record toggle would keep answering "no" forever with
    // nothing in the UI left to change it.
    for (const r of existing) {
      if (isRetiredRuntime(r)) continue;
      const usable = defaultUsableInTask(r.kind);
      if (r.usableInTask !== usable) {
        await runtimeService.update(r.id, { usableInTask: usable });
      }
    }
    return;
  }

  const providerService = new ProviderService(store);
  const modelService = new ModelService(store);

  // A generic OpenAI-compatible provider with no key; users fill in their own.
  const provider = await providerService.create({
    name: "OpenAI",
    type: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
  });
  await modelService.create({ providerId: provider.id, name: "gpt-4o", alias: "gpt-4o", capabilities: ["chat", "vision"] });
  await modelService.create({ providerId: provider.id, name: "gpt-4o-mini", alias: "gpt-4o-mini", capabilities: ["chat", "vision"] });

  await runtimeService.create({
    name: "Mock Agent",
    kind: "mock",
    description: "Simulated agent runtime for demos and tests",
    enabled: true,
  });
  await runtimeService.create({
    name: "OpenCode",
    kind: "opencode",
    description: "OpenCode CLI agent (local)",
    enabled: true,
    env: {},
  });
  await runtimeService.create({
    name: "Pi Agent",
    kind: "pi",
    description: "Pi coding agent (local)",
    enabled: true,
    env: {},
  });
  // Codex Local (v6 §1): the user's own codex CLI + ChatGPT login. No
  // Provider/API key is configured or expected (v6 §2/§3).
  await runtimeService.create({
    name: "Codex (ChatGPT)",
    kind: "codex",
    description: "Codex CLI on this machine — runs on its own ChatGPT login and subscription (no AgentFabric provider needed)",
    credentialSource: "harness-native",
    enabled: true,
    env: {},
  });
  // Claude Code Local (v7 §1): the user's own claude CLI + Claude.ai
  // login. Same harness-native rules as Codex (v7 §2/§3).
  await runtimeService.create({
    name: "Claude Code (Claude.ai)",
    kind: "claude-code",
    description: "Claude Code CLI on this machine — runs on its own Claude.ai login and subscription (no AgentFabric provider needed)",
    credentialSource: "harness-native",
    enabled: true,
    env: {},
  });
  await runtimeService.create({
    name: "DSH (DeepSeek)",
    kind: "dsh",
    description: "DSH (DeepSeek Harness) headless CLI on this machine — runs one task per invocation on its own DeepSeek account and subscription (no AgentFabric provider needed)",
    credentialSource: "harness-native",
    enabled: true,
    env: {},
  });
}

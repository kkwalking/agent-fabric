import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { hostHarnessCatalog, validateNativeModel, type HarnessCatalog } from "./hostHarnesses.js";
import { Store, newId } from "./store.js";
import { DomainError } from "./errors.js";
import { SecretRedactor } from "./redaction.js";
import { EventBus } from "./eventbus.js";
import { isRetiredRuntime } from "./types.js";
import {
  ArtifactService,
  ModelService,
  ProfileService,
  ProviderService,
  RuntimeSessionService,
  SecretService,
  TaskService,
  WorkspaceService,
  assertRuntimeExecutionAvailable,
  now,
  sameResumeWorkspace,
  type NewTaskInput,
} from "./services.js";
import type {
  HarnessThreadDetail,
  HarnessThreadFilter,
  HarnessThreadItem,
  HarnessThreadSummary,
  ImportHarnessThreadInput,
  ImportHarnessThreadResult,
  LocalHarnessThreadSource,
  SyncHarnessThreadResult,
} from "./harnessThreads.js";
import {
  createHttpCompletionFn,
  generateHandoffSummary,
  HandoffBudgetExceededError,
  HANDOFF_GENERATION_BUDGET_MS,
  type CompletionFn,
} from "./handoffSummary.js";
import { HandoffService, buildAssistedHandoffContent, renderHandoffBody, renderHandoffPrompt } from "./handoff.js";
import { addUsage, emptyUsage, estimateCost } from "./cost.js";
import { buildProxyEnv } from "./proxy.js";
import { resolveRunConfig, type ResolvedRunConfig } from "./policy.js";
import {
  effectiveCapabilities,
  type ArtifactDraft,
  type AgentRuntimeAdapter,
  type HarnessAuthStatus,
  type RuntimeContext,
  type RuntimeRegistry,
  type RuntimeResult,
} from "./runtime.js";
import type {
  Artifact,
  EventType,
  ExecutionPolicy,
  Handoff,
  HandoffContent,
  HandoffContextWindowSource,
  HandoffGeneration,
  HandoffModelSource,
  HandoffTrigger,
  ID,
  LogLevel,
  Model,
  Provider,
  Run,
  RunContinuity,
  RunEvent,
  RunPhase,
  RunStatus,
  Runtime,
  RuntimeCapability,
  RuntimeSessionRef,
  Secret,
  Task,
  Usage,
  Workspace,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000; // 30 min safety net

/**
 * Turn grouping for a native thread (v6 §8): harness-provided boundaries
 * when available, else the flattened history split at each user message.
 */
function groupHarnessThreadTurns(detail: HarnessThreadDetail): Array<{ userText?: string; items: HarnessThreadItem[] }> {
  if (detail.turns && detail.turns.length > 0) return detail.turns;
  const turns: Array<{ userText?: string; items: HarnessThreadItem[] }> = [];
  for (const item of detail.items) {
    if (item.kind === "user-message") {
      turns.push({ userText: item.text, items: [] });
    } else {
      if (turns.length === 0) turns.push({ userText: undefined, items: [] });
      turns[turns.length - 1].items.push(item);
    }
  }
  if (turns.length === 0) turns.push({ userText: undefined, items: [] });
  return turns;
}

/* ------------------------------------------------------------------ */
/* Resume compatibility (v3 §13–§15)                                    */
/* ------------------------------------------------------------------ */

export interface ResumeCompatibility {
  compatible: boolean;
  /** Human-readable explanation, used verbatim in continuation results. */
  reason: string;
}

/** Native resume is bound to the original host harness and workspace. */
function evaluateResumeCompatibility(
  ref: RuntimeSessionRef,
  target: Runtime,
  caps: RuntimeCapability,
  workspaceId: ID | undefined,
  retiredSession: boolean
): ResumeCompatibility {
  // 1. Same harness.
  if (ref.runtimeKind !== target.kind) {
    return { compatible: false, reason: `different harness (${ref.runtimeKind} → ${target.kind})` };
  }
  // 2. Capability under the backend actually in use.
  if (!caps.supportsNativeResume) {
    return { compatible: false, reason: `${target.name} does not support native resume under the current execution mode` };
  }
  // 3. Valid reference.
  if (ref.status !== "active" || !ref.resumeSupported) {
    return { compatible: false, reason: `native session reference ${ref.nativeSessionRef} is not resumable` };
  }
  if (retiredSession) {
    return {
      compatible: false,
      reason: "This session ran in a retired container and cannot be resumed on this machine. Use a handoff to start a new session.",
    };
  }
  // 5. Same workspace.
  if (!sameResumeWorkspace(ref.workspaceId, workspaceId)) {
    return {
      compatible: false,
      reason: `workspace changed (${ref.workspaceId ?? "none"} → ${workspaceId ?? "none"}); native sessions stay bound to their workspace`,
    };
  }
  return { compatible: true, reason: `same harness (${target.kind}) + same workspace + host session` };
}

/**
 * A caller that owns a run outside the execution supervisor (the kanban board
 * runs a local CLI in a PTY and only records it here). Omitted fields are
 * derived from the Task exactly as for a supervisor run.
 */
export interface RecordedRunSpec extends RunSpec {
  /** Initial run status. Defaults to `pending`, like every other run. */
  status?: RunStatus;
  /** What the run is for (v12 §4.1); board runs are `development`. */
  purpose?: Run["purpose"];
  /** Harness name shown in run lists; the board uses the card's agent id. */
  runtimeName?: string;
}

/**
 * Everything needed to materialize one Run under an existing Task
 * (submit creates its own Task; continuation passes overrides here).
 */
export interface RunSpec {
  title?: string;
  harness?: ID;
  harnessModel?: string;
  modelId?: ID;
  workspaceId?: ID;
  profileId?: ID;
  env?: Record<string, string>;
  secretIds?: ID[];
  tools?: string[];
  timeoutMs?: number;
  policy?: ExecutionPolicy;
  inputInstruction?: string;
  /** The user's actual input (bare prompt, no handoff/system context — v5 §5). */
  userPrompt?: string;
  /** System instructions snapshotted from the agent profile (v4 §10). */
  systemInstructions?: string;
  continuity?: RunContinuity;
  previousHandoffId?: ID;
  runtimeSessionRefId?: ID;
  mcpContinuation?: Run["mcpContinuation"];
  /** Initial lifecycle phase, when the producer records one. */
  phase?: RunPhase;
}

/**
 * Per-run execution environment the platform provisioned outside the run
 * record (v11 §25/§26): skills / MCP paths and env, plus the descriptors the
 * runtime context exposes. Registered in memory right before execution —
 * provisioning is recreated on every attempt, so it never needs to persist.
 */
export interface RunExecutionExtras {
  env?: Record<string, string>;
  provisioning?: RuntimeContext["provisioning"];
}

/**
 * Aborts a run when its cumulative usage crosses an ExecutionPolicy
 * budget (model calls, tokens or cost). Best-effort: the abort signal is
 * observed by runtime adapters at their next await point.
 */
function enforcePolicyLimits(
  policy: ExecutionPolicy | undefined,
  usage: Usage,
  abort: (message: string) => void
): void {
  if (!policy) return;
  if (policy.maxModelCalls !== undefined && usage.modelRequests >= policy.maxModelCalls) {
    abort(`Policy limit exceeded: max model calls (${usage.modelRequests}/${policy.maxModelCalls})`);
    return;
  }
  if (policy.maxTokens !== undefined) {
    const tokens = usage.inputTokens + usage.outputTokens + (usage.cachedTokens ?? 0);
    if (tokens >= policy.maxTokens) {
      abort(`Policy limit exceeded: max tokens (${tokens}/${policy.maxTokens})`);
      return;
    }
  }
  if (policy.maxCost !== undefined && (usage.estimatedCost ?? 0) >= policy.maxCost) {
    abort(`Policy limit exceeded: max cost ($${(usage.estimatedCost ?? 0).toFixed(6)}/$${policy.maxCost.toFixed(6)})`);
  }
}

export interface SubmitResult {
  task: Task;
  run: Run;
}

/**
 * Raised when a handoff's context cannot be produced by the model: no
 * summarization model is configured, the provider call failed, or the
 * transcript could not be summarized. Recoverable — the caller may retry
 * with `allowDegradedHandoff`, which explicitly accepts a structured
 * digest in place of a model summary (recorded as
 * `generation.method: "heuristic"` so it is never mistaken for one).
 */
export class HandoffUnavailableError extends Error {
  readonly code = "handoff-unavailable";
  constructor(readonly reason: string, readonly detail?: string) {
    super(`Handoff context could not be generated: ${reason}${detail ? ` — ${detail}` : ""}`);
    this.name = "HandoffUnavailableError";
  }
}

/**
 * Raised when continuing would need a handoff that does not exist yet.
 *
 * A Handoff is an explicit action: it crosses from one native session to
 * another (usually a different harness), so it is only generated when the
 * user asks for it — never as a side effect of sending a message. A
 * continuation therefore has exactly two options: resume natively, or
 * consume a handoff that already exists (armed by the Handoff action, or
 * produced for the previous run). Anything else is this error, and the
 * client must generate the handoff first.
 *
 * Not to be confused with context compaction, which is the harness's own
 * intra-session summarization and never crosses a session boundary.
 */
export class HandoffRequiredError extends Error {
  readonly code = "handoff-required";
  constructor() {
    super(
      "This continuation needs a handoff context. A handoff is an explicit action — generate it first " +
        "(POST /api/tasks/:id/handoff, or continue with mode \"handoff\"), then send the message."
    );
    this.name = "HandoffRequiredError";
  }
}

/**
 * The target runtime is marked `usableInTask: false` — it may not execute
 * AgentFabric tasks (e.g. a discovery-only kind with no runner adapter).
 * Blocked at submit/continue time with a machine-readable code, never
 * surfaced later as a harness launch failure.
 */
export class RuntimeNotUsableError extends Error {
  readonly code = "runtime-not-usable";
  constructor(runtime: Runtime) {
    super(
      `Runtime "${runtime.name}" (${runtime.kind}) is not usable for tasks (usableInTask is disabled) — ` +
        "pick a usable runtime, or enable it on the Runtimes page."
    );
    this.name = "RuntimeNotUsableError";
  }
}

/**
 * A context window the runtime itself declares, if any (v9 §5). Explicit
 * capability metadata beats every configured fallback and is the only way a
 * harness-native target's real window can reach the handoff budget.
 */
export function declaredRuntimeContextWindow(runtime: Runtime | undefined): number | undefined {
  if (!runtime) return undefined;
  for (const value of [runtime.contextWindow, runtime.capabilities?.contextWindow, runtime.config?.contextWindow]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** Input for continuing an existing Task (spec v1 §15/§18/§20). */
export interface ContinueTaskInput {
  prompt: string;
  title?: string;
  /** Target runtime. Defaults to the task's runtime / the latest run's runtime. */
  harness?: ID;
  harnessModel?: string;
  modelId?: ID;
  /** Force `resume` or `handoff`; default `auto` decides by harness + capability. */
  mode?: "auto" | "resume" | "handoff" | "switch";
  /** Conversation turn the user saw when confirming a combination switch. */
  fromRunId?: ID;
  /** Start a fresh target session instead of resuming a compatible parked one. */
  freshSession?: boolean;
  /** Extra user notes folded into the handoff (spec v1 §7 User-provided). */
  userNotes?: string;
  /**
   * Accept a degraded handoff when the model summary is unavailable. Off
   * by default: the continuation fails with `HandoffUnavailableError`
   * instead of silently degrading, and the caller must ask the user.
   */
  allowDegradedHandoff?: boolean;
  workspaceId?: ID;
  profileId?: ID;
  env?: Record<string, string>;
  secretIds?: ID[];
  tools?: string[];
  timeoutMs?: number;
  policy?: ExecutionPolicy;
}

export interface ContinueResult {
  task: Task;
  run: Run;
  continuity: RunContinuity;
  /** Handoff created/used for this continuation (handoff continuity only). */
  handoff?: Handoff;
  /** Native session resumed by this run (resume continuity only). */
  runtimeSessionRef?: RuntimeSessionRef;
  /** Human-readable explanation of the resume-vs-handoff decision. */
  explanation: string;
}

/** Preview of what continuing a Task would do (spec v1 §18: clear UX). */
export interface ContinueOptions {
  task: Task;
  latestRun?: Run;
  currentRuntime?: { id: ID; name: string; kind: string };
  targetRuntime?: { id: ID; name: string; kind: string; capabilities: RuntimeCapability };
  resumeAvailable: boolean;
  parkedResumeAvailable?: boolean;
  /** A retired execution choice cannot default to a host runtime. */
  runtimeSelectionRequired?: boolean;
  suggestedMode: "resume" | "handoff";
  suggestedContinuity: RunContinuity;
  resumableSession?: RuntimeSessionRef;
  /** An explicitly requested handoff is armed: the next turn (any harness) consumes it as the sole context. */
  handoffReady: boolean;
  /**
   * A handoff already exists for the latest run (armed, or generated for
   * it): the continuation consumes it without generating anything. When
   * false and `suggestedContinuity` is `handoff`, the client must ask the
   * user to generate one — `continue` refuses to do it implicitly.
   */
  handoffAvailable: boolean;
  explanation: string;
}

/** Builds the one-off completion client used for compaction summarization. */
export type CompletionFactory = (opts: {
  provider: Provider;
  model: Model;
  apiKey?: string;
}) => CompletionFn;

interface ContinueExecutionOptions {
  signal?: AbortSignal;
  requireNativeResume?: boolean;
  nativeRunId?: ID;
  mcpContinuation?: NonNullable<Run["mcpContinuation"]> & {
    expectedSessionRefId: ID;
    originalMessage: string;
  };
}

export class RunService {
  private controllers = new Map<string, { controller: AbortController; reason: "cancel" | "timeout" | "policy" }>();
  private active = new Map<string, Promise<void>>();
  /**
   * Execution environments provisioned for a run that is about to start
   * (v11 §25/§26). Held in memory: provisioning is rebuilt for every attempt,
   * so nothing here needs to survive a restart.
   */
  private executionExtras = new Map<string, RunExecutionExtras>();
  /** In-flight handoff generations keyed by the previous run and its degradation policy, so the UI pre-generate and a racing continue share one result. */
  private handoffGenerations = new Map<string, Promise<Handoff>>();
  private continuingTasks = new Set<ID>();
  /**
   * Local harness thread sources (v6 §6–§8): read existing harness-native
   * threads (e.g. Codex threads created outside AgentFabric) for
   * discovery and adoption. Injected by the server/CLI; absent sources
   * simply disable those routes.
   */
  private threadSources: Partial<Record<string, LocalHarnessThreadSource>>;

  constructor(
    private store: Store,
    private bus: EventBus,
    private registry: RuntimeRegistry,
    private completionFactory: CompletionFactory = ({ provider, model, apiKey }) =>
      createHttpCompletionFn(provider, model, apiKey),
    threadSources: Partial<Record<string, LocalHarnessThreadSource>> = {},
    private harnessCatalog: HarnessCatalog = hostHarnessCatalog()
  ) {
    this.threadSources = threadSources;
  }

  /* ---------------- public API ---------------- */

  list(): Run[] {
    return this.store
      .list<Run>("runs")
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Run | undefined {
    return this.store.get<Run>("runs", id);
  }

  forTask(taskId: string): Run[] {
    return this.store
      .list<Run>("runs")
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async events(runId: string): Promise<RunEvent[]> {
    return this.store.readEvents(runId);
  }

  async logs(runId: string): Promise<string[]> {
    return (await this.events(runId))
      .filter((e) => e.type === "log" || e.type === "shell.output" || e.type === "agent.message")
      .map((e) => {
        const line = String(e.data?.line ?? e.data?.message ?? e.data?.text ?? e.data?.content ?? "");
        const prefix = e.type === "agent.message" ? "[agent] " : e.type === "shell.output" ? "[shell] " : "";
        return prefix + line;
      });
  }

  /* ---------------- supervisor-facing execution hooks (v11 §13–§15) ---------------- */

  /**
   * Creates a Run for an existing Task without executing it. The execution
   * supervisor prepares the workspace and source first, then calls
   * `executeRun` — the agent must never start before the working copy is on
   * the right branch (v11 §11).
   */
  async createRunForTask(task: Task, spec: RunSpec): Promise<Run> {
    if (this.continuingTasks.has(task.id)) {
      throw new DomainError("task-busy", "A message is already being sent for this task.");
    }
    this.continuingTasks.add(task.id);
    try {
      const harness = spec.harness ?? task.harness;
      const runtime = harness ? this.harnesses().get(harness) : undefined;
      if (!runtime) throw new DomainError("runtime-unavailable", "Choose a Harness before retrying.");
      this.assertRuntimeUsable(runtime);
      await this.harnesses().validateLaunch?.(runtime.kind, validateNativeModel(Object.hasOwn(spec, "harnessModel") ? spec.harnessModel : (spec.harness === undefined || spec.harness === task.harness ? task.harnessModel : undefined)));
      const workspaceId = spec.workspaceId ?? task.workspaceId;
      if (workspaceId) this.workspaceService().requireUsable(workspaceId);
      return await this.createRunFromTask(task, spec);
    } finally {
      this.continuingTasks.delete(task.id);
    }
  }

  /**
   * Creates a Run for an existing Task that someone else executes — the kanban
   * board runs its own CLI process and only needs the record. Unlike
   * `createRunForTask` this takes the initial status, purpose and harness name:
   * a board run starts life `running`, because the PTY/ACP child is the run.
   */
  async recordRunForTask(task: Task, spec: RecordedRunSpec): Promise<Run> {
    return this.createRunFromTask(task, spec);
  }

  /**
   * Appends one lifecycle event to a run this service did not execute
   * (a board run) and fans it out on the bus, so an attached Task view sees
   * the run start, phase changes and terminal status live.
   */
  async recordRunEvent(runId: ID, type: EventType, data: Record<string, unknown> = {}): Promise<void> {
    const event: RunEvent = {
      id: newId("evt"),
      runId,
      seq: this.store.nextSeq(),
      type,
      timestamp: new Date().toISOString(),
      data,
    };
    await this.store.appendEvent(event);
    this.bus.publish(event);
  }

  /** The adapter registered for a runtime kind (supervisor preflight). */
  adapterFor(kind: string): AgentRuntimeAdapter | undefined {
    return this.registry.get(kind);
  }

  /** Registers the provisioned execution environment for an upcoming run. */
  setExecutionExtras(runId: string, extras: RunExecutionExtras): void {
    this.executionExtras.set(runId, extras);
  }

  clearExecutionExtras(runId: string): void {
    this.executionExtras.delete(runId);
  }

  /**
   * Runs a Run that was created by `createRunForTask` (or by submit/continue,
   * which call it internally). Awaiting it resolves once the run reached a
   * terminal status — and rejects when the run could not even start (a
   * preamble throw, e.g. a refused secret scope), so the awaiting caller (the
   * execution supervisor) can classify the failure by its own domain code.
   */
  async executeRun(runId: string): Promise<void> {
    await this.execute(runId);
  }

  /** True while this run has an execution in flight in this process. */
  isExecuting(runId: string): boolean {
    return this.active.has(runId);
  }

  async submit(input: NewTaskInput, options?: { runId?: ID }): Promise<SubmitResult> {
    if (Object.hasOwn(input, "lifecycle")) {
      throw new DomainError("config-invalid", "Container task lifecycle configuration is no longer supported.");
    }
    const resolved = await this.resolveTask(input);
    this.assertProviderUsable(resolved.modelId);
    this.assertRuntimeUsable(resolved.harness ? this.harnesses().get(resolved.harness) : undefined);
    const task = await this.taskService().create(resolved);
    const profile = resolved.profileId ? this.profileService().get(resolved.profileId) : undefined;
    const run = await this.createRun(task, {
      continuity: "new",
      inputInstruction: task.prompt,
      userPrompt: task.prompt,
      profileId: resolved.profileId,
      systemInstructions: profile?.systemInstructions,
    }, options?.runId);
    void this.executeContained(run.id);
    return { task, run };
  }

  /**
   * A disabled provider must block new runs at creation time with a clear
   * error — never surface later as an auth/connection failure inside the
   * harness (v4 §5).
   */
  private assertProviderUsable(modelId: ID | undefined): void {
    if (!modelId) return;
    const model = this.modelService().get(modelId);
    if (!model) return;
    const provider = this.providerService().get(model.providerId);
    if (!provider) {
      throw new Error(`Model "${model.alias ?? model.name}" points at a missing provider — reconfigure the model before running`);
    }
    if (!provider.enabled) {
      throw new Error(
        `Provider "${provider.name}" is disabled — enable it before starting runs with model "${model.alias ?? model.name}"`
      );
    }
  }

  /**
   * A runtime marked `usableInTask: false` may not execute a task here
   * (e.g. discovery-only kinds without a runner adapter). Enforced at the
   * execution entry points — submit and continue — so the API cannot
   * bypass what the composers filter.
   */
  private assertRuntimeUsable(runtime: Runtime | undefined): void {
    if (!runtime) return;
    assertRuntimeExecutionAvailable(runtime);
    if (!runtime.usableInTask) throw new RuntimeNotUsableError(runtime);
  }

  /**
   * Continue an existing Task (spec v1 §15/§20).
   *
   * Same harness → native Resume (when the harness declares the
   * capability and a resumable session reference exists). Different
   * harness (or native resume impossible) → Handoff: a semantic work
   * handoff is generated and injected into the new harness's *new*
   * native session; the session itself is never migrated.
   */
  async continueTask(
    taskId: string,
    input: ContinueTaskInput,
    options?: ContinueExecutionOptions
  ): Promise<ContinueResult> {
    if (this.continuingTasks.has(taskId)) {
      throw new DomainError("task-busy", "A message is already being sent for this task.");
    }
    this.continuingTasks.add(taskId);
    try {
      return await this.sendContinuation(taskId, input, options);
    } finally {
      this.continuingTasks.delete(taskId);
    }
  }

  private async sendContinuation(
    taskId: ID,
    input: ContinueTaskInput,
    options?: ContinueExecutionOptions
  ): Promise<ContinueResult> {
    const task = this.taskService().get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!input.prompt?.trim()) throw new Error("prompt is required to continue a task");
    if (Object.hasOwn(input, "lifecycle")) {
      throw new DomainError("config-invalid", "Container task lifecycle configuration is no longer supported.");
    }

    const previousRuns = this.forTask(taskId);
    const previousRun = previousRuns[previousRuns.length - 1];
    if (previousRuns.some((run) => this.isExecuting(run.id) ||
        run.status === "pending" || run.status === "starting" || run.status === "running")) {
      throw new DomainError("task-busy", "Wait for the current turn before sending the next message.");
    }
    const switching = input.mode === "switch";
    if ((input.fromRunId !== undefined && input.fromRunId !== previousRun?.id) ||
        (switching && (!input.harness || !previousRun || !input.fromRunId ||
          input.harness === previousRun.harness || options?.requireNativeResume))) {
      throw new DomainError("task-state-invalid", "The conversation changed or the selected Harness is already active. Review it before sending again.");
    }
    const target = await this.pickTargetRuntime(task, input.harness);
    this.assertRuntimeUsable(target);
    const requestedModel = validateNativeModel(input.harnessModel);
    await this.harnesses().validateLaunch?.(target.kind, requestedModel);
    const adapter = this.registry.get(target.kind);
    const caps = effectiveCapabilities(adapter, target);

    const mcp = options?.mcpContinuation;
    if (mcp) {
      // validateLaunch may have awaited a host model/auth probe. Re-check the
      // live task and workspace immediately before committing a resumed run.
      const current = this.taskService().getLive(taskId);
      const currentRun = this.forTask(taskId).at(-1);
      if (!options?.requireNativeResume || !options.nativeRunId || input.mode !== "resume" ||
          !input.fromRunId || !input.workspaceId || current?.workspaceId !== input.workspaceId ||
          current.secretIds?.length || Object.keys(current.env ?? {}).length || current.metadata?.board ||
          (current.metadata?.delegationOwner !== undefined && current.metadata.delegationOwner !== mcp.owner) ||
          currentRun?.workspaceId !== input.workspaceId || currentRun.harness !== target.id ||
          currentRun.id !== input.fromRunId || currentRun.runtimeSessionRefId !== mcp.expectedSessionRefId) {
        throw new DomainError("task-state-invalid", "The conversation changed. Review it before sending again.");
      }
    }

    // Apply the agent profile's defaults (env/secrets/policy/model),
    // overridable by the explicit continuation input.
    const profile = input.profileId ? this.profileService().get(input.profileId) : undefined;
    const mergedEnv = { ...(profile?.env ?? {}), ...(input.env ?? {}) };
    const mergedSecretIds = [...new Set([...(input.secretIds ?? []), ...(profile?.secretIds ?? [])])];
    const mergedPolicy = input.policy ?? profile?.policy;
    // Harness-native targets (v6 §3) keep their own account/model — an
    // explicit AgentFabric model never rides along.
    const modelId = this.isHarnessNative(target) ? undefined : input.modelId ?? profile?.modelId ?? undefined;

    const previousRuntime = previousRun?.harness ? this.harnesses().get(previousRun.harness) : undefined;
    const sameHarness = previousRuntime?.kind === target.kind && !isRetiredRuntime(previousRuntime) &&
      !(previousRun && this.isRetiredRun(previousRun));
    const workspaceId = input.workspaceId ?? task.workspaceId ?? previousRun?.workspaceId;
    if (!this.isHarnessNative(target)) this.assertProviderUsable(input.modelId ?? profile?.modelId ?? task.modelId ?? previousRun?.modelId);
    if (workspaceId) this.workspaceService().requireUsable(workspaceId);
    // The candidate lookup filters by harness; every other dimension
    // (capability, state, workspace) is decided by the compatibility
    // gate so the blocking reason is always available for the result.
    const resumable = this.runtimeSessionService().latestResumable(taskId, target.kind);
    const resumeGate = resumable
      ? evaluateResumeCompatibility(resumable, target, caps, workspaceId, this.isRetiredSession(resumable))
      : undefined;
    const armed = this.armedHandoff(taskId);
    if (mcp && (armed || resumable?.id !== mcp.expectedSessionRefId)) {
      throw new DomainError("resume-unavailable", "The conversation has no compatible native session or has a pending handoff.");
    }
    // An explicitly requested handoff (the standalone Handoff action) is
    // harness-independent: the next turn consumes it as the *sole* context —
    // even on the same harness, where a native resume would otherwise win.
    const handoffArmed = Boolean(armed) && input.mode !== "resume";
    const forcedHandoff = input.mode === "handoff";
    if (input.mode === "resume" && ((previousRun && this.isRetiredRun(previousRun)) ||
        (resumable && this.isRetiredSession(resumable)))) {
      throw new DomainError("runtime-unavailable", "This session ran in a retired container. Use a handoff to start a new session.");
    }
    const resumePossible =
      sameHarness && Boolean(resumable && resumeGate?.compatible) && !forcedHandoff && !handoffArmed &&
      !this.failedParkedResume(previousRun);

    if (resumePossible) {
      /* ---------------- Resume: same harness, native session ---------------- */
      const ref = resumable!;
      const run = await this.createRunFromTask(task, {
        continuity: "resume",
        inputInstruction: input.prompt,
        userPrompt: mcp?.originalMessage ?? input.prompt,
        mcpContinuation: mcp && { owner: mcp.owner, fingerprint: mcp.fingerprint },
        harness: target.id,
        harnessModel: requestedModel,
        modelId,
        workspaceId,
        runtimeSessionRefId: ref.id,
        profileId: input.profileId,
        env: Object.keys(mergedEnv).length ? mergedEnv : undefined,
        secretIds: mergedSecretIds.length ? mergedSecretIds : undefined,
        tools: input.tools,
        timeoutMs: input.timeoutMs,
        policy: mergedPolicy,
        systemInstructions: profile?.systemInstructions,
      }, undefined, options?.nativeRunId);
      void this.executeContained(run.id);
      return {
        task,
        run,
        continuity: "resume",
        runtimeSessionRef: ref,
        explanation:
          `Resume: ${target.name} (${target.kind}) supports native session resume; ` +
          `continuing its native session ${ref.nativeSessionRef}. No handoff was created.`,
      };
    }

    if (options?.requireNativeResume) {
      throw new DomainError("resume-unavailable", "This operation requires a compatible native session; no handoff was started.");
    }

    // A parked session already has everything through its last native turn.
    // Only carry the intervening turns; never treat this as a full checkpoint.
    const parkedThrough = switching && input.freshSession !== true && resumable && resumeGate?.compatible && !handoffArmed
      ? this.parkedThrough(previousRuns, target.id, resumable)
      : undefined;
    /* ---------------- Handoff: semantic work handoff, new native session ---------------- */
    const handoff = await this.prepareHandoff(
      task,
      previousRun,
      previousRuntime,
      target,
      input,
      "continuation",
      options?.signal,
      parkedThrough?.id
    );
    options?.signal?.throwIfAborted();
    if (this.forTask(taskId).at(-1)?.id !== previousRun?.id) {
      throw new DomainError("task-state-invalid", "The conversation advanced while preparing the handoff. Review it before sending again.");
    }
    const rendered = renderHandoffPrompt(handoff, input.prompt);
    const run = await this.createRunFromTask(task, {
      continuity: parkedThrough ? "resume" : "handoff",
      runtimeSessionRefId: parkedThrough ? resumable?.id : undefined,
      inputInstruction: rendered,
      userPrompt: input.prompt,
      harness: target.id,
      harnessModel: requestedModel,
      modelId,
      workspaceId,
      previousHandoffId: handoff.id,
      profileId: input.profileId,
      env: Object.keys(mergedEnv).length ? mergedEnv : undefined,
      secretIds: mergedSecretIds.length ? mergedSecretIds : undefined,
      tools: input.tools,
      timeoutMs: input.timeoutMs,
      policy: mergedPolicy,
      systemInstructions: profile?.systemInstructions,
    }, undefined, options?.nativeRunId);
    // The next turn happened, so nothing is awaiting it any more: retire
    // every armed handoff of the task, which is the exit condition of the
    // invariant arming maintains. Retiring only the consumed record would
    // let an armed record left behind by another client (the flag is stored
    // state, so an older tab or CLI can leave one) be *resurrected* by this
    // turn and hijack a later one.
    for (const awaiting of this.handoffService().list({ taskId })) {
      if (awaiting.awaitingNextTurn) {
        await this.store.update<Handoff>("handoffs", awaiting.id, { awaitingNextTurn: false });
      }
    }
    void this.executeContained(run.id);
    const reason = parkedThrough
      ? `Resume: returned to ${target.name} with a handoff covering only the work since its last native turn.`
      : forcedHandoff
      ? `Handoff requested explicitly.`
      : handoffArmed
        ? `Handoff: a generated handoff context is pending — this turn starts a new session seeded with it as the only context, regardless of harness.`
        : sameHarness
          ? `Handoff: ${target.name} cannot natively resume (${resumeGate && !resumeGate.compatible ? resumeGate.reason : resumable ? "native resume not permitted" : "no resumable session reference found"}); a new native session is created and continues from the handoff.`
          : `Handoff: switching harness ${previousRuntime?.name ?? previousRuntime?.kind ?? "(unknown)"} → ${target.name} (${target.kind}); sessions are not migrated across harnesses — the new harness starts its own new native session from the handoff.`;
    return { task, run, continuity: parkedThrough ? "resume" : "handoff", handoff,
      runtimeSessionRef: parkedThrough ? resumable : undefined, explanation: reason };
  }

  private failedParkedResume(run?: Run): boolean {
    return Boolean(run && run.status !== "completed" && run.previousHandoffId &&
      this.handoffService().get(run.previousHandoffId)?.generation?.parkedThroughRunId);
  }

  private parkedThrough(previousRuns: Run[], harness: ID, ref: RuntimeSessionRef): Run | undefined {
    return previousRuns.find((run) => run.id === ref.runId && run.status === "completed" &&
      run.harness === harness && run.runtimeSessionRefId === ref.id);
  }

  /** Preview the resume/handoff decision for a task (used by UI/CLI). */
  continueOptions(taskId: string, harness?: ID): ContinueOptions {
    const task = this.taskService().get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const previousRuns = this.forTask(taskId);
    const previousRun = previousRuns[previousRuns.length - 1];
    const previousRuntime = previousRun?.harness ? this.harnesses().get(previousRun.harness) : undefined;
    // Same fallback order as pickTargetRuntime: explicit > latest run's
    // runtime > task default > first enabled runtime. The latest run wins
    // over the task's original default: after a mid-task harness switch,
    // "continue" means the harness the work just happened on — an untouched
    // continue must not silently jump back to the task's birth harness and
    // turn a plain resume into a cross-harness handoff request.
    const targetId = harness ?? previousRun?.harness ?? task.harness ?? this.harnesses().enabled()[0]?.id;
    const target = targetId ? this.harnesses().get(targetId) : undefined;
    const adapter = target ? this.registry.get(target.kind) : undefined;
    const caps = effectiveCapabilities(adapter, target);
    const workspaceId = task.workspaceId ?? previousRun?.workspaceId;
    const resumable = target ? this.runtimeSessionService().latestResumable(taskId, target.kind) : undefined;
    const resumeGate = resumable && target
      ? evaluateResumeCompatibility(resumable, target, caps, workspaceId, this.isRetiredSession(resumable))
      : undefined;
    const previousRetired = previousRun && this.isRetiredRun(previousRun);
    const sameHarness = previousRuntime && target && previousRuntime.kind === target.kind &&
      !isRetiredRuntime(previousRuntime) && !previousRetired;
    const handoffReady = Boolean(this.armedHandoff(taskId));
    const targetRetired = target ? isRetiredRuntime(target) : false;
    const runtimeSelectionRequired = !harness && (targetRetired || Boolean(previousRetired) || !!previousRun && !previousRun.harness);
    const workspace = workspaceId ? this.workspaceService().get(workspaceId) : undefined;
    const unavailable = targetRetired
      ? `Runtime "${target?.name}" used retired container execution. Choose a supported runtime.`
      : runtimeSelectionRequired ? "The previous run has no supported execution target. Choose a Harness."
      : workspace?.type === "volume" ? "This task uses a retired container workspace. Choose a local directory." : undefined;
    const resumeAvailable = !unavailable && Boolean(sameHarness && resumable && resumeGate?.compatible) && !handoffReady &&
      !this.failedParkedResume(previousRun);
    const suggestedMode: "resume" | "handoff" = resumeAvailable ? "resume" : "handoff";

    const explanation = handoffReady
      ? `Handoff: a generated handoff context is ready — the next turn (any harness) starts a fresh session seeded with it as the only context.`
      : resumeAvailable
        ? `Resume: same harness (${target?.name}) with a resumable native session (${resumable?.nativeSessionRef}).`
        : previousRun
          ? target && previousRuntime?.kind !== target.kind
            ? `Handoff: harness changes ${previousRuntime?.name ?? previousRuntime?.kind ?? "(unknown)"} → ${target?.name}; no session migration, the handoff plus the shared workspace carry the context.`
            : `Handoff: ${target?.name ?? "target runtime"} cannot natively resume${resumeGate && !resumeGate.compatible ? ` (${resumeGate.reason})` : ""}; continuing via a handoff into a new native session.`
          : "New task: no previous run yet — the first run starts a fresh session.";
    const noAdapter =
      target != null && !adapter
        ? " Warning: no runtime adapter is registered for this kind — the run will fail until one is available."
        : "";

    return {
      task,
      latestRun: previousRun,
      currentRuntime: previousRuntime ? { id: previousRuntime.id, name: previousRuntime.name, kind: previousRuntime.kind } : undefined,
      targetRuntime: target ? { id: target.id, name: target.name, kind: target.kind, capabilities: caps } : undefined,
      resumeAvailable,
      parkedResumeAvailable: Boolean(!unavailable && !sameHarness && !handoffReady &&
        previousRun && !previousRetired && target && resumable && resumeGate?.compatible &&
        this.parkedThrough(previousRuns, target.id, resumable)),
      runtimeSelectionRequired: runtimeSelectionRequired || undefined,
      suggestedMode,
      suggestedContinuity: resumeAvailable ? "resume" : previousRun ? "handoff" : "new",
      resumableSession: resumable,
      handoffReady,
      handoffAvailable: Boolean(previousRun && this.latestHandoffFrom(previousRun.id)),
      explanation: unavailable ?? explanation + noAdapter,
    };
  }

  async cancel(runId: string): Promise<Run | undefined> {
    const run = this.get(runId);
    if (!run) return undefined;
    if (!["pending", "starting", "running"].includes(run.status)) {
      return run;
    }
    const entry = this.controllers.get(runId);
    if (entry) {
      entry.reason = "cancel";
      entry.controller.abort();
    } else {
      // Not started yet — mark cancelled immediately.
      await this.finish(runId, "cancelled", "Cancelled by user", emptyUsage());
    }
    return this.get(runId);
  }

  /* ---------------- internals ---------------- */

  private taskService() {
    return new TaskService(this.store);
  }
  private artifactService() {
    return new ArtifactService(this.store);
  }
  harnesses(): HarnessCatalog {
    return this.harnessCatalog;
  }
  private modelService() {
    return new ModelService(this.store);
  }
  private providerService() {
    return new ProviderService(this.store);
  }
  private workspaceService() {
    return new WorkspaceService(this.store);
  }
  private secretService() {
    return new SecretService(this.store);
  }
  private profileService() {
    return new ProfileService(this.store);
  }
  private runtimeSessionService() {
    return new RuntimeSessionService(this.store);
  }
  /**
   * A native session created inside a retired container has no local process
   * to resume. The container marker is kept on old records only; it marks the
   * record as history, never as an executable handle.
   */
  private isRetiredSession(ref: RuntimeSessionRef): boolean {
    if (this.harnesses().validateLaunch && (!ref.harness || ref.harness !== ref.runtimeKind)) return true;
    const runtime = ref.harness ? this.harnesses().get(ref.harness) : undefined;
    return ref.runtimeKind === "docker" || (runtime ? isRetiredRuntime(runtime) : false);
  }

  private isRetiredRun(run: Run): boolean {
    if (this.harnesses().validateLaunch && (!run.harness || !this.harnesses().get(run.harness))) return true;
    const runtime = run.harness ? this.harnesses().get(run.harness) : undefined;
    if (runtime && isRetiredRuntime(runtime)) return true;
    const ref = run.runtimeSessionRefId ? this.runtimeSessionService().get(run.runtimeSessionRefId) : undefined;
    return ref ? this.isRetiredSession(ref) : false;
  }

  assertRunExecutionAvailable(run: Run): void {
    if (this.isRetiredRun(run)) {
      throw new DomainError("runtime-unavailable", "This run has a retired execution binding. Start a new run with a supported Harness.");
    }
    const runtime = run.harness ? this.harnesses().get(run.harness) : undefined;
    if (runtime) assertRuntimeExecutionAvailable(runtime);
    if (run.workspaceId) this.workspaceService().requireUsable(run.workspaceId);
  }

  private handoffService() {
    return new HandoffService(this.store);
  }

  /**
   * The handoff armed for this task's next turn — the one an explicit
   * Handoff action pre-generated and the next message must consume as its
   * sole context.
   *
   * The flag lives on the handoff record (`awaitingNextTurn`) because *it*
   * is what the next turn consumes. A run's `generatedHandoffId` only says
   * which handoff was generated from that run: it is history, it is
   * written on whichever path happened to produce a handoff (so a run that
   * generated one last week keeps it), and it can name a record that has
   * since been discarded. Deriving "is a handoff armed?" from it made the
   * armed handoff invisible the moment the page that requested it was
   * gone — the thread showed no handoff and the next message resumed the
   * native session instead of using it.
   *
   * A task has one next turn, so at most one handoff is armed; arming a
   * new one disarms the previous (see `generateHandoff`).
   */
  private armedHandoff(taskId: ID): Handoff | undefined {
    return this.handoffService()
      .list({ taskId })
      .find((h) => h.awaitingNextTurn);
  }

  /**
   * The newest handoff generated from a run — the cached summary a
   * continuation of that run reuses instead of summarizing the same runs
   * again.
   */
  private latestHandoffFrom(runId: ID): Handoff | undefined {
    return this.handoffService().list({ runId }).find((handoff) => !handoff.generation?.parkedThroughRunId);
  }

  /** Low-level event write used by lease callbacks (outside a run ctx). */
  private async emitRunEvent(runId: string, type: EventType, data: Record<string, unknown>): Promise<void> {
    const run = this.get(runId);
    const event: RunEvent = {
      id: newId("evt"),
      runId,
      seq: this.store.nextSeq(),
      type,
      timestamp: now(),
      data,
      source: "core",
    };
    await this.store.appendEvent(event);
    if (run) {
      run.eventCount += 1;
      run.updatedAt = now();
      await this.store.commit();
    }
    this.bus.publish(event);
  }

  /** Resolve profile/runtime/model/workspace defaults into a concrete task. */
  private async resolveTask(input: NewTaskInput): Promise<NewTaskInput> {
    const profile = input.profileId ? this.profileService().get(input.profileId) : undefined;
    const workspace = input.workspaceId ? this.workspaceService().requireUsable(input.workspaceId) : undefined;
    const harness = input.harness ?? profile?.harness ?? workspace?.harness ??
      (this.harnesses().validateLaunch ? undefined : this.harnesses().enabled()[0]?.id);
    if (!harness && this.harnesses().validateLaunch) {
      throw new DomainError("runtime-unavailable", "Choose a Harness on the execution host.");
    }
    const runtime = harness ? this.harnesses().get(harness) : undefined;
    if (runtime) assertRuntimeExecutionAvailable(runtime);
    if (!runtime && harness) throw new DomainError("runtime-unavailable", `Harness not found: ${harness}`);
    // Harness-native runtimes (v6 §3) never bind an AgentFabric Model —
    // they run on the harness's own account and default model (Codex +
    // ChatGPT), so no model default is injected and any explicit modelId
    // is dropped rather than silently misleading the run record.
    const harnessModel = validateNativeModel(input.harnessModel === null ? undefined : input.harnessModel ?? (input.harness === undefined || input.harness === workspace?.harness ? workspace?.harnessModel : undefined));
    if (runtime) await this.harnesses().validateLaunch?.(runtime.kind, harnessModel);
    const modelId = this.isHarnessNative(runtime)
      ? undefined
      : input.modelId ?? profile?.modelId ?? runtime?.defaultModelId ?? this.modelService().list().find((m) => m.enabled)?.id;

    let workspaceId = input.workspaceId;
    if (!workspaceId && profile?.workspaceConfig) {
      if (profile.workspaceConfig.type === "volume") {
        throw new DomainError("workspace-unavailable", "This profile uses a retired container workspace. Choose a local directory.");
      }
      const ws = await this.workspaceService().ensureExists({
        name: profile.workspaceConfig.name ?? `${profile.name} workspace`,
        type: "local",
        path: profile.workspaceConfig.path,
      });
      workspaceId = ws.id;
    }

    const mergedEnv: Record<string, string> = {
      ...(runtime?.env ?? {}),
      ...(profile?.env ?? {}),
      ...(input.env ?? {}),
    };
    const secretIds = [...new Set([...(input.secretIds ?? []), ...(profile?.secretIds ?? []), ...(runtime?.secretIds ?? [])])];
    const policy = input.policy ?? profile?.policy;
    // Tool allowlist is the union of policy permissions, profile tools and
    // task tools (v4 §11) — runtime adapters enforce it uniformly.
    const tools = [...new Set([...(policy?.toolPermissions ?? []), ...(profile?.tools ?? []), ...(input.tools ?? [])])];
    const mergedPolicy: ExecutionPolicy | undefined = tools.length
      ? { ...(policy ?? {}), toolPermissions: tools }
      : policy;

    return {
      ...input,
      harness,
      harnessModel,
      modelId,
      workspaceId,
      env: mergedEnv,
      secretIds,
      tools,
      policy: mergedPolicy,
    };
  }

  private async createRun(task: Task, extra: RunSpec = {}, runId?: ID): Promise<Run> {
    return this.createRunFromTask(task, extra, task.prompt, runId);
  }

  /** Creates a Run for an existing Task (used by submit & continueTask). */
  private async createRunFromTask(task: Task, extra: RunSpec = {}, fallbackInstruction?: string, runId?: ID): Promise<Run> {
    const harness = extra.harness ?? task.harness;
    const harnessModel = Object.hasOwn(extra, "harnessModel") || (extra.harness !== undefined && extra.harness !== task.harness)
      ? extra.harnessModel : task.harnessModel;
    const runtime = harness ? this.harnesses().get(harness) : undefined;
    const modelId = this.isHarnessNative(runtime) ? undefined : extra.modelId ?? task.modelId;
    const model = modelId ? this.modelService().get(modelId) : undefined;
    const provider = model ? this.providerService().get(model.providerId) : undefined;
    // `status`/`purpose`/`runtimeName` come from `RecordedRunSpec`: absent on
    // every supervisor run, which keeps `pending` and the derived harness name.
    const recorded = extra as RecordedRunSpec;
    const run: Run = {
      id: runId ?? newId("run"),
      taskId: task.id,
      taskTitle: extra.title ?? task.title,
      status: recorded.status ?? "pending",
      purpose: recorded.purpose,
      phase: extra.phase,
      harness,
      harnessModel,
      runtimeName: recorded.runtimeName ?? runtime?.name,
      modelId,
      modelName: harnessModel ?? model?.alias ?? model?.name,
      providerId: provider?.id,
      workspaceId: extra.workspaceId ?? task.workspaceId,
      inputInstruction: extra.inputInstruction ?? fallbackInstruction ?? task.prompt,
      userPrompt: extra.userPrompt ?? (extra.inputInstruction ? undefined : fallbackInstruction ?? task.prompt),
      systemInstructions: extra.systemInstructions,
      continuity: extra.continuity ?? "new",
      mcpContinuation: extra.mcpContinuation,
      previousHandoffId: extra.previousHandoffId,
      runtimeSessionRefId: extra.runtimeSessionRefId,
      profileId: extra.profileId,
      env: extra.env,
      secretIds: extra.secretIds,
      tools: extra.tools,
      timeoutMs: extra.timeoutMs,
      policy: extra.policy,
      artifactIds: [],
      eventCount: 0,
      createdAt: now(),
      updatedAt: now(),
    };
    await this.store.insert("runs", run);
    return run;
  }

  /**
   * Target runtime for continuing a task: the explicit choice wins; else the
   * latest run's runtime (a mid-task harness switch makes THAT harness the
   * natural continuation — an untouched continue must not jump back to the
   * task's birth harness and demand a cross-harness handoff); else the
   * task's default; else the first enabled runtime.
   */
  private async pickTargetRuntime(task: Task, harness?: ID): Promise<Runtime> {
    const runs = this.forTask(task.id);
    let lastRunRuntimeId: ID | undefined;
    for (let i = runs.length - 1; i >= 0; i--) {
      if (runs[i].harness) {
        lastRunRuntimeId = runs[i].harness;
        break;
      }
    }
    const id = harness ?? lastRunRuntimeId ?? task.harness;
    const runtime = id ? this.harnesses().get(id) : undefined;
    const lastRun = runs.at(-1);
    if (!harness && lastRun && (!lastRun.harness || this.isRetiredRun(lastRun))) {
      throw new DomainError("runtime-unavailable", "The previous run has no supported execution target. Choose a Harness.");
    }
    if (!runtime) {
      // An explicit choice that does not resolve is an error, not a hint:
      // silently running a different harness would produce a run that is
      // not the one the caller asked for (or, worse, a cross-harness
      // handoff to a runtime the user never picked). Only the implicit
      // fallbacks (a deleted last-run/task runtime) may degrade to the
      // first enabled runtime.
      if (harness) throw new DomainError("runtime-unavailable", `Harness not found: ${harness}`);
      const fallback = this.harnesses().enabled()[0];
      if (!fallback) throw new Error("No enabled runtime available to continue this task");
      return fallback;
    }
    return runtime;
  }

  /**
   * True when the runtime authenticates with its own harness-native
   * account (v6 §2/§3): the runtime record or the adapter declares
   * `harness-native`, e.g. Codex Local with its ChatGPT login.
   */
  private isHarnessNative(runtime: Runtime | undefined): boolean {
    if (!runtime) return false;
    if (runtime.credentialSource === "harness-native") return true;
    if (runtime.credentialSource === "agentfabric") return false;
    return this.registry.get(runtime.kind)?.credentialSource === "harness-native";
  }

  /**
   * Resolve the Handoff mediating a cross-session continuation: reuse the
   * handoff already attached to the previous run, or generate one — the
   * latter only for an explicit request (`mode: "handoff"`), never as a
   * side effect of sending a message (`HandoffRequiredError` otherwise).
   * User notes are folded in (spec v1 §7).
   */
  private async prepareHandoff(
    task: Task,
    previousRun: Run | undefined,
    previousRuntime: Runtime | undefined,
    target: Runtime | undefined,
    input: ContinueTaskInput,
    trigger: HandoffTrigger,
    signal?: AbortSignal,
    parkedThroughRunId?: ID
  ): Promise<Handoff> {
    const handoffService = this.handoffService();

    if (!previousRun) {
      // No previous run: still record a handoff so the context trail is explicit.
      const content: HandoffContent = {
        originalTask: `#${task.title}: ${task.prompt}`,
        currentObjective: input.title ?? task.title,
        notesForNextAgent: "No previous run exists; this is the task's original brief.",
      };
      return handoffService.create({
        taskId: task.id,
        fromRunId: "none",
        fromRuntimeName: previousRuntime?.name,
        fromRuntimeKind: previousRuntime?.kind,
        toHarness: target?.id,
        toRuntimeName: target?.name,
        toRuntimeKind: target?.kind,
        source: "agentfabric",
        generation: { method: "brief", trigger },
        content,
        userNotes: input.userNotes,
        workspaceId: task.workspaceId,
      });
    }

    // Reuse the newest handoff already generated from this run instead of
    // summarizing it again — a pre-generated (armed or targeted) handoff is
    // exactly this run's cached summary.
    const notes = input.userNotes?.trim();
    let handoff = parkedThroughRunId
      ? handoffService.list({ runId: previousRun.id }).find((h) =>
          h.generation?.parkedThroughRunId === parkedThroughRunId && h.toHarness === target?.id &&
          h.userNotes === notes && (h.generation.method !== "heuristic" || input.allowDegradedHandoff === true))
      : this.latestHandoffFrom(previousRun.id);
    if (input.mode === "switch" && handoff?.generation?.method === "heuristic" &&
        !handoff.awaitingNextTurn && input.allowDegradedHandoff !== true) handoff = undefined;

    if (!handoff) {
      // Handoff vs context compaction: a handoff crosses from one native
      // session to another and is an explicit user action. Sending a
      // message must never trigger one as a side effect, so the only
      // implicit paths are resume and consuming an existing handoff
      // (handled above). Sending with an explicit switch selection also
      // authorizes this one handoff; a regular send still cannot generate one.
      if (input.mode !== "handoff" && input.mode !== "switch") throw new HandoffRequiredError();
      // Concurrent callers (UI pre-generate + a racing continue) share one
      // generation so only one summary is produced and one record stored.
      // The degradation policy AND the notes are part of the key: two callers
      // with different notes need different budgets, and a caller that accepts
      // a digest must not inherit a strict caller's rejection (and vice versa).
      const allowDegraded = input.allowDegradedHandoff === true;
      const key = JSON.stringify([previousRun.id, parkedThroughRunId, target?.id, input.harnessModel, allowDegraded, notes]);
      let pending = this.handoffGenerations.get(key);
      if (!pending) {
        pending = this.generateAndStoreHandoff(
          task,
          previousRun,
          previousRuntime,
          target,
          this.targetModelIdFor(target, input),
          allowDegraded,
          trigger,
          notes,
          signal,
          parkedThroughRunId,
          input.mode === "switch"
        );
        this.handoffGenerations.set(key, pending);
        pending.catch(() => {}).finally(() => this.handoffGenerations.delete(key));
      }
      handoff = await pending;
    }

    // A freshly generated handoff already carries the notes (and budgeted for
    // them); only a REUSED handoff needs them attached here.
    if (notes && handoff.userNotes !== notes) {
      handoff = (await handoffService.addUserNotes(handoff.id, notes)) ?? handoff;
    }

    // Point the handoff at the concrete target runtime. A pre-generation
    // without an explicit target stays harness-agnostic.
    if (!target) return handoff;
    handoff = (await this.store.update<Handoff>("handoffs", handoff.id, {
      toHarness: target.id,
      toRuntimeName: target.name,
      toRuntimeKind: target.kind,
    })) ?? handoff;
    return handoff;
  }

  /** Generate the context bundle, store it as this run's handoff, and announce it. */
  private async generateAndStoreHandoff(
    task: Task,
    previousRun: Run,
    previousRuntime: Runtime | undefined,
    target: Runtime | undefined,
    targetModelId: ID | undefined,
    allowDegraded: boolean,
    trigger: HandoffTrigger,
    userNotes: string | undefined,
    signal?: AbortSignal,
    parkedThroughRunId?: ID,
    allowVerbatimWithoutModel = false
  ): Promise<Handoff> {
    const handoffService = this.handoffService();
    const artifacts = this.artifactService().list(previousRun.id);
    const generated = await this.generateHandoffContent(
      task,
      previousRun,
      previousRuntime,
      target,
      targetModelId,
      artifacts,
      allowDegraded,
      userNotes,
      signal,
      parkedThroughRunId,
      allowVerbatimWithoutModel
    );
    // The generation's provenance is written once and carried by both the
    // record and the `handoff.generated` event, so the handoff page and the
    // task timeline can never disagree about how it was produced.
    const generation: HandoffGeneration = {
      method: generated.method,
      trigger,
      ...(parkedThroughRunId ? { parkedThroughRunId } : {}),
      ...(generated.detail ? { detail: generated.detail } : {}),
      ...(generated.chunks ? { chunks: generated.chunks } : {}),
      ...(generated.model ? { modelId: generated.model.id, modelName: generated.model.name } : {}),
      ...(generated.providerName ? { providerName: generated.providerName } : {}),
      ...(generated.modelSource ? { modelSource: generated.modelSource } : {}),
      ...(generated.coveredRunIds.length ? { coveredRunIds: generated.coveredRunIds } : {}),
      durationMs: generated.durationMs,
      ...(generated.usage ? { usage: generated.usage } : {}),
    };
    const handoff = await handoffService.create({
      taskId: task.id,
      fromRunId: previousRun.id,
      fromHarness: previousRuntime?.id,
      fromRuntimeName: previousRuntime?.name,
      fromRuntimeKind: previousRuntime?.kind,
      toHarness: target?.id,
      toRuntimeName: target?.name,
      toRuntimeKind: target?.kind,
      source: "agentfabric",
      generation,
      content: generated.content,
      ...(userNotes ? { userNotes } : {}),
      workspaceId: previousRun.workspaceId,
      artifactIds: artifacts.map((a) => a.id),
    });
    await this.emitRunEvent(previousRun.id, "handoff.generated", {
      handoffId: handoff.id,
      source: "agentfabric",
      ...generation,
      ...(target ? { toRuntime: target.name } : {}),
    });
    // The run keeps pointing at the handoff generated from it (the run
    // inspector shows it); decisions never read it back (see `armedHandoff`).
    if (!parkedThroughRunId) {
      await this.store.update<Run>("runs", previousRun.id, { generatedHandoffId: handoff.id, updatedAt: now() });
    }
    return handoff;
  }

  /**
   * Pre-generate the task's handoff without starting a run — the standalone
   * Handoff action. With no explicit harness the summary is harness-
   * agnostic and armed (`awaitingNextTurn`): the next turn consumes it as
   * its sole context on whichever harness that turn runs on, instead of
   * resuming a native session. An in-flight generation is awaited, not
   * doubled, and an existing summary is reused.
   *
   * This is an *explicit* request, so it never degrades by default: if the
   * model summary is unavailable it throws `HandoffUnavailableError`.
   * System callers that must not be blocked (thread adoption) pass
   * `allowDegraded`; a caller `signal` cancels the generation when the
   * client disconnects.
   */
  async generateHandoff(
    taskId: ID,
    harness?: ID,
    options?: { allowDegraded?: boolean; signal?: AbortSignal; userNotes?: string }
  ): Promise<Handoff> {
    const task = this.taskService().get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const previousRuns = this.forTask(taskId);
    const previousRun = previousRuns[previousRuns.length - 1];
    if (!previousRun) throw new Error(`No run to hand off from for task: ${taskId}`);
    const previousRuntime = previousRun.harness ? this.harnesses().get(previousRun.harness) : undefined;
    const target = harness ? await this.pickTargetRuntime(task, harness) : undefined;
    if (target) assertRuntimeExecutionAvailable(target);
    // prompt is unused on this path: a previous run always exists, so only
    // userNotes/title are read by prepareHandoff.
    const handoff = await this.prepareHandoff(
      task,
      previousRun,
      previousRuntime,
      target,
      {
        prompt: "",
        // The standalone action is itself the explicit handoff request.
        mode: "handoff",
        allowDegradedHandoff: options?.allowDegraded === true,
        userNotes: options?.userNotes,
      },
      // Without a target harness this is the user asking for a handoff; with
      // one it is a pre-generation cached for that harness (Continue with X,
      // thread adoption).
      harness ? "targeted" : "explicit",
      options?.signal
    );
    // Arm only the standalone, harness-agnostic generation. An explicitly
    // targeted pre-generation (thread adoption, CLI) stays a plain cached
    // summary for that runtime — it must not hijack a same-harness resume.
    if (!harness) {
      // Arming replaces whatever was armed before: a task has exactly one
      // next turn, so exactly one handoff can be waiting for it. Without
      // this, every extra click left another `awaitingNextTurn` record
      // behind — invisible ones that no turn would ever consume.
      for (const other of this.handoffService().list({ taskId })) {
        if (other.awaitingNextTurn && other.id !== handoff.id) {
          await this.store.update<Handoff>("handoffs", other.id, { awaitingNextTurn: false });
        }
      }
      return (await this.store.update<Handoff>("handoffs", handoff.id, { awaitingNextTurn: true })) ?? handoff;
    }
    return handoff;
  }

  /* ---------------- local harness threads (v6 §6–§8) ---------------- */

  /** Live harness-native auth check (v6 §2); null when the adapter has none. */
  async harnessAuthStatus(kind: string): Promise<HarnessAuthStatus | null> {
    const check = this.registry.get(kind)?.checkAuth;
    return check ? await check() : null;
  }

  private threadSource(kind: string): LocalHarnessThreadSource {
    const source = this.threadSources[kind];
    if (!source) throw new Error(`No local thread source registered for runtime kind "${kind}"`);
    return source;
  }

  /**
   * Lists existing local threads of a harness (v6 §6), newest first,
   * optionally narrowed to a workspace cwd. Threads already adopted into
   * a task are flagged so the UI can say "already in AgentFabric".
   */
  async listHarnessThreads(kind: string, filter: HarnessThreadFilter = {}): Promise<HarnessThreadSummary[]> {
    const threads = await this.threadSource(kind).listThreads(filter);
    // Adoption marker: task metadata { harness, threadId } (set by import).
    // Live tasks only — a soft-deleted task must not claim a thread.
    const adopted = new Map<string, ID>();
    for (const task of this.taskService().list({ deleted: false })) {
      const meta = task.metadata ?? {};
      if (meta.importedFromHarness === kind && typeof meta.importedThreadId === "string") {
        adopted.set(meta.importedThreadId, task.id);
      }
    }
    return threads.map((t) => {
      const taskId = adopted.get(t.id);
      return taskId ? { ...t, adopted: true, adoptedTaskId: taskId } : t;
    });
  }

  /** Reads an existing harness-native thread (v6 §7) — no model request. */
  async readHarnessThread(kind: string, threadId: string): Promise<HarnessThreadDetail> {
    return this.threadSource(kind).readThread(threadId);
  }

  /** Build a scoped handoff without importing, launching or arming a session. */
  async exportNativeHandoff(
    { workspaceId, harness, sessionId, sessionPath, targetHarness }: {
      workspaceId: ID; harness: string; sessionId?: string; sessionPath?: string; targetHarness?: string;
    },
    { signal, includeSourceWorkingDirectory = false }: { signal?: AbortSignal; includeSourceWorkingDirectory?: boolean } = {},
  ): Promise<{ handoffText: string }> {
    signal?.throwIfAborted();
    if (Boolean(sessionId) === Boolean(sessionPath) ||
        (sessionId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(sessionId)) ||
        (sessionPath !== undefined && (!isAbsolute(sessionPath) || sessionPath.length > 4096 || sessionPath.includes("\0")))) {
      throw new DomainError("config-invalid", "Supply one native session ID or absolute transcript path.");
    }
    const workspace = this.workspaceService().requireUsable(workspaceId);
    if (workspace.type !== "local" || !workspace.path) throw new DomainError("workspace-unavailable", "A local workspace is required.");
    const runtime = this.harnesses().get(harness);
    if (!runtime?.enabled || isRetiredRuntime(runtime)) throw new DomainError("runtime-unavailable", "The source harness is unavailable.");
    const adapter = this.threadSources[runtime.kind];
    if (!adapter?.readScopedThread) throw new DomainError("runtime-unavailable", "The source harness does not support scoped session reads.");
    const target = targetHarness ? this.harnesses().get(targetHarness) : undefined;
    if (targetHarness && (!target?.enabled || isRetiredRuntime(target))) {
      throw new DomainError("runtime-unavailable", "The target harness is unavailable.");
    }

    const notFound = () => new DomainError("task-not-found", "No matching session is available in the selected workspace.");
    let detail: HarnessThreadDetail;
    try {
      detail = await adapter.readScopedThread({ sessionId, sessionPath, workspacePath: workspace.path, signal });
      if (!detail.id || (sessionId && detail.id !== sessionId) ||
        !detail.cwd || !isAbsolute(detail.cwd) || await realpath(detail.cwd) !== await realpath(workspace.path)) throw notFound();
    } catch {
      signal?.throwIfAborted();
      throw notFound();
    }
    signal?.throwIfAborted();
    const grouped = groupHarnessThreadTurns(detail);
    if (!grouped.some((turn) => turn.userText?.trim() || turn.items.some((item) => item.kind === "agent-message" && item.text.trim()))) throw notFound();

    // Never let a newly enabled external client send history to a provider
    // that the operator did not explicitly select for Handoff.
    const config = this.store.config();
    const modelId = config.handoff?.modelId;
    const model = modelId ? this.modelService().get(modelId) : undefined;
    const provider = model?.enabled ? this.providerService().get(model.providerId) : undefined;
    const apiKey = provider?.apiKeySecretId
      ? this.secretService().getWithValue(provider.apiKeySecretId)?.value
      : config.providers?.find((entry) => entry.id === provider?.id)?.apiKey;
    const complete = model?.enabled && provider?.enabled && provider.type !== "custom"
      ? this.completionFactory({ model, provider, apiKey }) : undefined;

    // Transient renderer inputs, not Fabric records or IDs. Raw tool
    // parameters/results and internal reasoning are not part of the export.
    const stamp = now();
    const redactor = new SecretRedactor([apiKey, ...(config.providers ?? []).map((entry) => entry.apiKey)]);
    const scrub = (text: string) => redactor.redact(text);
    const prompt = scrub(grouped.find((turn) => turn.userText?.trim())?.userText || "Continue the native session's work.");
    const task: Task = { id: "native-session", title: "Native session", prompt, createdAt: stamp };
    const run: Run = {
      id: "native-session-snapshot", taskId: task.id, taskTitle: task.title, status: "completed",
      harness, runtimeName: runtime.name, artifactIds: [], eventCount: 0, createdAt: stamp, updatedAt: stamp,
    };
    let seq = 0;
    const turns = grouped.map((turn, index) => {
      const runId = `native-turn-${index + 1}`;
      const events = turn.items.flatMap((item) => {
        if (item.kind !== "agent-message" && item.kind !== "file-change" && item.kind !== "tool-call") return [];
        const safe = item.kind === "agent-message" ? { ...item, text: scrub(item.text) } :
          item.kind === "file-change" ? { ...item, path: scrub(item.path) } :
          { ...item, tool: scrub(item.tool), arguments: undefined, result: undefined };
        return this.importItemEvents(safe).map((row): RunEvent => ({
          id: `native-event-${++seq}`, runId, timestamp: item.timestamp ?? stamp,
          type: row.type as EventType, seq, data: row.data, level: row.level as LogLevel | undefined,
        }));
      });
      return {
        runId, events, userPrompt: turn.userText ? scrub(turn.userText) : undefined,
        userPromptProvenance: "harness-reported" as const,
      };
    });
    const budget = this.handoffTargetContextWindow(task, target, undefined, model);
    try {
      const result = await generateHandoffSummary({
        task, run, events: turns.flatMap((turn) => turn.events), turns, artifacts: [],
        workspace: { ...workspace, path: "." }, runtimeName: runtime.name, complete,
        modelMaxTokens: typeof model?.parameters?.maxTokens === "number" ? model.parameters.maxTokens : undefined,
        modelContextWindow: typeof model?.parameters?.contextWindow === "number" ? model.parameters.contextWindow : undefined,
        targetContextWindow: budget.window, contextWindowSource: budget.source,
        taskPromptProvenance: "harness-reported", signal, timeoutMs: HANDOFF_GENERATION_BUDGET_MS,
      });
      result.content.previousRunResult = "Read-only snapshot of a native conversation; no Agent Fabric run was launched.";
      const handoffText = scrub(renderHandoffBody({
        id: "native-export", taskId: task.id, fromRunId: run.id, fromHarness: harness,
        fromRuntimeKind: runtime.kind, fromRuntimeName: runtime.name,
        toHarness: target?.id, toRuntimeKind: target?.kind, toRuntimeName: target?.name,
        source: "agentfabric", content: result.content, artifactIds: [], createdAt: stamp,
      }, { sourceWorkingDirectory: includeSourceWorkingDirectory ? detail.cwd : undefined }));
      if (Buffer.byteLength(handoffText) > 512 * 1024) throw new HandoffUnavailableError("the exported handoff exceeds the response limit");
      return { handoffText };
    } catch (error) {
      if (error instanceof HandoffUnavailableError) throw error;
      signal?.throwIfAborted();
      throw new HandoffUnavailableError(complete
        ? "the configured model could not generate an exportable checkpoint"
        : "the session needs a checkpoint; configure an explicit Handoff model");
    }
  }

  /**
   * Adopts an existing harness-native thread into AgentFabric (v6 §8):
   *
   *   Existing Codex Thread → Read Thread → Associate Workspace →
   *   (optional) Generate Handoff → Continue with Pi / OpenCode
   *
   * The thread itself is NOT converted into an AgentFabric session (v6
   * §14): each Codex turn is recorded as one completed Run whose events
   * are projected from the thread's items, the thread id is registered as
   * a RuntimeSessionRef (so Codex → Codex still native-resumes), and the
   * handoff toward another harness is generated from those records.
   */
  async importHarnessThread(input: ImportHarnessThreadInput): Promise<ImportHarnessThreadResult> {
    const kind = input.runtimeKind;
    if (input.workspaceId) this.workspaceService().requireUsable(input.workspaceId);
    if (input.targetHarness) {
      const target = this.harnesses().get(input.targetHarness);
      if (target) assertRuntimeExecutionAvailable(target);
    }
    const source = this.threadSource(kind);
    const runtime = this.harnesses().enabled().find((r) => r.kind === kind);
    if (!runtime) throw new Error(`No enabled "${kind}" runtime available to adopt a ${kind} thread`);
    const adapter = this.registry.get(kind);
    const caps = effectiveCapabilities(adapter, runtime);

    const detail = await source.readThread(input.threadId);
    if (!detail.id) throw new Error(`Thread not found: ${input.threadId}`);

    /* ---- Associate workspace (v6 §8): the caller's explicit choice.
            Importing a directory is a decision — a session run in a scratch
            or nested directory must not silently become a workspace record —
            so adoption never guesses one from the cwd. ---- */
    let workspaceId = input.workspaceId;
    if (!workspaceId && input.createWorkspaceName?.trim()) {
      if (!detail.cwd) throw new Error("Cannot create a workspace for this thread: it recorded no working directory");
      // Imported in place: the record references the directory the session
      // ran in and never copies user files. It fails loudly when that
      // directory is gone, rather than degrading to "no workspace".
      workspaceId = (await this.workspaceService().import({ name: input.createWorkspaceName.trim(), type: "local", path: detail.cwd })).id;
    }

    /* ---- Turn grouping: harness-provided boundaries when available,
            else split the flattened history at each user message. ---- */
    const turns = groupHarnessThreadTurns(detail);

    const firstUser = turns.find((t) => t.userText?.trim())?.userText;
    const title =
      input.title?.trim() ||
      detail.title?.trim() ||
      (firstUser ? firstUser.slice(0, 80) : undefined) ||
      `${kind} thread ${detail.id.slice(0, 8)}`;
    const prompt = input.prompt?.trim() || firstUser || detail.preview || `Imported ${kind} thread ${detail.id}`;

    /* ---- Task + one completed Run per turn (v6 §7 → standard events). ---- */
    const task = await this.taskService().create({
      title,
      prompt,
      harness: runtime.id,
      workspaceId,
      metadata: {
        imported: true,
        importedFromHarness: kind,
        importedThreadId: detail.id,
        importedAt: now(),
        ...(detail.cwd ? { importedCwd: detail.cwd } : {}),
        ...(detail.updatedAt ? { threadUpdatedAt: detail.updatedAt } : {}),
      },
    });

    // Backdated, strictly increasing timestamps keep forTask() ordering
    // stable even when turns are recorded within the same millisecond.
    const runIds = await this.appendImportedTurns(task, runtime, detail, turns, workspaceId, { startIndex: 0 });
    const runId = runIds[runIds.length - 1];

    /* ---- Register the thread as the task's native session (v6 §4):
            same harness resumes it, other harnesses go through Handoff.
            Every imported turn IS a turn of this one native thread, so the
            reference is stamped on each imported run, not just the last. ---- */
    let runtimeSessionRefId: ID | undefined;
    if (runId) {
      const ref = await this.runtimeSessionService().register({
        harness: runtime.id,
        runtimeKind: runtime.kind,
        runtimeName: runtime.name,
        nativeSessionRef: detail.id,
        resumeSupported: caps.supportsNativeResume,
        taskId: task.id,
        runId,
        workspaceId,
        metadata: { imported: true, threadTitle: detail.title, cwd: detail.cwd },
      });
      runtimeSessionRefId = ref.id;
      for (const id of runIds) {
        await this.store.update<Run>("runs", id, { runtimeSessionRefId: ref.id, updatedAt: now() });
      }
      await this.emitRunEvent(runId, "runtime.session.created", {
        runtimeSessionRefId: ref.id,
        nativeSessionRef: ref.nativeSessionRef,
        runtimeKind: ref.runtimeKind,
        imported: true,
        resumeSupported: ref.resumeSupported,
      });
    }

    /* ---- Optional handoff toward another harness (v6 §8/§9). ---- */
    let handoffId: ID | undefined;
    if (input.targetHarness) {
      try {
        // Notes are folded into the generation so the budget accounts for
        // them; `prepareHandoff` handles the reused-handoff case.
        const handoff = await this.generateHandoff(task.id, input.targetHarness, {
          allowDegraded: true,
          ...(input.userNotes?.trim() ? { userNotes: input.userNotes } : {}),
        });
        handoffId = handoff?.id;
      } catch {
        // Adoption must succeed even when summary generation fails — the
        // continuation path regenerates the handoff on demand.
      }
    }

    return { taskId: task.id, runId: runId!, workspaceId, runtimeSessionRefId, handoffId };
  }

  /**
   * Re-reads a task's adopted native thread and appends the turns that
   * happened in the harness after adoption (v6 §8). This is the explicit
   * refresh behind the task page's Refresh button — never a background
   * poll — and a no-op when the native thread has not grown.
   *
   * Turn accounting decides what "already here" means: every native turn
   * is represented exactly once when it is either an imported projection
   * (continuity "new" — adoption and earlier syncs) or a run that resumed
   * this very thread (continuity "resume" on the thread's session ref).
   * Handoff runs never consumed a turn of this thread: they start their
   * own native sessions.
   */
  async syncImportedThread(taskId: ID): Promise<SyncHarnessThreadResult> {
    const task = this.taskService().get(taskId);
    if (!task) throw new Error("Task not found");
    const kind = task.metadata?.importedFromHarness;
    const threadId = task.metadata?.importedThreadId;
    if (typeof kind !== "string" || typeof threadId !== "string") {
      throw new Error("Task did not adopt a native session — nothing to sync");
    }

    // A run in flight may still append its own turn to the native thread;
    // syncing under it would miscount. Fail loudly instead.
    const taskRuns = this.forTask(taskId);
    const active = taskRuns.find((r) => !["completed", "failed", "cancelled", "timeout"].includes(r.status));
    if (active) throw new Error(`Task has an active run (${active.id}) — sync after it finishes`);

    const runtime = this.harnesses().enabled().find((r) => r.kind === kind);
    if (!runtime) throw new Error(`No enabled "${kind}" runtime available to sync its thread`);

    if (task.workspaceId) this.workspaceService().requireUsable(task.workspaceId);
    const threadRef = this.runtimeSessionService()
      .list({ taskId })
      .find((r) => r.nativeSessionRef === threadId);
    if (threadRef && this.isRetiredSession(threadRef)) {
      throw new DomainError("runtime-unavailable", "This session ran in a retired container and cannot be synced locally.");
    }
    const detail = await this.threadSource(kind).readThread(threadId);
    if (!detail.id) throw new Error(`Thread not found: ${threadId}`);
    const turns = groupHarnessThreadTurns(detail);
    const accounted =
      taskRuns.filter((r) => r.continuity === "new").length +
      taskRuns.filter((r) => r.continuity === "resume" && threadRef && r.runtimeSessionRefId === threadRef.id).length;
    const delta = turns.slice(accounted);

    const disarmedHandoffIds: ID[] = [];
    if (delta.length > 0) {
      const appended = await this.appendImportedTurns(task, runtime, detail, turns, task.workspaceId, { startIndex: accounted });
      // Synced turns are turns of the adopted native thread too — they carry
      // the same session reference the adoption stamped on its runs.
      if (threadRef) {
        for (const id of appended) {
          await this.store.update<Run>("runs", id, { runtimeSessionRefId: threadRef.id, updatedAt: now() });
        }
      }
      // An armed handoff was generated from a snapshot the appended turns
      // no longer cover; consuming it would silently ignore the new work.
      // Disarm it — regenerating is one explicit action.
      for (const handoff of this.handoffService().list({ taskId })) {
        if (handoff.awaitingNextTurn) {
          await this.store.update<Handoff>("handoffs", handoff.id, { awaitingNextTurn: false });
          disarmedHandoffIds.push(handoff.id);
        }
      }
    }
    if (detail.updatedAt) {
      await this.taskService().update(taskId, {
        metadata: { ...task.metadata, threadUpdatedAt: detail.updatedAt },
      });
    }
    return { appendedTurns: delta.length, disarmedHandoffIds };
  }

  /**
   * Records native-thread turns as completed imported Runs (v6 §7 →
   * standard events) — the shared write path of adoption and native-thread
   * sync. Turns are backdated so appended runs always sort after the
   * existing ones in forTask().
   */
  private async appendImportedTurns(
    task: Task,
    runtime: Runtime,
    detail: HarnessThreadDetail,
    turns: Array<{ userText?: string; items: HarnessThreadItem[] }>,
    workspaceId: ID | undefined,
    opts: { startIndex: number }
  ): Promise<ID[]> {
    const baseMs = Date.now() - (turns.length - opts.startIndex);
    const runIds: ID[] = [];
    let budget = 4000; // hard cap on synthesized events per append
    for (let i = opts.startIndex; i < turns.length; i++) {
      const turn = turns[i];
      const run = await this.createRunFromTask(
        task,
        {
          continuity: "new",
          inputInstruction: turn.userText ?? "(turn without user input)",
          userPrompt: turn.userText,
          harness: runtime.id,
          workspaceId,
        },
        turn.userText ?? task.prompt
      );
      runIds.push(run.id);
      const stamp = new Date(baseMs + i).toISOString();
      await this.store.update<Run>("runs", run.id, { createdAt: stamp, updatedAt: stamp });

      await this.emitImportEvent(run.id, "run.started", {
        runtime: runtime.name,
        imported: true,
        threadId: detail.id,
        turn: i + 1,
        turnCount: turns.length,
      });
      // Stand-in for the harness launch line so the thread view's turn
      // header shows where this run came from (and later command items
      // render as activity rows, not as the launch command).
      await this.emitImportEvent(run.id, "shell.command", {
        command: `${runtime.kind} (imported thread)`,
        cwd: detail.cwd,
        harnessInvocation: true,
        imported: true,
      });
      let used = 0;
      for (const item of turn.items) {
        if (budget-- <= 0) {
          await this.emitImportEvent(run.id, "log", { line: "import truncated: too many thread items" }, "warn");
          break;
        }
        const emitted = this.importItemEvents(item);
        for (const ev of emitted) {
          await this.emitImportEvent(run.id, ev.type as EventType, ev.data, ev.level as LogLevel | undefined);
          used++;
        }
      }
      await this.emitImportEvent(run.id, "run.completed", { exitCode: 0, imported: true });
      await this.store.update<Run>("runs", run.id, {
        status: "completed",
        startTime: stamp,
        endTime: stamp,
        modelName: detail.model,
        eventCount: used + 3,
        updatedAt: stamp,
      });
    }
    return runIds;
  }

  /** Standard-event projections of one imported thread item (v6 §7). */
  private importItemEvents(item: HarnessThreadItem): Array<{ type: string; data: Record<string, unknown>; level?: string }> {
    switch (item.kind) {
      case "agent-message":
        return item.text.trim() ? [{ type: "agent.message", data: { content: item.text, role: "assistant" } }] : [];
      case "reasoning":
        return item.text.trim() ? [{ type: "agent.thinking", data: { content: item.text }, level: "debug" }] : [];
      case "command":
        return [
          { type: "shell.command", data: { command: item.command } },
          {
            type: "shell.output",
            // The imported command already ran: its row must not stay open.
            data: {
              output: item.output ?? "",
              exitCode: item.exitCode ?? null,
              status: item.exitCode ? "failed" : "completed",
            },
            level: item.exitCode ? "info" : "warn",
          },
        ];
      case "file-change":
        return [
          {
            type: item.action === "add" ? "file.created" : "file.modified",
            data: { path: item.path, changeKind: item.action },
          },
        ];
      case "tool-call":
        return [
          {
            type: "tool.completed",
            data: { tool: item.tool, args: item.arguments, result: item.result, isError: Boolean(item.isError) },
            level: item.isError ? "warn" : "info",
          },
        ];
      case "web-search":
        return [{ type: "tool.completed", data: { tool: "web_search", args: { query: item.query } } }];
      case "error":
        return [{ type: "runtime.error", data: { error: item.message }, level: "warn" }];
      default:
        return [];
    }
  }

  /** Persists one synthesized event for an imported run and fans it out. */
  private async emitImportEvent(
    runId: string,
    type: EventType,
    data: Record<string, unknown>,
    level: LogLevel = "info"
  ): Promise<void> {
    const event: RunEvent = {
      id: newId("evt"),
      runId,
      seq: this.store.nextSeq(),
      type,
      timestamp: now(),
      data,
      level,
      source: "import",
    };
    await this.store.appendEvent(event);
    const run = this.store.get<Run>("runs", runId);
    if (run) {
      run.eventCount += 1;
      run.updatedAt = now();
      await this.store.commit();
    }
    this.bus.publish(event);
  }

  /**
   * Generate AgentFabric-assisted handoff content: the context bundle
   * (`core/handoffContext.ts`) plus the checkpoint its selection leaves for the
   * model (`core/handoffSummary.ts`).
   *
   * Coverage is every run since the newest checkpoint the task already carries.
   * Of that coverage, the recent working trajectory and the historical user
   * instructions cross the boundary verbatim; only the rest is summarized into
   * the state index — a handoff is not a summary (v8).
   *
   * When the checkpoint cannot be written this throws
   * `HandoffUnavailableError` — or, if `allowDegraded` is set by a caller that
   * has asked the user, yields the structured digest instead (recorded as
   * `method: "heuristic"`). A cancelled `signal` always throws: there is no
   * caller left to accept a degraded context.
   */
  private async generateHandoffContent(
    task: Task,
    previousRun: Run,
    previousRuntime: Runtime | undefined,
    target: Runtime | undefined,
    targetModelId: ID | undefined,
    artifacts: Artifact[],
    allowDegraded: boolean,
    userNotes: string | undefined,
    signal?: AbortSignal,
    parkedThroughRunId?: ID,
    allowVerbatimWithoutModel = false
  ): Promise<{
    content: HandoffContent;
    method: "context-bundle" | "heuristic";
    detail?: string;
    chunks?: number;
    model?: Model;
    providerName?: string;
    modelSource?: HandoffModelSource;
    coveredRunIds: ID[];
    durationMs: number;
    usage?: { inputTokens: number; outputTokens: number };
  }> {
    // Coverage: everything after the newest checkpoint the task already
    // carries. Native-resume turns never consume a handoff, so anchoring
    // on `previousRun.previousHandoffId` alone silently dropped every run
    // before the last one — the handoff then restated only the original
    // task plus the most recent turn.
    const chain = this.forTask(task.id);
    const lastIndex = chain.findIndex((r) => r.id === previousRun.id);
    const covered = lastIndex >= 0 ? chain.slice(0, lastIndex + 1) : [previousRun];
    const { previousSummary, fromIndex } = parkedThroughRunId
      ? { previousSummary: undefined, fromIndex: covered.findIndex((run) => run.id === parkedThroughRunId) + 1 }
      : this.handoffCheckpointAnchor(covered);
    // The runs the checkpoint actually covers — recorded on the handoff so
    // the record can be audited ("what is inside this context?") without
    // re-deriving the anchor from the chain later.
    const coveredRuns = covered.slice(fromIndex);
    const coveredRunIds = coveredRuns.map((r) => r.id);
    // User-prompt provenance (v10 §6): a task adopted from a source harness's
    // native thread recorded the harness's own view of each user turn, which
    // may embed wrappers or attachment metadata — it must not be handed to the
    // next agent as verified user-authored text.
    const imported = task.metadata?.imported === true;
    const userPromptProvenance: "user-authored" | "harness-reported" = imported
      ? "harness-reported"
      : "user-authored";
    const turns = await Promise.all(
      coveredRuns.map(async (r) => ({
        runId: r.id,
        events: await this.events(r.id),
        userPrompt: r.userPrompt,
        userPromptProvenance,
      }))
    );
    const events = turns.flatMap((t) => t.events);
    const startedAt = Date.now();

    const sourceWorkspace = previousRun.workspaceId ? this.workspaceService().get(previousRun.workspaceId) : undefined;
    const workspace = sourceWorkspace?.type === "local" ? sourceWorkspace : undefined;
    const heuristic = (detail: string) => ({
      content: buildAssistedHandoffContent({
        task,
        run: previousRun,
        events,
        artifacts,
        workspace,
        runtimeName: previousRuntime?.name,
      }),
      method: "heuristic" as const,
      detail,
      coveredRunIds,
      durationMs: Date.now() - startedAt,
    });

    // Degradation is never implicit: either the model produced the context,
    // or the caller explicitly accepted the digest after seeing the reason.
    // The summarizer model follows an explicit-priority order, recorded on
    // the generation for audit: the configured handoff model (Handoffs
    // page) wins; otherwise the covered run's own model, else the first
    // enabled model. A configured model that has become unusable is a loud
    // failure — the user explicitly chose it, so it never silently falls
    // back to another model.
    const configuredModelId = this.store.config().handoff?.modelId || undefined;
    const enabledModels = this.modelService().list().filter((m) => m.enabled);
    const modelId = configuredModelId ?? previousRun.modelId ?? enabledModels[0]?.id;
    const modelSource: HandoffModelSource = configuredModelId
      ? "configured"
      : previousRun.modelId
        ? "previous-run"
        : "first-enabled";
    const model = modelId ? this.modelService().get(modelId) : undefined;
    const provider = model ? this.providerService().get(model.providerId) : undefined;
    const apiKey = provider?.apiKeySecretId
      ? this.secretService().getWithValue(provider.apiKeySecretId)?.value : undefined;
    // The fresh-store OpenAI examples have no credentials. Do not send an
    // unauthenticated request to them just to hand off a short conversation.
    const placeholder = allowVerbatimWithoutModel && !configuredModelId && !apiKey &&
      provider?.baseUrl?.replace(/\/$/, "") === "https://api.openai.com/v1";
    const summarizer = model && provider?.enabled && (!configuredModelId || model.enabled) && !placeholder
      ? { model, provider, apiKey } : undefined;
    if (!summarizer && (!allowVerbatimWithoutModel || configuredModelId)) {
      const detail = !configuredModelId
        ? "no enabled model/provider for summarization"
        : model
          ? "the configured handoff model's provider is missing or disabled"
          : "the configured handoff model is missing or disabled";
      if (allowDegraded) return heuristic(detail);
      throw new HandoffUnavailableError(
        configuredModelId ? "the configured handoff model is unavailable" : "no summarization model is configured",
        detail
      );
    }
    try {
      // Where the target window came from (v10 §23), resolved beside it.
      const targetWindow = this.handoffTargetContextWindow(task, target, targetModelId, model);
      const result = await generateHandoffSummary({
        task,
        run: previousRun,
        events,
        turns,
        artifacts,
        workspace,
        runtimeName: previousRuntime?.name,
        previousSummary,
        complete: summarizer && this.completionFactory(summarizer),
        modelMaxTokens:
          typeof model?.parameters?.maxTokens === "number" ? model.parameters.maxTokens : undefined,
        // The summarizer's window bounds the checkpoint call only...
        modelContextWindow:
          typeof model?.parameters?.contextWindow === "number" ? model.parameters.contextWindow : undefined,
        // ...while the handoff body is budgeted against the model that will
        // READ it. Unknown → the task's configured model → the summarizer's
        // (still a configured window, never a guess from the model name).
        targetContextWindow: targetWindow.window,
        contextWindowSource: targetWindow.source,
        // Task-brief provenance follows the same rule as the turns' prompts
        // (an adopted thread's brief is harness-reported, v10 §6).
        taskPromptProvenance: imported ? "harness-reported" : "user-authored",
        // User notes are rendered into the handoff body, so they are budgeted
        // with it (v9 §6).
        ...(userNotes ? { userNotes } : {}),
        // Total budget for the whole (possibly chunked) generation, plus the
        // caller's cancellation so a gone client stops the work.
        timeoutMs: HANDOFF_GENERATION_BUDGET_MS,
        signal,
      });
      return {
        content: result.content,
        method: "context-bundle",
        chunks: result.chunks,
        // A bundle whose whole covered history fit verbatim needs no model:
        // there is no checkpoint to attribute, and none was written.
        ...((result.chunks > 0 || result.checkpoint) && summarizer
          ? { model: summarizer.model, providerName: summarizer.provider.name, modelSource }
          : {}),
        coveredRunIds,
        durationMs: Date.now() - startedAt,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    } catch (err) {
      const detail = `handoff checkpoint generation failed: ${err instanceof Error ? err.message : String(err)}`;
      // Notes that cannot fit ANY selection are an input/config error, not a
      // provider outage: degrading to a digest would silently ship the
      // overflow the budget exists to prevent. Fail loudly, always (v9 §6).
      if (err instanceof HandoffBudgetExceededError) {
        throw new HandoffUnavailableError("the handoff budget cannot hold the user notes", err.message);
      }
      // A cancelled request must never be turned into a stored handoff: the
      // caller is gone, so there is nobody to accept a degraded context.
      if (signal?.aborted) {
        throw new HandoffUnavailableError("the handoff request was cancelled", detail);
      }
      if (allowDegraded) return heuristic(detail);
      throw new HandoffUnavailableError("the checkpoint generation failed", detail);
    }
  }

  /**
   * The model a continuation will run on, resolved exactly the way
   * `continueTask` resolves it (harness-native targets keep their own account
   * and model — an AgentFabric model never rides along, v6 §3).
   */
  private targetModelIdFor(target: Runtime | undefined, input: ContinueTaskInput): ID | undefined {
    if (!target || this.isHarnessNative(target)) return undefined;
    const profile = input.profileId ? this.profileService().get(input.profileId) : undefined;
    return input.modelId ?? profile?.modelId ?? undefined;
  }

  /**
   * The context window the handoff body is budgeted against: the model that
   * will read it. Resolution order is explicit and never guesses (v9 §5):
   *
   * 1. **explicit target/runtime capability** — `runtime.contextWindow`,
   *    `runtime.capabilities.contextWindow` or `runtime.config.contextWindow`.
   *    This is what lets a harness-native target (Codex, Claude Code, Pi,
   *    OpenCode) declare its real window instead of falling back to 128K.
   * 2. **configured fallback** — the target run's AgentFabric model, else the
   *    task's model, else the model writing the checkpoint. Only configured
   *    values count.
   * 3. **safe default** — `undefined`, which `resolveHandoffBudget` turns into
   *    the documented `DEFAULT_TARGET_CONTEXT_WINDOW`.
   *
   * The returned `source` records which branch won, so the budget diagnostics
   * can state where the target window came from (v10 §23) — a human/audit
   * fact for the Inspector, never part of the receiving model's context.
   *
   * A model name is never consulted and nothing is fetched over the network.
   */
  private handoffTargetContextWindow(
    task: Task,
    target: Runtime | undefined,
    targetModelId: ID | undefined,
    summarizer: Model | undefined
  ): { window?: number; source: HandoffContextWindowSource } {
    const explicit = declaredRuntimeContextWindow(target);
    if (explicit) return { window: explicit, source: "runtime-capability" };
    const configured = (id: ID | undefined): number | undefined => {
      if (!id) return undefined;
      const window = this.modelService().get(id)?.parameters?.contextWindow;
      return typeof window === "number" && window > 0 ? window : undefined;
    };
    // Harness-native targets bring their own account and model — an
    // AgentFabric model never rides along (v6 §3), so nothing is known here.
    if (target && this.isHarnessNative(target)) return { source: "default" };
    // Every value here is a CONFIGURED window; when none is known the caller
    // falls back to the documented default. A model name is never consulted.
    const window = configured(targetModelId) ?? configured(task.modelId) ?? configured(summarizer?.id);
    return window ? { window, source: "configured-model" } : { source: "default" };
  }

  /**
   * Find the newest checkpoint the run chain already carries: the last run
   * *before* the one being handed off whose generated handoff holds a
   * checkpoint. The runs after it are what the next handoff must cover (and
   * carry verbatim where they fit), and its checkpoint feeds the iterative
   * update. A handoff without a checkpoint — a bundle whose whole history fit,
   * a harness handoff, a degraded digest — is not an anchor: those runs are
   * simply re-covered. Returns `fromIndex: 0` when nothing is checkpointed yet.
   */
  private handoffCheckpointAnchor(chain: Run[]): { previousSummary?: string; fromIndex: number } {
    for (let i = chain.length - 2; i >= 0; i--) {
      // The newest handoff generated from that run that carries a
      // checkpoint — looked up, never taken from the run's
      // `generatedHandoffId`, so a discarded record cannot silently drop
      // the anchor and make the next handoff re-cover runs it already has.
      const checkpoint = this.handoffService()
        .list({ runId: chain[i].id })
        .find((h) => !h.generation?.parkedThroughRunId && h.content.contextBundle?.checkpoint)?.content.contextBundle?.checkpoint;
      if (checkpoint) return { previousSummary: checkpoint, fromIndex: i + 1 };
    }
    return { fromIndex: 0 };
  }

  private async execute(runId: string): Promise<void> {
    const prev = this.active.get(runId);
    const task = prev ?? this.runOne(runId);
    this.active.set(runId, task);
    try {
      // A preamble throw (a refused secret scope, a missing record) never
      // reaches runOne's own safety net; it propagates here so an awaiting
      // caller can classify it — and so a `void` caller must go through
      // `executeContained` below.
      await task;
    } finally {
      this.active.delete(runId);
      this.executionExtras.delete(runId);
    }
  }

  /**
   * `execute` for fire-and-forget callers (submit / continue): an exception
   * escaping a `void`-launched promise is an unhandled rejection, which
   * under Node's default kills the whole server and every other in-flight
   * run with it. The run record is settled as failed instead, so the
   * failure stays visible where the user looks for it. The supervisor's
   * awaited `executeRun` deliberately does *not* come through here: it
   * needs the original DomainError to classify the failed stage.
   */
  private async executeContained(runId: string): Promise<void> {
    try {
      await this.execute(runId);
    } catch (err) {
      // A DomainError's message is already user-facing (an authorization
      // refusal, a missing reference); anything else is a platform bug and
      // says so.
      const message =
        err instanceof DomainError
          ? err.message
          : `Internal error: ${err instanceof Error ? err.message : String(err)}`;
      try {
        await this.finish(runId, "failed", message, emptyUsage());
      } catch {
        /* the record may be gone; there is nothing left to settle */
      }
      console.error(`[agent-fabric] run ${runId} failed before execution: ${message}`);
    }
  }

  private async runOne(runId: string): Promise<void> {
    let run = this.get(runId);
    if (!run) return;
    const task = this.taskService().get(run.taskId);
    if (!task) {
      await this.finish(runId, "failed", "Task not found", emptyUsage());
      return;
    }

    this.assertRunExecutionAvailable(run);
    const runtime = run.harness ? this.harnesses().get(run.harness) : undefined;
    if (!runtime || !runtime.enabled) {
      await this.finish(runId, "failed", `Runtime not found or disabled: ${run.harness ?? "(none)"}`, emptyUsage());
      return;
    }

    const adapter = this.registry.get(runtime.kind);
    if (!adapter) {
      await this.finish(runId, "failed", `No adapter registered for runtime kind "${runtime.kind}"`, emptyUsage());
      return;
    }

    const model = !this.isHarnessNative(runtime) && run.modelId ? this.modelService().get(run.modelId) : undefined;
    const provider = model ? this.providerService().get(model.providerId) : undefined;
    // Defensive provider gate: the provider may have been disabled between
    // run creation and execution (v4 §5) — fail now, not inside the harness.
    if (provider && !provider.enabled) {
      const message = `Provider "${provider.name}" is disabled — enable it before running model "${model?.alias ?? model?.name}"`;
      await this.finish(runId, "failed", message, emptyUsage());
      return;
    }
    const workspace = run.workspaceId ? this.workspaceService().get(run.workspaceId) : undefined;

    // Provider API key secret → runtime environment (v4 §2): resolved from
    // the model's provider automatically, so users never re-add the same
    // secret on Task/Runtime. Exported as an env var referenced by the
    // generated harness config — the plaintext never appears in argv.
    let providerApiKey: string | undefined;
    if (provider?.apiKeySecretId) {
      const secret = this.secretService().getWithValue(provider.apiKeySecretId);
      if (!secret || secret.value === undefined) {
        const message = `Provider "${provider.name}" API key secret is missing (secret ${provider.apiKeySecretId}) — re-save the provider's API key`;
        await this.finish(runId, "failed", message, emptyUsage());
        return;
      }
      providerApiKey = secret.value;
    }

    // Run-level overrides (set at continuation time) take precedence
    // over the task's defaults. The Proxy page env (when enabled) is the
    // lowest layer — explicit task/run env wins — and is resolved at
    // spawn time: toggling affects subsequent runs, never live ones.
    // Run-level extras sit just above the proxy layer so an explicit user
    // value still wins.
    const extras = this.executionExtras.get(runId);
    const mergedEnv: Record<string, string> = {
      ...buildProxyEnv(this.store.config().proxy),
      ...(extras?.env ?? {}),
      ...(task.env ?? {}),
      ...(run.env ?? {}),
    };
    const mergedSecretIds = [...new Set([...(task.secretIds ?? []), ...(run.secretIds ?? [])])];
    const secrets = this.secretService().resolve(mergedSecretIds);
    const continuity: RunContinuity = run.continuity ?? "new";
    const runtimeSession = run.runtimeSessionRefId ? this.runtimeSessionService().get(run.runtimeSessionRefId) : undefined;
    const previousHandoff = run.previousHandoffId ? this.handoffService().get(run.previousHandoffId) : undefined;
    // The single resolved configuration every executor consumes (v4 §13):
    // runtime defaults < agent profile < task < run continuation override.
    const profile = run.profileId ? this.profileService().get(run.profileId) : undefined;
    const resolved: ResolvedRunConfig = resolveRunConfig({
      task,
      run,
      profile,
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    });

    if (this.get(runId)?.status === "cancelled") return;
    // Abort controller for cancel/timeout.
    const controller = new AbortController();
    const abortState: { reason: "cancel" | "timeout" | "policy"; policyMessage?: string } = { reason: "cancel" };
    const timeoutMs = resolved.timeoutMs;
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      abortState.reason = "timeout";
      this.controllers.set(runId, { controller, reason: "timeout" });
      controller.abort();
    }, timeoutMs);
    this.controllers.set(runId, { controller, reason: "cancel" });

    // Aborts the run when an execution-policy budget is exceeded.
    const abortForPolicy = (message: string): void => {
      if (controller.signal.aborted) return;
      abortState.reason = "policy";
      abortState.policyMessage = message;
      this.controllers.set(runId, { controller, reason: "policy" });
      controller.abort();
    };

    // Start. Everything below is guarded: an unexpected error must never
    // leave the run stuck in "running" nor leak the timeout timer.
    const usageAcc = emptyUsage();
    try {
      run = await this.store.update<Run>("runs", runId, {
        status: "starting",
        // The phase is written on every transition, not only by a board session:
        // it is the one field that answers "what is happening right now", and a
        // run that never reaches the agent step (the workspace could not be
        // prepared) would otherwise have no phase at all to report.
        phase: "workspace.preparing",
        startTime: now(),
        updatedAt: now(),
      });
      if (!run) return; // record vanished mid-flight; nothing to execute

      const ctx: RuntimeContext = this.buildContext({
        run,
        task,
        runtime,
        model,
        provider,
        providerModels: provider
          ? this.modelService().list().filter((m) => m.providerId === provider.id && m.enabled)
          : undefined,
        workspace,
        secrets,
        env: mergedEnv,
        resolved,
        providerApiKey,
        continuity,
        runtimeSession,
        previousHandoff,
        signal: controller.signal,
        usageAcc,
        abortForPolicy,
        extras,
      });

      await ctx.emit("run.started", {
        runId,
        taskId: task.id,
        title: task.title,
        runtime: runtime.name,
        model: model?.alias ?? model?.name,
        provider: provider?.name,
        workspace: workspace?.name,
        timeoutMs,
        continuity,
        resumedSession: continuity === "resume" ? runtimeSession?.nativeSessionRef : undefined,
        handoffId: previousHandoff?.id,
      });
      // Provider compatibility is explicit, never silent (v4 §4): if the
      // harness cannot consume AgentFabric provider configuration, say so
      // instead of letting it fall back to hidden local credentials.
      if (provider && !adapter.providerCompatibility) {
        await ctx.emit(
          "log",
          {
            line: `${runtime.name} (${runtime.kind}) does not consume AgentFabric provider configuration — provider "${provider.name}" settings (base URL / API key / headers) will not reach this harness`,
            kind: "config-warning",
            scope: "provider-compatibility",
            provider: provider.name,
          },
          { level: "warn", source: runtime.kind }
        );
      }
      if (workspace) {
        await ctx.emit("workspace.attached", {
          workspaceId: workspace.id,
          name: workspace.name,
          path: workspace.path,
          source: workspace.source ?? "create",
        });
      }
      // Workspace and runtime are both live by now: the agent step is the next
      // thing that happens, whatever producer created the record.
      run =
        (await this.store.update<Run>("runs", runId, {
          status: "running",
          phase: "agent.running",
          updatedAt: now(),
        })) ?? run;

      let result: RuntimeResult;
      try {
        result = await adapter.run(ctx);
      } catch (err) {
        result = { error: err instanceof Error ? err.message : String(err) };
      }
      clearTimeout(timer);
      try {
        await adapter.cleanup?.(ctx);
      } catch {
        /* best effort */
      }
      this.controllers.delete(runId);

      await this.afterRun(ctx, result);

      const aborted = controller.signal.aborted;
      const reason = abortState.reason;

      if (aborted && reason === "timeout") {
        await this.finish(runId, "timeout", `Run timed out after ${timeoutMs}ms`, usageAcc);
      } else if (aborted && reason === "policy") {
        const message = abortState.policyMessage ?? "Execution policy limit exceeded";
        await ctx.emit("run.failed", { error: message });
        await this.finish(runId, "failed", message, usageAcc);
      } else if (aborted) {
        await this.finish(runId, "cancelled", "Cancelled by user", usageAcc);
      } else if (result.error) {
        await ctx.emit("run.failed", { error: result.error, errorKind: result.errorKind });
        await this.finish(runId, "failed", result.error, addUsage(usageAcc, result.usage), result.errorKind);
      } else {
        await ctx.emit("run.completed", { exitCode: result.exitCode });
        await this.finish(runId, "completed", undefined, addUsage(usageAcc, result.usage));
      }
    } catch (err) {
      // Safety net: fail the run instead of leaving it running forever
      // and release the timeout timer; a crashed execution stays inspectable.
      clearTimeout(timer);
      this.controllers.delete(runId);
      const message = err instanceof Error ? err.message : String(err);
      try {
        await this.finish(runId, "failed", `Internal error: ${message}`, usageAcc);
      } catch {
        /* run record may be gone; nothing else to do */
      }
    }
  }

  /** Save the workspace, native session reference and generated handoff. */
  private async afterRun(ctx: RuntimeContext, result: RuntimeResult): Promise<void> {
    const caps = effectiveCapabilities(this.registry.get(ctx.runtime.kind), ctx.runtime);

    // 1. Workspace save.
    try {
      const saved = await ctx.saveWorkspace();
      if (saved) {
        await ctx.emit("workspace.saved", {
          workspaceId: saved.id,
          name: saved.name,
          path: saved.path,
          lastSavedAt: saved.lastSavedAt,
        });
      }
    } catch (err) {
      await ctx.log(`Workspace save failed: ${err instanceof Error ? err.message : String(err)}`, "warn");
    }

    // 2. Runtime-native session reference.
    if (result.nativeSessionRef) {
      const previousRefId = ctx.run.runtimeSessionRefId;
      const ref = await this.runtimeSessionService().register({
        harness: ctx.runtime.id,
        runtimeKind: ctx.runtime.kind,
        runtimeName: ctx.runtime.name,
        runtimeVersion: result.runtimeVersion,
        nativeSessionRef: result.nativeSessionRef,
        resumeSupported: caps.supportsNativeResume,
        taskId: ctx.task.id,
        runId: ctx.run.id,
        workspaceId: ctx.workspace?.id,
        metadata: result.nativeSessionMetadata,
      });
      await this.store.update<Run>("runs", ctx.run.id, { runtimeSessionRefId: ref.id, updatedAt: now() });
      await ctx.emit(ctx.continuity === "resume" ? "runtime.session.resumed" : "runtime.session.created", {
        runtimeSessionRefId: ref.id,
        nativeSessionRef: ref.nativeSessionRef,
        runtimeKind: ref.runtimeKind,
        previousRefId,
        resumeSupported: ref.resumeSupported,
      });
    }

    // 3. Harness-generated handoff.
    if (result.handoffContent && caps.supportsHandoffGeneration) {
      const handoff = await this.handoffService().create({
        taskId: ctx.task.id,
        fromRunId: ctx.run.id,
        fromHarness: ctx.runtime.id,
        fromRuntimeName: ctx.runtime.name,
        fromRuntimeKind: ctx.runtime.kind,
        source: "harness",
        // No model of ours produced this, so there is no summarization to
        // audit: only who produced it.
        generation: { method: "harness", trigger: "harness" },
        content: result.handoffContent,
        workspaceId: ctx.workspace?.id,
        artifactIds: ctx.run.artifactIds,
      });
      await this.store.update<Run>("runs", ctx.run.id, { generatedHandoffId: handoff.id, updatedAt: now() });
      await ctx.emit("handoff.generated", {
        handoffId: handoff.id,
        source: "harness",
        method: "harness",
        trigger: "harness",
        readyForNextAgent: true,
      });
    }
  }

  private buildContext(opts: {
    run: Run;
    task: Task;
    runtime: Runtime;
    model?: Model;
    provider?: Provider;
    providerModels?: Model[];
    workspace?: Workspace;
    secrets: Secret[];
    env: Record<string, string>;
    resolved: ResolvedRunConfig;
    providerApiKey?: string;
    continuity: RunContinuity;
    runtimeSession?: RuntimeSessionRef;
    previousHandoff?: Handoff;
    signal: AbortSignal;
    usageAcc: Usage;
    abortForPolicy: (message: string) => void;
    extras?: RunExecutionExtras;
  }): RuntimeContext {
    const { run, task, runtime, model, provider, providerModels, workspace, secrets, signal, usageAcc } = opts;
    const resolved = opts.resolved;
    const store = this.store;
    const bus = this.bus;
    const artifactService = this.artifactService();
    const workspaceService = this.workspaceService();

    const env: Record<string, string> = {
      ...opts.env,
      ...(runtime.env ?? {}),
      ...Object.fromEntries(secrets.map((s) => [s.name, s.value ?? ""])),
      ...(opts.providerApiKey !== undefined ? { AGENTFABRIC_PROVIDER_API_KEY: opts.providerApiKey } : {}),
      AGENTFABRIC_RUN_ID: run.id,
      AGENTFABRIC_TASK_ID: task.id,
      AGENTFABRIC_WORKSPACE_ID: workspace?.id ?? "",
      AGENTFABRIC_CONTINUITY: opts.continuity,
      AGENTFABRIC_MODEL: model?.name ?? "",
      AGENTFABRIC_PROVIDER: provider?.name ?? "",
    };

    // Every event the adapter emits is persisted and served by the API —
    // so credential material must never enter one (v11 §34). The run's
    // resolved secrets and the provider API key are registered here: a
    // harness that echoes its environment, or any adapter that renders an
    // env-carrying command line, must not leak them into the event log.
    // Deliberately NOT the whole env: its non-secret entries (ids, paths,
    // model names) legitimately appear in event payloads.
    const eventRedactor = new SecretRedactor([opts.providerApiKey, ...secrets.map((s) => s.value)]);
    const emit = async (
      type: EventType,
      data: Record<string, unknown> = {},
      eventOpts?: { level?: LogLevel; source?: string }
    ): Promise<void> => {
      const event: RunEvent = {
        id: newId("evt"),
        runId: run.id,
        seq: store.nextSeq(),
        type,
        timestamp: now(),
        data: eventRedactor.redactValue(data),
        level: eventOpts?.level,
        source: eventOpts?.source ?? "core",
      };
      await store.appendEvent(event);
      const r = store.get<Run>("runs", run.id);
      if (r) {
        r.eventCount += 1;
        r.updatedAt = now();
        await store.commit();
      }
      bus.publish(event);
    };

    return {
      run,
      task,
      runtime,
      model,
      provider,
      providerModels,
      workspace,
      secrets,
      env,
      policy: resolved.policy,
      systemInstructions: resolved.systemInstructions,
      dataDir: store.dataDir,
      providerApiKey: opts.providerApiKey,
      signal,
      continuity: opts.continuity,
      runtimeSession: opts.runtimeSession,
      previousHandoff: opts.previousHandoff,
      workspacePath: workspace?.path,
      provisioning: opts.extras?.provisioning,
      emit,
      log: async (line, level = "info") => {
        await emit("log", { line }, { level, source: runtime.kind });
      },
      recordUsage: (u) => {
        // Harness-reported cost is authoritative; only estimate when the
        // harness did not report one (addUsage merges u into the
        // accumulator, so estimating here must not add cost twice).
        const withCost =
          u.estimatedCost === undefined && model
            ? { ...u, estimatedCost: estimateCost(model.name, u.inputTokens, u.outputTokens, u.cachedTokens ?? 0) }
            : u;
        Object.assign(usageAcc, addUsage(usageAcc, withCost));
        enforcePolicyLimits(resolved.policy, usageAcc, opts.abortForPolicy);
      },
      addArtifact: async (draft: ArtifactDraft): Promise<Artifact> => {
        const artifact = await artifactService.create({ runId: run.id, ...draft });
        await emit("artifact.created", { artifactId: artifact.id, name: artifact.name, kind: artifact.kind });
        return artifact;
      },
      saveWorkspace: async (): Promise<Workspace | undefined> => {
        if (!workspace) return undefined;
        return workspaceService.save(workspace.id, run.id);
      },
    };
  }

  private async finish(
    runId: string,
    status: Run["status"],
    error: string | undefined,
    usage: Usage,
    errorKind?: "usage-limit"
  ): Promise<void> {
    const run = this.get(runId);
    if (!run) return;
    const endTime = now();
    let cost = usage.estimatedCost ?? 0;
    if (usage.durationMs === undefined || usage.durationMs === 0) {
      if (run.startTime) {
        usage.durationMs = Date.parse(endTime) - Date.parse(run.startTime);
      }
    }
    if (run.modelName && (usage.estimatedCost === undefined || usage.estimatedCost === 0)) {
      cost = estimateCost(run.modelName, usage.inputTokens, usage.outputTokens, usage.cachedTokens ?? 0);
    }
    usage.estimatedCost = cost;
    await this.store.update<Run>("runs", runId, {
      status,
      // The phase ends the same way the status does: a finished run that still
      // reported `agent.running` was the last raw value a reader saw.
      phase:
        status === "completed"
          ? "completed"
          : status === "cancelled"
            ? "cancelled"
            : status === "failed" || status === "timeout"
              ? "failed"
              : run.phase,
      error,
      errorKind,
      usage,
      cost,
      endTime,
      updatedAt: endTime,
    });
  }
}

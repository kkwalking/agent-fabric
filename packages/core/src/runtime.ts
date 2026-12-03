import { runtimeIsolation } from "./types.js";
import type {
  Artifact,
  CredentialSource,
  ExecutionPolicy,
  ArtifactKind,
  EventType,
  Handoff,
  HandoffContent,
  LogLevel,
  Model,
  Provider,
  ResourceLimits,
  Run,
  RunContinuity,
  Runtime,
  RuntimeCapability,
  RuntimeKind,
  RuntimeSessionRef,
  Secret,
  Task,
  Usage,
  Workspace,
} from "./types.js";

/**
 * A draft artifact produced by a runtime adapter. The orchestrator
 * persists it and links it to the Run.
 */
export interface ArtifactDraft {
  name: string;
  kind: ArtifactKind;
  mime?: string;
  path?: string;
  content?: string;
  meta?: Record<string, unknown>;
}

/**
 * Everything a runtime adapter needs to execute one Run. Adapters are
 * passive: they emit events/logs through `ctx`, produce artifacts through
 * `ctx.addArtifact`, report usage through `ctx.recordUsage`, and must
 * respect `ctx.signal` (abort = cancel or timeout).
 */
export interface RuntimeContext {
  run: Run;
  task: Task;
  runtime: Runtime;
  model?: Model;
  provider?: Provider;
  /** All enabled models of the run's provider (harness config injection). */
  providerModels?: Model[];
  workspace?: Workspace;
  secrets: Secret[];
  /** Merged environment: runtime env + task env + profile env + secrets. */
  env: Record<string, string>;
  /**
   * Effective execution policy for this run — the single resolved result
   * of runtime defaults < agent profile < task < run continuation override
   * (v4 §13/§14). Adapters and backends must read this, not `task.policy`
   * or the raw runtime fields.
   */
  policy?: ExecutionPolicy;
  /**
   * Resolved resource limits (CPU/memory/pids) for this run (v4 §19) —
   * same precedence as `policy`. Backends consume this instead of
   * re-reading task/profile/runtime limits.
   */
  resourceLimits?: ResourceLimits;
  /**
   * System instructions snapshotted from the agent profile (v4 §10).
   * Adapters must deliver these to the harness (native system-prompt flag
   * or equivalent) — never silently drop them.
   */
  systemInstructions?: string;
  /**
   * AgentFabric data directory — the sanctioned place for adapters to
   * write generated harness configuration (v4 §1: provider config is
   * injected by AgentFabric, not configured by hand inside the harness).
   */
  dataDir: string;
  /**
   * The provider's API key plaintext, resolved from the provider's secret
   * (v4 §2). Present only when the run's model has a keyed provider. It
   * is also exported as the `AGENTFABRIC_PROVIDER_API_KEY` env var; use
   * the env var inside generated config so the key never appears in
   * argv. Never log or emit this value.
   */
  providerApiKey?: string;
  /** Aborted when the run is cancelled or times out. */
  signal: AbortSignal;
  /** How this run continues the task: new / resume / handoff. */
  continuity: RunContinuity;
  /** Harness-native session to resume (only when continuity === "resume"). */
  runtimeSession?: RuntimeSessionRef;
  /** Handoff consumed by this run (only when continuity === "handoff"). */
  previousHandoff?: Handoff;
  emit(
    type: EventType,
    data?: Record<string, unknown>,
    opts?: { level?: LogLevel; source?: string }
  ): Promise<void>;
  log(line: string, level?: LogLevel): Promise<void>;
  recordUsage(usage: Usage): void;
  addArtifact(draft: ArtifactDraft): Promise<Artifact>;
  /** Persist the workspace after the run (spec v1 §11 Save). */
  saveWorkspace(): Promise<Workspace | undefined>;
  /** Resolved absolute workspace path on the host (if any). */
  workspacePath?: string;
  /**
   * Provisioned execution environment for this run (v11 §25/§26): where the
   * skills live on the host, and the generated MCP
   * configuration file. Host paths only — no secret values.
   */
  provisioning?: {
    skillsHostDir?: string;
    mcpConfigHostPath?: string;
  };
}

/* ------------------------------------------------------------------ */
/* Execution Backend (v2 §7/§8)                                        */
/* ------------------------------------------------------------------ */

export interface BackendSpawnOptions {
  /** Working directory for a local spawn (host path). */
  cwd?: string;
  /** Environment variables for the process. */
  env?: Record<string, string>;
}

/** How a backend process finished. */
export interface BackendExit {
  code: number | null;
  /** Spawn failure (binary missing, permissions, …). */
  spawnError?: Error;
}

/**
 * A harness command running on an execution backend. The backend is a
 * dumb carrier: it streams raw stdout/stderr lines and reports the exit
 * code. It must NOT flatten structured harness output into shell logs —
 * protocol parsing stays in the harness adapter (v2 §7).
 */
export interface BackendProcess {
  /** stdout as a line stream. */
  stdout: AsyncIterable<string>;
  /** stderr as a line stream. */
  stderr: AsyncIterable<string>;
  /** Resolves once the process finishes. */
  exited: Promise<BackendExit>;
  /** Best-effort termination of the process/command. */
  kill(): void;
}

/**
 * The execution carrier under a harness adapter (v2 §7):
 *
 *   Harness Adapter → Execution Backend → host process
 */
export interface ExecutionBackend {
  readonly type: "local";
  spawn(ctx: RuntimeContext, command: string[], opts?: BackendSpawnOptions): Promise<BackendProcess>;
}

export interface RuntimeResult {
  exitCode?: number;
  usage?: Usage;
  error?: string;
  /**
   * Structured failure classification (v6 §10). `usage-limit` means the
   * run died on the harness's own subscription quota — the Task page
   * surfaces a switch-harness affordance instead of a plain failure.
   */
  errorKind?: "usage-limit";
  /**
   * Opaque reference to the harness-native session this run created or
   * resumed. AgentFabric stores it verbatim; it is never interpreted.
   */
  nativeSessionRef?: string;
  /** Harness version, when the adapter knows it. */
  runtimeVersion?: string;
  /** Runtime-specific metadata to keep alongside the session reference. */
  nativeSessionMetadata?: Record<string, unknown>;
  /**
   * Harness-generated handoff: a high-quality work summary produced by
   * the harness itself (spec v1 §7), stored for the next continuation.
   */
  handoffContent?: HandoffContent;
}

/* ------------------------------------------------------------------ */
/* Harness-native authentication (v6 §2)                                */
/* ------------------------------------------------------------------ */

/**
 * Live check of a harness-native credential (v6 §2). AgentFabric detects
 * only *availability* — installed, logged in, usable. It never reads,
 * copies or stores the harness's access token, refresh token or auth
 * files; the harness keeps full ownership of its identity.
 */
export interface HarnessAuthStatus {
  /** The harness CLI is installed and runnable. */
  installed: boolean;
  /** The harness reports an authenticated session. */
  loggedIn: boolean;
  /** installed && loggedIn — the run path is usable. */
  ok: boolean;
  /** Human-readable detail, e.g. the login method ("ChatGPT"). */
  detail?: string;
  /** CLI version, when known. */
  version?: string;
  /** How to fix it when not ok (shown in the UI). */
  hint?: string;
}

/**
 * What a harness adapter can actually honor from an AgentFabric Provider
 * configuration (v4 §4): capabilities the harness cannot support are
 * declared here so the platform can warn instead of silently dropping
 * user configuration.
 */
export interface ProviderCompatibility {
  /** Harness accepts providers defined by AgentFabric (base URL + key). */
  customProvider: boolean;
  /** The configured base URL reaches the harness's real endpoint. */
  baseUrl: boolean;
  /** Custom HTTP headers reach the model requests. */
  customHeaders: boolean;
  /** Model parameter keys the harness genuinely applies. */
  supportedModelParameters: string[];
}

/**
 * The one interface every AgentFabric Runtime must implement.
 *
 * New community runtimes plug in by implementing this adapter and
 * registering it in the RuntimeRegistry — no core changes required.
 */
export interface AgentRuntimeAdapter {
  readonly kind: RuntimeKind;
  readonly name: string;
  /** Capabilities declared by this harness (spec v1 §17). */
  readonly capabilities?: Partial<RuntimeCapability>;
  /**
   * Which parts of an AgentFabric Provider configuration this harness can
   * actually honor (v4 §4). Absent means "no provider support at all".
   */
  readonly providerCompatibility?: ProviderCompatibility;
  /**
   * Credential source this harness authenticates with (v6 §2):
   * `harness-native` adapters run on the harness's own logged-in account
   * (Codex + ChatGPT) and never bind an AgentFabric Provider/Model.
   */
  readonly credentialSource?: CredentialSource;
  /**
   * Live availability check for harness-native credentials (v6 §2).
   * Detects installed/logged-in/usable without ever touching the
   * harness's token material.
   */
  checkAuth?(): Promise<HarnessAuthStatus>;
  run(ctx: RuntimeContext): Promise<RuntimeResult>;
  /** Best-effort cancellation of the currently running task. */
  cancel?(ctx: RuntimeContext): Promise<void>;
  /** Best-effort cleanup of the underlying process. */
  cleanup?(ctx: RuntimeContext): Promise<void>;
  describe?(): Record<string, unknown>;
}

/** Fallback capability set when an adapter declares nothing. */
export const DEFAULT_ADAPTER_CAPABILITIES: RuntimeCapability = {
  supportsNativeSession: false,
  supportsNativeResume: false,
  supportsStreamingEvents: false,
  supportsHandoffGeneration: false,
  supportsWorkspace: false,
  supportsInteractiveExecution: false,
};

/** Combine harness defaults with explicit runtime overrides, for executable runtimes only. */
export function effectiveCapabilities(
  adapter: AgentRuntimeAdapter | undefined,
  runtime?: Runtime
): RuntimeCapability {
  if (runtime && runtimeIsolation(runtime).status === "unavailable") {
    return { ...DEFAULT_ADAPTER_CAPABILITIES };
  }
  return { ...DEFAULT_ADAPTER_CAPABILITIES, ...adapter?.capabilities, ...runtime?.capabilities };
}

/** Registry of adapters keyed by runtime kind. */
export class RuntimeRegistry {
  private adapters = new Map<string, AgentRuntimeAdapter>();

  register(adapter: AgentRuntimeAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: string): AgentRuntimeAdapter | undefined {
    return this.adapters.get(kind);
  }

  list(): AgentRuntimeAdapter[] {
    return [...this.adapters.values()];
  }
}

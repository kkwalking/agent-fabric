import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { BlockList } from "node:net";
import { isAbsolute, join } from "node:path";
import { sessionToolsFor } from "./delegation-sessions.js";
import { DomainError, HandoffUnavailableError, isRetiredRuntime, validateNativeModel, type Run, type RunService, type HarnessCatalog, type TaskService, type WorkspaceService } from "@agentfabric/core";

const kinds = ["codex", "claude-code", "pi"] as const;
const active = new Set(["pending", "starting", "running"]);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const nativeSessionIdentifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
export type Delegation = { tokenSha256: string; workspaceIds: string[]; harnesses: string[]; sessionWorkspaceIds?: string[]; skillsDir?: string; fileUploads?: boolean; handoffLan?: { host: string; port: number } };
export type SubmitArgs = { workspaceId: string; harness: string; harnessModel?: string; requestId: string; goal: string };
export type Services = {
  tasks: Pick<TaskService, "get" | "getLive" | "list">;
  runs: Pick<RunService, "get" | "submit" | "cancel" | "events" | "forTask" | "continueTask" | "continueOptions" | "exportNativeHandoff">;
  runtimes: Pick<HarnessCatalog, "get">;
  workspaces: Pick<WorkspaceService, "get" | "requireUsable">;
};

export const MCP_DELEGATION_FILE = "mcp-delegation.json";
export function delegationFilePath(dataDir: string) {
  return join(dataDir, MCP_DELEGATION_FILE);
}

/** Validates the on-disk MCP delegation document. Kept in one place so the
 * loader and the Settings write path cannot disagree about what is valid. */
export function validateDelegationConfig(config: unknown): Delegation {
  const ids = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && identifier.test(id))
      && new Set(value).size === value.length;
  if (!object(config) || Object.keys(config).some((key) => !["tokenSha256", "workspaceIds", "harnesses", "sessionWorkspaceIds", "skillsDir", "fileUploads", "handoffLan"].includes(key)) ||
    typeof config.tokenSha256 !== "string" || !/^[a-f0-9]{64}$/.test(config.tokenSha256) ||
    !ids(config.workspaceIds) || !ids(config.harnesses) || !config.harnesses.every(h => kinds.some(kind => h === kind))) {
    throw new Error("mcp-delegation.json requires tokenSha256, workspaceIds and harnesses");
  }
  const { tokenSha256, workspaceIds, harnesses, sessionWorkspaceIds, skillsDir, fileUploads } = config;
  if (sessionWorkspaceIds !== undefined && (!ids(sessionWorkspaceIds) || !sessionWorkspaceIds.every((id) => workspaceIds.includes(id)))) {
    throw Object.assign(new Error("mcp-delegation.json sessionWorkspaceIds must be a nonempty subset of workspaceIds"),
      { code: "mcp-session-config-invalid" });
  }
  if (skillsDir !== undefined && (typeof skillsDir !== "string" || !isAbsolute(skillsDir) || skillsDir.includes("\0"))) {
    throw Object.assign(new Error("mcp-delegation.json skillsDir must be an absolute directory path"), { code: "mcp-skills-config-invalid" });
  }
  if (fileUploads !== undefined && typeof fileUploads !== "boolean") {
    throw Object.assign(new Error("mcp-delegation.json fileUploads must be a boolean"), { code: "mcp-files-config-invalid" });
  }
  const { handoffLan } = config;
  if (handoffLan !== undefined) {
    const privateNetworks = new BlockList();
    privateNetworks.addSubnet("10.0.0.0", 8);
    privateNetworks.addSubnet("172.16.0.0", 12);
    privateNetworks.addSubnet("192.168.0.0", 16);
    if (!sessionWorkspaceIds || !object(handoffLan) || Object.keys(handoffLan).some((key) => key !== "host" && key !== "port") ||
        typeof handoffLan.host !== "string" || !privateNetworks.check(handoffLan.host) ||
        typeof handoffLan.port !== "number" || !Number.isInteger(handoffLan.port) || handoffLan.port < 1024 || handoffLan.port > 65535) {
      throw new Error("handoffLan requires sessionWorkspaceIds, a private IPv4 host and a port from 1024 to 65535");
    }
    return { tokenSha256, workspaceIds, harnesses, sessionWorkspaceIds, skillsDir, fileUploads,
      handoffLan: { host: handoffLan.host, port: handoffLan.port } };
  }
  return { tokenSha256, workspaceIds, harnesses, sessionWorkspaceIds, skillsDir, fileUploads };
}

export async function readDelegationFile(dataDir: string): Promise<Delegation | undefined> {
  const raw = await readFile(delegationFilePath(dataDir), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  return validateDelegationConfig(JSON.parse(raw));
}

export async function loadDelegation(dataDir: string): Promise<Delegation | undefined> {
  return readDelegationFile(dataDir);
}

/** Writes the delegation document atomically with owner-only permissions. */
export async function writeDelegationFile(dataDir: string, config: Delegation) {
  const file = delegationFilePath(dataDir);
  const tmp = `${file}.${randomBytes(16).toString("hex")}`;
  const clean = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(tmp, JSON.stringify(clean, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export function generateDelegationToken() {
  const token = randomBytes(32).toString("hex");
  return { token, tokenSha256: digest(token) };
}

/** Operations whose change requires an Agent Fabric restart. */
export function sameDelegation(a: Delegation | undefined, b: Delegation | undefined) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function authorized(config: Delegation, header: string | undefined): boolean {
  const token = /^Bearer ([a-f0-9]{64})$/i.exec(header ?? "")?.[1];
  return token !== undefined && timingSafeEqual(Buffer.from(digest(token), "hex"), Buffer.from(config.tokenSha256, "hex"));
}

export class ToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const fields = {
  workspaceId: { type: "string", pattern: identifier.source },
  harness: { type: "string", pattern: identifier.source },
  harnessModel: { type: "string", maxLength: 256, description: "Exact model exposed by the execution host; omit for the Harness default." },
  requestId: { type: "string", pattern: identifier.source, description: "Unique submission key. Reuse only to retry the same submission." },
  goal: { type: "string", minLength: 1, maxLength: 12000 },
  runId: { type: "string", pattern: identifier.source },
};
const definitions = {
  list_workspaces: { description: "List authorized workspace IDs and allowed Codex, Claude Code, and Pi Harness keys.", keys: [] },
  submit_task: { description: "Start a fresh Agent Fabric run in an authorized workspace using a listed Harness; returns IDs immediately.", keys: ["workspaceId", "harness", "requestId", "goal"] },
  get_task: { description: "Check a delegated run by runId and retrieve its result after it finishes.", keys: ["runId"] },
  cancel_task: { description: "Request cancellation of a delegated run by runId. Workspace changes are preserved.", keys: ["runId"] },
} as const;
type ToolName = keyof typeof definitions;
export const isTool = (name: unknown): name is ToolName => typeof name === "string" && Object.hasOwn(definitions, name);
export const delegationTools = Object.entries(definitions).map(([name, { description, keys }]) => ({
  name, description,
  inputSchema: {
    type: "object",
    properties: { ...Object.fromEntries(keys.map((key) => [key, fields[key]])), ...(name === "submit_task" ? { harnessModel: fields.harnessModel } : {}) },
    required: keys,
    additionalProperties: false,
  },
}));

const agentToolNames = ["list_workspaces", "submit_task", "get_task"] as const;
/** The Agent endpoint offers single-goal dispatch only: no cancellation, no
 * session tools, and no execution options such as harnessModel. */
export const agentDelegationTools = [
  delegationTools.find((tool) => tool.name === "list_workspaces")!,
  {
    name: "submit_task",
    description: "Submit one goal to an authorized workspace. A task accepts exactly one goal and returns runId immediately.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { workspaceId: fields.workspaceId, harness: fields.harness, requestId: fields.requestId, goal: fields.goal },
      required: ["workspaceId", "harness", "requestId", "goal"],
    },
  },
  delegationTools.find((tool) => tool.name === "get_task")!,
];
export const isAgentTool = (name: unknown): name is (typeof agentToolNames)[number] =>
  typeof name === "string" && (agentToolNames as readonly string[]).includes(name);

const sessionToolDefinitions = {
  list_sessions: {
    description: "List existing Agent Fabric sessions in a workspace explicitly authorized for session access. Use the latest runId as fromRunId when continuing.",
    properties: { workspaceId: fields.workspaceId, limit: { type: "integer", minimum: 1, maximum: 100 } },
    required: ["workspaceId"],
  },
  continue_session: {
    description: "Send a message to an existing Agent Fabric conversation's current native session. It never creates a fresh session or changes Harness.",
    properties: {
      taskId: fields.runId, fromRunId: fields.runId, requestId: fields.requestId, harnessModel: fields.harnessModel,
      message: { type: "string", minLength: 1, maxLength: 12000 },
    },
    required: ["taskId", "fromRunId", "requestId", "message"],
  },
  generate_handoff: {
    description: "Generate portable Handoff Markdown from an authorized native session on this host. Does not adopt it, start a run, or change the source session.",
    properties: {
      workspaceId: fields.workspaceId,
      harness: fields.harness,
      sessionId: { type: "string", pattern: nativeSessionIdentifier.source },
      sessionPath: { type: "string", minLength: 1, maxLength: 4096, description: "Absolute path to a transcript recognized by the selected Harness on the execution host." },
      targetHarness: fields.harness,
    },
    required: ["workspaceId", "harness"],
    oneOf: [{ required: ["sessionId"] }, { required: ["sessionPath"] }],
  },
} as const;

type SessionToolName = keyof typeof sessionToolDefinitions;
export const isSessionTool = (name: unknown): name is SessionToolName =>
  typeof name === "string" && Object.hasOwn(sessionToolDefinitions, name);
export const delegationSessionTools = Object.entries(sessionToolDefinitions).map(([name, { description, ...schema }]) => ({
  name, description, inputSchema: { type: "object", additionalProperties: false, ...schema },
}));

export function nativeHandoffArgs(input: unknown) {
  if (!object(input) || Object.keys(input).some((key) => !Object.hasOwn(sessionToolDefinitions.generate_handoff.properties, key))) {
    throw new ToolError("invalid-arguments", "Expected workspaceId, harness, either sessionId or sessionPath, and optional targetHarness.");
  }
  const { workspaceId, harness, sessionId, sessionPath, targetHarness } = input;
  const id = (value: unknown): value is string => typeof value === "string" && identifier.test(value);
  if (!id(workspaceId) || !id(harness) || (targetHarness !== undefined && !id(targetHarness)) ||
      ((sessionId === undefined) === (sessionPath === undefined)) ||
      (sessionId !== undefined && (typeof sessionId !== "string" || !nativeSessionIdentifier.test(sessionId))) ||
      (sessionPath !== undefined && (typeof sessionPath !== "string" || sessionPath.length > 4096 ||
        !isAbsolute(sessionPath) || /[\x00-\x1f\x7f]/.test(sessionPath)))) {
    throw new ToolError("invalid-arguments", "Supply a valid workspaceId, Harness, and exactly one native session ID or absolute transcript path.");
  }
  return { workspaceId, harness, sessionId, sessionPath, targetHarness } as {
    workspaceId: string; harness: string; sessionId?: string; sessionPath?: string; targetHarness?: string;
  };
}

function summary(run: Run) {
  return { taskId: run.taskId, runId: run.id, status: run.status, harness: run.harness, workspaceId: run.workspaceId };
}

export function toolResult<T extends object>(data: T, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, ...(isError ? { isError } : {}) };
}

export function toolFailure(error: unknown) {
  // Internal diagnostics may contain paths or credentials.
  if (error instanceof ToolError) return toolResult({ code: error.code, message: error.message }, true);
  if (error instanceof HandoffUnavailableError) {
    return toolResult({ code: error.code, message: "Handoff generation is unavailable. Check the configured Handoff model in Fabric." }, true);
  }
  return toolResult({
    code: error instanceof DomainError ? error.code : "delegation-failed",
    message: "Agent Fabric could not complete this operation. Check the task and configuration in Fabric.",
  }, true);
}

function toolArgs(name: ToolName, inputs: unknown): Record<string, string> {
  const keys: readonly string[] = definitions[name].keys;
  const args = inputs === undefined ? {} : inputs;
  if (!object(args) || Object.keys(args).some(key => !keys.includes(key) && !(name === "submit_task" && key === "harnessModel")) || keys.some((key) =>
    !Object.hasOwn(args, key) || typeof args[key] !== "string" ||
    (key === "goal" ? !(args[key] as string).trim() || (args[key] as string).includes("\0") || (args[key] as string).length > 12000 : !identifier.test(args[key] as string)),
  )) throw new ToolError("invalid-arguments", `Expected only: ${keys.join(", ") || "no arguments"}.`);
  return args as Record<string, string>;
}

const delegationKey = (requestId: string, confirmationTaskId?: string) =>
  digest(confirmationTaskId === undefined ? requestId : `mcp-confirmation:${confirmationTaskId}`);
const submissionFingerprint = ({ workspaceId, harness, harnessModel, goal }: SubmitArgs) => digest(JSON.stringify([workspaceId, harness, harnessModel, goal]));
export const runIdForMcpTask = (requestId: string, confirmationTaskId?: string) =>
  `run_mcp_${delegationKey(requestId, confirmationTaskId)}`;
export const delegationOwner = (config: Delegation) => digest(config.tokenSha256);
export const runIsActive = (run: Run) => active.has(run.status);

export function handoffExporter(runs: Pick<Services["runs"], "exportNativeHandoff">) {
  let exporting = 0;
  return async (args: ReturnType<typeof nativeHandoffArgs>, signal?: AbortSignal, includeSourceWorkingDirectory = false) => {
    if (exporting >= 2) throw new ToolError("handoff-busy", "Two Handoff exports are already running. Try again after one finishes.");
    exporting++;
    try {
      const result = await runs.exportNativeHandoff(args, { signal, includeSourceWorkingDirectory });
      if (Buffer.byteLength(result.handoffText, "utf8") > 1024 * 1024) {
        throw new ToolError("handoff-too-large", "The generated Handoff exceeded the MCP response size limit.");
      }
      return { content: [{ type: "text", text: result.handoffText }], structuredContent: result };
    } finally {
      exporting--;
    }
  };
}

export function delegationToolsFor(config: Delegation, services: Services, exportHandoff = handoffExporter(services.runs)) {
  const { tasks, runs, runtimes, workspaces } = services;
  const sessions = sessionToolsFor(config, services);
  const owner = delegationOwner(config);
  const pending = new Map<string, Promise<Run>>();
  function workspace(id: string) {
    return config.workspaceIds.includes(id) ? workspaces.get(id) : undefined;
  }
  function runtime(id: string) {
    const r = config.harnesses.includes(id) ? runtimes.get(id) : undefined;
    return r?.enabled && r.usableInTask && kinds.some((kind) => kind === r.kind) ? r : undefined;
  }
  function delegatedRun(runId: string, expected?: SubmitArgs): Run {
    if (!expected) {
      const continued = sessions.continuedRun(runId);
      if (continued) return continued;
    }
    const run = runs.get(runId);
    const task = run && tasks.getLive(run.taskId);
    if (!run || !task || task.metadata?.delegationRunId !== run.id ||
      (expected && task.metadata.delegationFingerprint !== submissionFingerprint(expected)) ||
      (task.metadata.delegationOwner !== undefined && task.metadata.delegationOwner !== owner) ||
      !run.workspaceId || !workspace(run.workspaceId) || !run.harness || !config.harnesses.includes(run.harness)) {
      throw new ToolError("run-not-found", "No accessible delegated run has that ID.");
    }
    return run;
  }

  function prepare(inputs: unknown, allowModel = true): SubmitArgs {
    const { workspaceId, harness, requestId, goal } = toolArgs("submit_task", inputs);
    if (!allowModel && object(inputs) && inputs.harnessModel !== undefined) {
      throw new ToolError("invalid-arguments", "This endpoint accepts no execution options. Submit only workspaceId, harness, requestId and goal.");
    }
    if (!workspace(workspaceId)) throw new ToolError("workspace-not-allowed", "Select an authorized workspace from list_workspaces.");
    workspaces.requireUsable(workspaceId);
    const selected = runtime(harness);
    if (!selected) throw new ToolError("runtime-not-allowed", "Select an allowed Harness from list_workspaces.");
    if (isRetiredRuntime(selected)) {
      throw new ToolError("runtime-unavailable", "Select an allowed Harness from list_workspaces.");
    }
    const rawModel = allowModel && object(inputs) ? inputs.harnessModel : undefined;
    let harnessModel: string | undefined;
    try { harnessModel = validateNativeModel(rawModel); }
    catch { throw new ToolError("invalid-arguments", "harnessModel must be an exact model identifier."); }
    return { workspaceId, harness, harnessModel, requestId, goal };
  }

  async function submit(inputs: unknown, confirmationTaskId?: string, bindOwner = false, allowModel = true): Promise<Run> {
    const args = prepare(inputs, allowModel);
    const { workspaceId, harness, harnessModel, requestId, goal } = args;
    const key = delegationKey(requestId, confirmationTaskId);
    const taskId = `task_mcp_${key}`;
    const runId = `run_mcp_${key}`;
    const fingerprint = submissionFingerprint(args);
    // Concurrent retries wait for the one submitter; on restart, the Task and
    // Run records bind the idempotency key to its first accepted request.
    const inflight = pending.get(taskId);
    if (inflight) await inflight;
    const existing = tasks.get(taskId);
    if (existing) {
      if (existing.metadata?.delegationFingerprint !== fingerprint) {
        throw new ToolError("request-id-conflict", "This requestId is already bound to another submission.");
      }
      const run = runs.get(runId);
      if (!run) throw new ToolError("submission-interrupted", "Submission stopped before a run was created. Inspect the task in Fabric before trying a new requestId.");
      return delegatedRun(runId);
    }
    const submission = runs.submit({
      // Adapters pass the prompt as a positional CLI argument. Use a fixed
      // prefix so a caller cannot supply a flag or a Pi @file argument.
      id: taskId, workspaceId, harness, harnessModel, title: goal.trim().slice(0, 80),
      prompt: `Complete this delegated task:\n\n${goal}`,
      metadata: { source: "mcp-delegation", delegationRunId: runId, delegationFingerprint: fingerprint,
        ...(bindOwner ? { delegationOwner: owner } : {}) },
    }, { runId }).then(({ run }) => run);
    pending.set(taskId, submission);
    try {
      return await submission;
    } finally {
      pending.delete(taskId);
    }
  }

  async function callSession(name: SessionToolName, inputs: unknown, signal?: AbortSignal) {
    try {
      if (!config.sessionWorkspaceIds?.length) throw new ToolError("session-access-disabled", "Session access is not enabled.");
      if (name === "list_sessions") return toolResult(await sessions.list(inputs));
      if (name === "continue_session") return toolResult(await sessions.continue(inputs));
      const args = nativeHandoffArgs(inputs);
      if (!config.sessionWorkspaceIds.includes(args.workspaceId) || workspace(args.workspaceId)?.type !== "local") {
        throw new ToolError("workspace-not-allowed", "Choose a workspace explicitly authorized for session access.");
      }
      workspaces.requireUsable(args.workspaceId);
      if (!config.harnesses.includes(args.harness) || (args.targetHarness && !config.harnesses.includes(args.targetHarness))) {
        throw new ToolError("runtime-not-allowed", "Choose an authorized source and optional target Harness.");
      }
      return await exportHandoff(args, signal);
    } catch (error) {
      return toolFailure(error);
    }
  }

  async function call(name: ToolName, inputs: unknown, allowModel = true) {
    try {
      if (name === "submit_task") return toolResult(summary(await submit(inputs, undefined, false, allowModel)));
      const strings = toolArgs(name, inputs);
      if (name === "list_workspaces") {
        return toolResult({
          workspaces: config.workspaceIds.flatMap((id) => {
            const ws = workspace(id);
            return ws?.type === "local" ? [{ id, name: ws.name }] : [];
          }),
          ...(config.sessionWorkspaceIds ? {
            sessionWorkspaceIds: config.sessionWorkspaceIds.filter((id) => workspace(id)?.type === "local"),
          } : {}),
          harnesses: config.harnesses.flatMap((id) => {
            const r = runtime(id);
            return r && !isRetiredRuntime(r) ? [{ id, name: r.name, kind: r.kind }] : [];
          }),
        });
      }
      const run = delegatedRun(strings.runId);
      if (name === "cancel_task") {
        const requested = active.has(run.status);
        const current = requested ? await runs.cancel(run.id) : run;
        if (!current) throw new ToolError("run-not-found", "The delegated run no longer exists.");
        return toolResult({ ...summary(current), cancellationRequested: requested });
      }
      if (active.has(run.status)) return toolResult(summary(run));
      const final = (await runs.events(run.id)).slice().reverse().find((event) => event.type === "agent.message" &&
        event.data.role === "assistant" && typeof event.data.content === "string" && event.data.content.trim());
      const answer = final?.data.content as string | undefined;
      return toolResult({
        ...summary(run), artifactIds: run.artifactIds,
        ...(run.errorKind ? { errorKind: run.errorKind } : {}),
        ...(answer === undefined ? {} : { answer: answer.slice(0, 24000), answerTruncated: answer.length > 24000 }),
      });
    } catch (error) {
      return toolFailure(error);
    }
  }
  return { call, callSession, prepare, submit, delegatedRun };
}

import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Run, Task } from "@agentfabric/core";
import { isRetiredRuntime, validateNativeModel } from "@agentfabric/core";
import { delegationOwner, object, runIsActive, ToolError, type Delegation, type Services } from "./delegation.js";

const harnessKinds = new Set(["codex", "claude-code", "pi"]);
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;

function checkedId(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function strictObject(input: unknown, keys: readonly string[]) {
  if (!object(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new ToolError("invalid-arguments", "The session tool received unexpected arguments.");
  }
  return input;
}

type SessionServices = {
  tasks: Pick<Services["tasks"], "getLive" | "list">;
  runs: Pick<Services["runs"], "get" | "forTask" | "continueTask" | "continueOptions">;
  runtimes: Services["runtimes"];
  workspaces: Pick<Services["workspaces"], "get">;
};

export function sessionToolsFor(config: Delegation, { tasks, runs, runtimes, workspaces }: SessionServices) {
  const owner = delegationOwner(config);
  const pending = new Map<string, { fingerprint: string; promise: Promise<Run> }>();
  const allowedWorkspace = (id: string | undefined) => {
    if (!id || !config.workspaceIds.includes(id) || !config.sessionWorkspaceIds?.includes(id)) return;
    const workspace = workspaces.get(id);
    return workspace?.type === "local" ? workspace : undefined;
  };
  const allowedHarness = (id: string | undefined) => {
    if (!id || !config.harnesses.includes(id)) return;
    const runtime = runtimes.get(id);
    return runtime?.enabled && runtime.usableInTask && !isRetiredRuntime(runtime) &&
      harnessKinds.has(runtime.kind) ? runtime : undefined;
  };

  const accessible = (task: Task | undefined, run?: Run) => {
    if (!task || task.metadata?.board || task.secretIds?.length || Object.keys(task.env ?? {}).length ||
        (task.metadata?.delegationOwner !== undefined && task.metadata.delegationOwner !== owner)) return;
    const workspace = allowedWorkspace(task.workspaceId);
    if (!workspace || (run && (run.taskId !== task.id || run.workspaceId !== workspace.id || !allowedHarness(run.harness)))) return;
    return workspace;
  };

  function continuedRun(runId: string): Run | undefined {
    const run = runs.get(runId);
    const task = run && tasks.getLive(run.taskId);
    return run?.mcpContinuation?.owner === owner && accessible(task, run) ? run : undefined;
  }

  async function checkResume(task: Task, previous: Run) {
    const workspace = accessible(task, previous);
    if (!workspace || !previous.harness) throw new ToolError("session-not-found", "No accessible conversation has that ID.");
    if (runIsActive(previous)) throw new ToolError("task-busy", "Wait for the current turn before sending a follow-up message.");
    const status = runs.continueOptions(task.id, previous.harness);
    const ref = status.resumableSession;
    if (status.latestRun?.id !== previous.id || !status.resumeAvailable || status.handoffReady ||
        !ref || ref.id !== previous.runtimeSessionRefId || ref.harness !== previous.harness ||
        ref.workspaceId !== workspace.id) {
      throw new ToolError("resume-unavailable", "The conversation has no compatible native session or has a pending handoff.");
    }
    // Admin import can explicitly associate a transcript with a different
    // workspace. Do not let that association authorize an MCP client to use
    // native history from an unapproved directory.
    if (ref.metadata?.imported === true) {
      const cwd = ref.metadata.cwd;
      if (typeof cwd !== "string" || !isAbsolute(cwd) || !workspace.path || !isAbsolute(workspace.path)) {
        throw new ToolError("resume-unavailable", "The conversation's native working directory could not be verified.");
      }
      const [actual, expected] = await Promise.all([realpath(cwd), realpath(workspace.path)]).catch(() => [undefined, undefined]);
      const usable = actual && actual === expected;
      if (!usable) throw new ToolError("resume-unavailable", "The conversation's native working directory could not be verified.");
    }
    return { workspace, ref, harness: previous.harness };
  }

  async function list(inputs: unknown) {
    const { workspaceId, limit = 50 } = strictObject(inputs, ["workspaceId", "limit"]);
    if (!checkedId(workspaceId) || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ToolError("invalid-arguments", "Provide a valid workspaceId and an optional integer limit between 1 and 100.");
    }
    if (!allowedWorkspace(workspaceId)) throw new ToolError("workspace-not-allowed", "Select an authorized session workspace.");
    const sessions: Array<{ taskId: string; title: string; harness: string; runId: string }> = [];
    for (const task of tasks.list({ deleted: false }).filter((row) => row.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
      const latest = runs.forTask(task.id).at(-1);
      if (!latest || !accessible(task, latest)) continue;
      try {
        const { harness } = await checkResume(task, latest);
        if (tasks.getLive(task.id)?.workspaceId !== workspaceId || runs.forTask(task.id).at(-1)?.id !== latest.id) continue;
        sessions.push({ taskId: task.id, title: Array.from(task.title).slice(0, 240).join(""), harness, runId: latest.id });
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
      }
      if (sessions.length >= limit) break;
    }
    return { sessions };
  }

  function result(run: Run) {
    return { taskId: run.taskId, runId: run.id, status: run.status, harness: run.harness, workspaceId: run.workspaceId, continuity: "resume" as const };
  }

  async function continueSession(inputs: unknown) {
    const { taskId, fromRunId, message, requestId, harnessModel: rawModel } =
      strictObject(inputs, ["taskId", "fromRunId", "message", "requestId", "harnessModel"]);
    if (!checkedId(taskId) || !checkedId(fromRunId) || !checkedId(requestId) ||
        typeof message !== "string" || !message.trim() || message.includes("\0") || message.length > 12000 ||
        (rawModel !== undefined && (typeof rawModel !== "string" || !rawModel.trim() || rawModel.length > 256))) {
      throw new ToolError("invalid-arguments", "Provide taskId, fromRunId, a non-empty message, and a unique requestId.");
    }
    let model: string | undefined;
    try { model = validateNativeModel(rawModel); }
    catch { throw new ToolError("invalid-arguments", "harnessModel must be an exact model identifier."); }
    const task = tasks.getLive(taskId);
    const anchor = runs.get(fromRunId);
    if (!task || !anchor || !accessible(task, anchor)) {
      throw new ToolError("session-not-found", "No accessible conversation matches that task and run.");
    }
    const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const runId = `run_mcp_followup_${hash([owner, requestId])}`;
    const fingerprint = hash([taskId, fromRunId, message, model]);
    const conflict = () => new ToolError("request-id-conflict", "This requestId is already bound to a different follow-up message.");
    const existing = runs.get(runId);
    if (existing) {
      const owned = continuedRun(runId);
      if (!owned) throw new ToolError("session-not-found", "No accessible conversation matches that request.");
      if (owned.mcpContinuation?.fingerprint !== fingerprint) throw conflict();
      return result(owned);
    }
    const inflight = pending.get(runId);
    if (inflight) {
      if (inflight.fingerprint !== fingerprint) throw conflict();
      await inflight.promise;
      const retry = continuedRun(runId);
      if (!retry) throw new ToolError("session-not-found", "No accessible conversation matches that request.");
      return result(retry);
    }
    const latest = runs.forTask(taskId).at(-1);
    if (latest?.id !== fromRunId) throw new ToolError("task-state-invalid", "The conversation advanced. List sessions before sending again.");
    const promise = (async () => {
      const { workspace, ref, harness } = await checkResume(task, anchor);
      const { run } = await runs.continueTask(taskId, {
        // A positional argument starting with '-', or Pi's '@', must remain
        // text. The bare message is what the thread displays and hands off.
        prompt: `Continue the conversation with this message:\n\n${message}`,
        fromRunId, mode: "resume", workspaceId: workspace.id, harness,
        harnessModel: model ?? ref.harnessModel ?? anchor.harnessModel,
      }, {
        requireNativeResume: true, nativeRunId: runId,
        mcpContinuation: { owner, fingerprint, expectedSessionRefId: ref.id, originalMessage: message },
      });
      return run;
    })();
    pending.set(runId, { fingerprint, promise });
    try {
      await promise;
      const run = continuedRun(runId);
      if (!run) throw new ToolError("session-not-found", "No accessible conversation matches that request.");
      return result(run);
    } finally {
      pending.delete(runId);
    }
  }
  return { list, continue: continueSession, continuedRun };
}

import { createHmac, randomUUID } from "node:crypto";
import type { McpDelegationTask, Run, Store } from "@agentfabric/core";
import { delegationOwner, delegationTools, object, runIdForMcpTask, runIsActive, toolFailure, ToolError, toolResult,
  type Delegation, type delegationToolsFor, type SubmitArgs } from "./delegation.js";

export type RpcId = string | number;
export class RpcFault extends Error {
  constructor(readonly code: number, message: string, readonly data?: object) { super(message); }
}
export const tasksExtension = "io.modelcontextprotocol/tasks";
export const missingCapability = (requiredCapabilities: object) =>
  new RpcFault(-32021, "Missing required client capability", { requiredCapabilities });
export const taskCapability = { extensions: { [tasksExtension]: {} } };
export const formCapability = { elicitation: { form: {} } };
export const confirmedTool = {
  ...delegationTools.find((tool) => tool.name === "submit_task")!,
  name: "submit_confirmed_task",
  description: "Ask the user to confirm a specific local Agent Fabric delegation before starting a run.",
};

const collection = "mcpDelegationTasks";
const invalid = (message: string) => new RpcFault(-32602, message);
const expiresMs = 15 * 60_000;
const expired = (row: McpDelegationTask) => Date.now() >= Date.parse(row.createdAt) + expiresMs;
const fabricRunId = (row: McpDelegationTask) => runIdForMcpTask(row.args.requestId, row.confirmationId && row.id);
type Snapshot = {
  taskId: string; createdAt: string; lastUpdatedAt: string; ttlMs: number | null; pollIntervalMs: number;
  status: "input_required" | "working" | "completed" | "cancelled";
  failure?: McpDelegationTask["failure"]; run?: Run;
};

function form(row: McpDelegationTask) {
  return {
    [row.confirmationId!]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: `Start a local Agent Fabric run in workspace ${row.args.workspaceId} with Harness ${row.args.harness}${row.args.harnessModel ? ` and model ${row.args.harnessModel}` : ""}?\n\nGoal: ${row.args.goal}`,
        requestedSchema: {
          type: "object", properties: { confirmed: { type: "boolean", title: "Start this run" } }, required: ["confirmed"],
        },
      },
    },
  };
}

function decision(row: McpDelegationTask, responses: unknown): "accepted" | "declined" | "cancelled" | undefined {
  if (!object(responses)) throw invalid("Expected inputResponses");
  const reply = responses[row.confirmationId!];
  if (reply === undefined) return undefined;
  if (!object(reply)) throw invalid("Invalid confirmation response");
  if (reply.action === "decline" || reply.action === "cancel") {
    if (reply.content !== undefined) throw invalid("A declined or cancelled confirmation cannot include fields");
    return reply.action === "decline" ? "declined" : "cancelled";
  }
  if (reply.action !== "accept" || !object(reply.content) || Object.keys(reply.content).length !== 1 ||
    typeof reply.content.confirmed !== "boolean") throw invalid("Expected a boolean confirmed field");
  return reply.content.confirmed ? "accepted" : "declined";
}

export function delegationTasksFor(config: Delegation, store: Store, delegation: ReturnType<typeof delegationToolsFor>) {
  const owner = delegationOwner(config);
  const sign = (...parts: string[]) => createHmac("sha256", config.tokenSha256).update(JSON.stringify(parts)).digest("hex");
  const locks = new Map<string, Promise<unknown>>();
  let storageFailed = false;
  const storageError = () => new RpcFault(-32603, "Fabric could not persist MCP task state");
  async function durable<T>(write: () => Promise<T>): Promise<T> {
    try { return await write(); }
    catch {
      // Store mutates memory before saving. Never expose an in-memory-only
      // handle or accept more decisions after persistence has failed.
      storageFailed = true;
      console.error("[agent-fabric] MCP task persistence failed");
      throw storageError();
    }
  }
  async function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prior = locks.get(id);
    const current = (prior?.catch(() => undefined) ?? Promise.resolve()).then(() => {
      if (storageFailed) throw storageError();
      return fn();
    });
    locks.set(id, current);
    try { return await current; } finally { if (locks.get(id) === current) locks.delete(id); }
  }
  function find(id: string, mode: McpDelegationTask["mode"]) {
    const row = store.get<McpDelegationTask>(collection, id);
    if (!row || row.mode !== mode || row.owner !== owner || !config.workspaceIds.includes(row.args.workspaceId) ||
      !config.harnesses.includes(row.args.harness)) throw invalid("No accessible MCP task or confirmation has that ID");
    return row;
  }
  async function transition(row: McpDelegationTask, phase: McpDelegationTask["phase"], failure?: McpDelegationTask["failure"]) {
    const updated = await durable(() => store.update<McpDelegationTask>(collection, row.id, { phase, failure, updatedAt: new Date().toISOString() }));
    if (!updated) throw storageError();
    return updated;
  }
  async function launch(row: McpDelegationTask) {
    row = await transition(row, "starting");
    try {
      await delegation.submit(row.args, row.confirmationId && row.id, true);
    } catch (error) {
      return transition(row, "finished", toolFailure(error).structuredContent);
    }
    return transition(row, "started");
  }
  function snapshot(row: McpDelegationTask): Snapshot {
    const base = { taskId: row.id, createdAt: row.createdAt, lastUpdatedAt: row.updatedAt, ttlMs: null, pollIntervalMs: 500 };
    if (row.phase === "waiting") return expired(row)
      ? { ...base, status: "completed" as const, failure: { code: "confirmation-expired", message: "The confirmation expired without starting a run." } }
      : { ...base, status: "input_required" as const };
    if (row.phase === "cancelled") return { ...base, status: "cancelled" as const };
    if (row.phase === "declined" || row.phase === "finished") return { ...base, status: "completed" as const, failure: row.failure };
    let run;
    try { run = delegation.delegatedRun(fabricRunId(row), row.args); }
    catch (error) {
      if (!(error instanceof ToolError)) throw error;
      if (row.phase === "started") throw invalid("The Fabric run no longer exists or is not accessible");
      // A restart between the approved transition and run creation must never replay the submission.
      return { ...base, status: "completed" as const, failure: { code: "submission-interrupted", message: "Fabric did not record a run before interruption. Check Fabric before trying a new requestId." } };
    }
    return { ...base, lastUpdatedAt: run.updatedAt > base.lastUpdatedAt ? run.updatedAt : base.lastUpdatedAt, run,
      status: runIsActive(run) ? "working" as const : run.status === "cancelled" ? "cancelled" as const : "completed" as const };
  }
  function taskSeed(row: McpDelegationTask) {
    const { failure: _failure, run: _run, ...task } = snapshot(row);
    return { resultType: "task", ...task };
  }

  async function create(args: SubmitArgs, confirm: boolean, mode: McpDelegationTask["mode"], rpcId: RpcId) {
    const id = sign(confirm ? confirmedTool.name : "submit_task", args.requestId);
    return serial(id, async () => {
      let row = store.get<McpDelegationTask>(collection, id);
      if (row) {
        row = find(id, mode);
        if (JSON.stringify(row.args) !== JSON.stringify(args)) throw new ToolError("request-id-conflict", "This requestId is already bound to another submission.");
      } else {
        const now = new Date().toISOString();
        row = await durable(() => store.insert<McpDelegationTask>(collection, {
          id, owner, args, mode, createdAt: now, updatedAt: now, phase: confirm ? "waiting" : "starting",
          ...(confirm ? { confirmationId: randomUUID() } : {}), ...(mode === "form" ? { requestRpcId: rpcId } : {}),
        }));
        if (!confirm) row = await launch(row);
      }
      if (mode === "task") return taskSeed(row);
      const state = snapshot(row);
      if (state.status !== "input_required") throw new ToolError("confirmation-closed", "This confirmation is no longer open. Check Fabric before trying a new requestId.");
      if (row.requestRpcId !== rpcId) {
        // Do not replace the initial ID; each active confirmation has exactly one retry contract.
        throw invalid("A confirmation for this requestId already exists");
      }
      return { resultType: "input_required", inputRequests: form(row), requestState: sign("form", row.id, row.confirmationId!) };
    });
  }

  async function respond(row: McpDelegationTask, answer: ReturnType<typeof decision>) {
    if (answer === "accepted") return launch(row);
    if (answer === "declined") return transition(row, "declined", { code: "confirmation-declined", message: "The user declined. No run was started." });
    if (answer === "cancelled") return transition(row, "cancelled");
    return row;
  }

  return {
    async call(params: Record<string, unknown>, rpcId: RpcId, confirm: boolean, tasksCap: boolean) {
      try {
        const args = delegation.prepare(params.arguments);
        if (params.requestState === undefined && params.inputResponses === undefined) return await create(args, confirm, tasksCap ? "task" : "form", rpcId);
        if (!confirm || typeof params.requestState !== "string" || params.requestState.length !== 64) throw invalid("Invalid confirmation requestState");
        const id = sign(confirmedTool.name, args.requestId);
        return await serial(id, async () => {
          const row = find(id, "form");
          if (row.phase !== "waiting" || expired(row) || rpcId === row.requestRpcId ||
            sign("form", id, row.confirmationId!) !== params.requestState || JSON.stringify(row.args) !== JSON.stringify(args)) {
            throw invalid("Invalid, expired or consumed confirmation");
          }
          const answer = decision(row, params.inputResponses);
          if (!answer) throw invalid("No matching confirmation response");
          const updated = await respond(row, answer);
          if (updated.phase === "started") return delegation.call("get_task", { runId: fabricRunId(updated) });
          return toolResult(updated.failure ?? { code: "confirmation-cancelled", message: "The user cancelled. No run was started." }, true);
        });
      } catch (error) {
        if (error instanceof RpcFault) throw error;
        return toolFailure(error);
      }
    },
    async handle(method: string, params: Record<string, unknown>, formCap: boolean) {
      const id = params.taskId;
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw invalid("Invalid taskId");
      return serial(id, async () => {
        const row = find(id, "task");
        const { failure, run, ...task } = snapshot(row);
        switch (method) {
          case "tasks/get":
            if (task.status === "input_required") {
              if (!formCap) throw missingCapability(formCapability);
              return { ...task, inputRequests: form(row) };
            }
            if (task.status !== "completed") return task;
            if (!run) return { ...task, result: { resultType: "complete", ...toolResult(failure!, true) } };
            return { ...task, result: { resultType: "complete", ...await delegation.call("get_task", { runId: run.id }),
              ...(run.status !== "completed" ? { isError: true } : {}) } };
          case "tasks/update":
            if (task.status === "input_required") {
              if (!formCap) throw missingCapability(formCapability);
              await respond(row, decision(row, params.inputResponses));
            }
            return {};
          case "tasks/cancel":
            if (task.status === "input_required") await transition(row, "cancelled");
            if (task.status === "working" && run) {
              const result = await delegation.call("cancel_task", { runId: run.id });
              if (result.isError) throw new RpcFault(-32603, "Fabric could not request cancellation");
            }
            return {};
          default: throw new RpcFault(-32601, "Method not found");
        }
      });
    },
  };
}

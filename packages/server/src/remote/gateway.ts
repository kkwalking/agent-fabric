import { link, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DomainError, isRetiredRuntime, validateNativeModel, type Run, type RunService, type HarnessCatalog, type TaskService, type WorkspaceService } from "@agentfabric/core";
import { connectRemoteHost, relayEndpoint } from "./link.js";
import { digest, equalHash, failure, idPattern, keyPattern, record, type Reply } from "./wire.js";

type Services = {
  tasks: Pick<TaskService, "getLive" | "list">;
  runs: Pick<RunService, "get" | "forTask" | "submit" | "continueTask" | "continueOptions" | "cancel" | "events">;
  runtimes: Pick<HarnessCatalog, "get" | "validateLaunch">;
  workspaces: Pick<WorkspaceService, "get" | "requireUsable">;
};
type Config = { relayUrl: string; relayKey: string; pairingSha256: string; pairingExpiresAt: string; workspaceIds: string[]; harnesses: string[] };
const kinds = new Set(["codex", "claude-code", "pi"]);
const active = new Set(["pending", "starting", "running"]);
const ok = (data: unknown): Reply => ({ ok: true, data });
const missing = () => failure("not-found", "No accessible task or run has that ID.");
const brief = (run: Run) => ({ id: run.id, taskId: run.taskId, harness: run.harness, status: run.status, createdAt: run.createdAt });

async function readOptional(file: string): Promise<string | undefined> {
  return readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}
async function configAt(dataDir: string): Promise<Config | undefined> {
  const raw = await readOptional(join(dataDir, "remote-access.json"));
  if (raw === undefined) return undefined;
  const value: unknown = JSON.parse(raw);
  const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 64
    && v.every((x) => typeof x === "string" && idPattern.test(x)) && new Set(v).size === v.length;
  if (!record(value) || Object.keys(value).length !== 6 ||
      typeof value.relayUrl !== "string" || typeof value.relayKey !== "string" || !keyPattern.test(value.relayKey) ||
      typeof value.pairingSha256 !== "string" || !keyPattern.test(value.pairingSha256) ||
      typeof value.pairingExpiresAt !== "string" || !Number.isFinite(Date.parse(value.pairingExpiresAt)) ||
      !ids(value.workspaceIds) || !ids(value.harnesses) || !value.harnesses.every(h => kinds.has(h))) {
    throw new Error("Invalid remote-access.json: expected relayUrl, relayKey, pairingSha256, pairingExpiresAt, workspaceIds and harnesses");
  }
  return { relayUrl: relayEndpoint(value.relayUrl), relayKey: value.relayKey, pairingSha256: value.pairingSha256,
    pairingExpiresAt: value.pairingExpiresAt, workspaceIds: value.workspaceIds, harnesses: value.harnesses };
}
async function publish(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await rename(temp, file);
}
/** Keep the initial claim durable even if the response is lost or the host restarts. */
async function claim(file: string, value: unknown): Promise<boolean> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(temp, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  } finally { await rm(temp, { force: true }); }
}

export async function makeRemoteGateway(dataDir: string, services: Services) {
  const boot = await configAt(dataDir);
  if (!boot) return undefined;
  const dir = join(dataDir, "remote-access");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { tasks, runs, runtimes, workspaces } = services;
  const lockedTasks = new Set<string>();
  const dispatch = async (input: unknown): Promise<Reply> => {
    try {
      const scope = await configAt(dataDir);
      if (!scope || scope.relayUrl !== boot.relayUrl || scope.relayKey !== boot.relayKey) {
        return failure("remote-disabled", "Remote access is disabled or the link needs a host restart.");
      }
      if (!record(input) || !record(input.args) || typeof input.op !== "string") {
        return failure("bad-request", "Invalid remote request.");
      }
      const args = input.args;
      const keys = (expected: string[]) => Object.keys(args).length === expected.length && expected.every((k) => Object.hasOwn(args, k));
      const pairPath = join(dir, `device-${scope.pairingSha256}.json`);
      if (input.op === "pair") {
        if (!keys(["invite", "deviceKey"]) || typeof args.deviceKey !== "string" || !keyPattern.test(args.deviceKey) ||
            !equalHash(scope.pairingSha256, args.invite)) return failure("pair-denied", "Invalid, expired or used pairing code.");
        const deviceHash = digest(args.deviceKey);
        const old = await readOptional(pairPath);
        if (old !== undefined) return old === deviceHash ? ok({ paired: true }) : failure("pair-denied", "Pairing code already used.");
        const until = Date.parse(scope.pairingExpiresAt) - Date.now();
        if (until <= 0 || until > 24 * 60 * 60 * 1000) return failure("pair-denied", "The pairing code has expired or is not short-lived.");
        try { await writeFile(pairPath, deviceHash, { mode: 0o600, flag: "wx" }); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          if (await readOptional(pairPath) !== deviceHash) return failure("pair-denied", "Pairing code already used.");
        }
        return ok({ paired: true });
      }
      if (!equalHash(await readOptional(pairPath), input.deviceKey)) {
        return failure("device-denied", "This device is not paired or its access was revoked.");
      }

      const workspace = (id: unknown) => typeof id === "string" && scope.workspaceIds.includes(id) &&
        workspaces.get(id)?.type === "local" ? workspaces.get(id) : undefined;
      const runtime = (id: unknown) => {
        const r = typeof id === "string" && scope.harnesses.includes(id) ? runtimes.get(id) : undefined;
        return r?.enabled && r.usableInTask && kinds.has(r.kind) && !isRetiredRuntime(r) ? r : undefined;
      };
      const allowedRun = (r: Run) => Boolean(workspace(r.workspaceId) && runtime(r.harness));
      const taskFor = (id: unknown) => {
        if (typeof id !== "string" || !idPattern.test(id)) return undefined;
        const task = tasks.getLive(id);
        // Board sessions have a separate lifecycle and approval API. Don't
        // read or stop a live board process through the headless Run facade.
        return task && task.execution === undefined && workspace(task.workspaceId) ? task : undefined;
      };
      const promptFor = (v: unknown) => typeof v === "string" && v.trim() && !v.includes("\0") && v.length <= 12000 ? v.trim() : undefined;
      const bad = () => failure("bad-request", "Invalid arguments for this operation.");

      if (input.op === "catalog" && keys([])) {
        return ok({ workspaces: scope.workspaceIds.flatMap((id) => {
          const w = workspace(id);
          return w ? [{ id, name: w.name.slice(0, 120) }] : [];
        }), harnesses: scope.harnesses.flatMap((id) => {
          const r = runtime(id);
          return r ? [{ id, name: r.name.slice(0, 120), kind: r.kind }] : [];
        }), tasks: tasks.list().filter((task) => taskFor(task.id) && runs.forTask(task.id).some(allowedRun))
          .slice(0, 60).map((t) => ({ id: t.id, title: t.title.slice(0, 120), workspaceId: t.workspaceId })) });
      }
      if (input.op === "task" && keys(["taskId"])) {
        const task = taskFor(args.taskId);
        if (!task) return missing();
        const all = runs.forTask(task.id);
        const visible = all.filter(allowedRun);
        if (!visible.length) return missing();
        const latest = all.at(-1);
        const canContinue = Boolean(latest && allowedRun(latest) && !all.some((r) => active.has(r.status)) &&
          runs.continueOptions(task.id, latest.harness).resumeAvailable);
        return ok({ title: task.title.slice(0, 120), runs: visible.slice(-50).map(brief), canContinue });
      }
      if (input.op === "events" && keys(["runId", "after"])) {
        const run = typeof args.runId === "string" && idPattern.test(args.runId) ? runs.get(args.runId) : undefined;
        const after = args.after;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) return bad();
        if (!run || !taskFor(run.taskId) || !allowedRun(run)) return missing();
        const page = (await runs.events(run.id)).filter((e) => e.seq > after).slice(0, 40);
        const events = page.flatMap((e) => {
          const text = e.type === "agent.message" && ["user", "assistant"].includes(String(e.data.role)) ? e.data.content :
            ["log", "shell.output"].includes(e.type) ? e.data.line ?? e.data.text ?? e.data.message : undefined;
          return typeof text === "string" ? [{ seq: e.seq, type: e.type, ...(e.type === "agent.message" ? { role: e.data.role } : {}), text: text.slice(0, 1500) }] : [];
        });
        return ok({ run: brief(run), events, cursor: page.at(-1)?.seq ?? after, more: page.length === 40 });
      }
      if (input.op === "cancel" && keys(["runId"])) {
        const run = typeof args.runId === "string" && idPattern.test(args.runId) ? runs.get(args.runId) : undefined;
        if (!run || !taskFor(run.taskId) || !allowedRun(run)) return missing();
        if (!active.has(run.status)) return ok(brief(run));
        const result = await runs.cancel(run.id);
        return result ? ok(brief(result)) : missing();
      }

      const op = input.op;
      if (op !== "start" && op !== "continue") return bad();
      if (!keys(op === "start" ? ["workspaceId", "harness", "prompt", "requestId", ...(Object.hasOwn(args, "harnessModel") ? ["harnessModel"] : [])] : ["taskId", "prompt", "requestId"])) return bad();
      const harnessModel = validateNativeModel(args.harnessModel);
      const prompt = promptFor(args.prompt);
      if (!prompt || typeof args.requestId !== "string" || !idPattern.test(args.requestId)) return bad();
      const ws = op === "start" ? workspace(args.workspaceId) : undefined;
      const rt = op === "start" ? runtime(args.harness) : undefined;
      if (op === "start" && (!ws || !rt)) return failure("scope-denied", "Select a listed workspace and Harness.");
      const task = op === "continue" ? taskFor(args.taskId) : undefined;
      if (op === "continue" && !task) return missing();
      const requestKey = digest(JSON.stringify([scope.pairingSha256, args.requestId]));
      const fingerprint = digest(JSON.stringify([op, ws?.id, rt?.id, task?.id, prompt, harnessModel]));
      const runId = `run_remote_${requestKey}`;
      const file = join(dir, `request-${requestKey}.json`);
      const previous = async () => {
        const entry: unknown = JSON.parse(await readFile(file, "utf8"));
        if (!record(entry) || entry.fingerprint !== fingerprint) return failure("request-conflict", "This request ID is bound to another operation.");
        const existing = runs.get(runId);
        if (!existing && entry.complete !== true) {
          return failure("outcome-unknown", "The host has not recorded a final result. Check the task before trying a new request.");
        }
        return existing && taskFor(existing.taskId) && allowedRun(existing) ? ok(brief(existing)) : missing();
      };
      if (await readOptional(file) !== undefined) return previous();
      const lockKey = task?.id ?? requestKey;
      if (lockedTasks.has(lockKey)) return failure("host-busy", "Another request for this task is being accepted.");
      lockedTasks.add(lockKey);
      try {
        const all = task ? runs.forTask(task.id) : [];
        const latest = all.at(-1);
        if (task && (!latest || !allowedRun(latest) || all.some((r) => active.has(r.status)) ||
            !runs.continueOptions(task.id, latest.harness).resumeAvailable)) {
          return failure("resume-unavailable", "The task is active or can't resume with its current harness. Use the local UI for handoff.");
        }
        if (ws) workspaces.requireUsable(ws.id);
        if (rt) await runtimes.validateLaunch?.(rt.kind, harnessModel);
        if (!await claim(file, { fingerprint })) return previous();
        const safePrompt = `User instruction for this Fabric task:\n\n${prompt}`;
        const { run } = task && latest
          ? await runs.continueTask(task.id, { prompt: safePrompt, mode: "resume", harness: latest.harness }, { requireNativeResume: true, nativeRunId: runId })
          : await runs.submit({ id: `task_remote_${requestKey}`, workspaceId: ws!.id, harness: rt!.id, harnessModel, title: prompt.slice(0, 80), prompt: safePrompt }, { runId });
        await publish(file, { fingerprint, complete: true });
        return ok(brief(run));
      } finally { lockedTasks.delete(lockKey); }
    } catch (e) {
      return failure(e instanceof DomainError ? e.code : "host-error", "The host could not finish this operation. Do not submit a new request before checking its state in Fabric.");
    }
  };
  return { dispatch, connect: () => connectRemoteHost(boot, dispatch) };
}

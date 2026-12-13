import { randomBytes,createCipheriv,createDecipheriv } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { claim, publish, readOptional } from "./receipts.js";
import { join } from "node:path";

import { DomainError, isRetiredRuntime, validateNativeModel, type Run, type RunService, type HarnessCatalog, type TaskService, type WorkspaceService } from "@agentfabric/core";
import { hostConfig, registry } from "./registry.js";
import { connectRemoteHost } from "./link.js";
import { equalHash, digest, failure, idPattern, record, type Reply } from "./wire.js";

type Services = {
  board?: Pick<import("../kanban/sessions.js").KanbanSessionRuntime, "pendingPermissions" | "decide" | "remoteSessions" | "remoteControl">;
  tasks: Pick<TaskService, "getLive" | "list">;
  runs: Pick<RunService, "get" | "forTask" | "submit" | "continueTask" | "continueOptions" | "cancel" | "events">;
  runtimes: Pick<HarnessCatalog, "get" | "validateLaunch">;
  workspaces: Pick<WorkspaceService, "get" | "requireUsable">;
};
const kinds = new Set(["codex", "claude-code", "pi"]);
const active = new Set(["pending", "starting", "running"]);
const ok = (data: unknown): Reply => ({ ok: true, data });
const missing = () => failure("not-found", "No accessible task or run has that ID.");
const brief = (run: Run) => ({ id: run.id, taskId: run.taskId, harness: run.harness, status: run.status, createdAt: run.createdAt });

export type MobileMembers = Map<string,{secret:string;role:"read"|"operate"|"approve"}>;
export async function makeRemoteGateway(dataDir: string, services: Services, account?:{
  draining?:()=>boolean; members:()=>MobileMembers; workspaces:()=>string[]; harnesses:()=>string[];
}) {
  const boot = hostConfig(dataDir);
  if (!boot) return undefined;
  const devices = registry(dataDir, boot);
  const dir = join(dataDir, "remote-access");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { tasks, runs, runtimes, workspaces } = services;
  const lockedTasks = new Set<string>();
  const dispatch = async (input: unknown): Promise<Reply> => {
    try {
      const host = hostConfig(dataDir);
      if (!host || host.route !== boot.route || host.relayKey !== boot.relayKey) {
        return failure("remote-disabled", "Remote access is disabled or the link needs a host restart.");
      }
      if (!record(input) || !record(input.args) || typeof input.op !== "string") {
        return failure("bad-request", "Invalid remote request.");
      }
      const args = input.args;
      const keys = (expected: string[]) => Object.keys(args).length === expected.length && expected.every((k) => Object.hasOwn(args, k));
      if (!account && input.op === "pair") {
        return keys(["invite", "deviceKey"]) && devices.pair("browser", args.invite, args.deviceKey)
          ? ok({ paired: true }) : failure("pair-denied", "Invalid, expired or used pairing code.");
      }
      const member = account && [...account.members()].find(([,row])=>equalHash(digest(row.secret),input.deviceKey));
      const grant = account ? member && {id:member[0], access:{
        kind:"browser", role:member[1].role==="read"?"read":"operate", approvals:member[1].role==="approve",
        workspaceIds:account.workspaces(),harnesses:account.harnesses(),
      }} : devices.authorize("browser", input.deviceKey);
      if (!grant || grant.access.kind !== "browser") {
        return failure("device-denied", "This device is not paired or its access was revoked.");
      }
      const stillAuthorized = () => account ? !!member && account.members().get(grant.id)?.role===member[1].role :
        !!devices.read(grant.id)?.deviceHash;
      const scope = grant.access;
      if(account?.draining?.() && ["start","continue","control"].includes(input.op as string))
        return failure("daemon-busy","后台服务暂停接收新任务");
      if (scope.role === "read" && !["catalog", "task", "events"].includes(input.op)) {
        return failure("scope-denied", "This browser is read-only.");
      }

      const workspace = (id: unknown) => typeof id === "string" && scope.workspaceIds.includes(id) &&
        workspaces.get(id)?.type === "local" ? workspaces.get(id) : undefined;
      const runtime = (id: unknown) => {
        const r = typeof id === "string" && scope.harnesses.includes(id) ? runtimes.get(id) : undefined;
        return r?.enabled && r.usableInTask && (account || kinds.has(r.kind)) && !isRetiredRuntime(r) ? r : undefined;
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

      const boardAllowed = (p: { workspaceId: string; sessionId: string }) => workspace(p.workspaceId) &&
        scope.harnesses.some(id => runs.get(p.sessionId)?.harness === id && runtimes.get(id)?.enabled);
      const sessions = () => services.board?.remoteSessions().filter(boardAllowed) ?? [];
      const approvals = () => scope.role === "operate" && scope.approvals === true ?
        services.board?.pendingPermissions().filter(boardAllowed) ?? [] : [];
      if (input.op === "control" && keys(["sessionId","action"]) && typeof args.action === "string") {
        const session = sessions().find(s => s.sessionId === args.sessionId);
        if (!session) return missing();
        return await services.board!.remoteControl(session.sessionId, args.action, () =>
          stillAuthorized() && !!boardAllowed(session))
          ? ok({accepted:true}) : failure("session-state-invalid","会话状态已改变或不支持该操作");
      }
      if (input.op === "decide" && keys(["sessionId", "requestId", "optionId", "at"])) {
        const p = approvals().find(p => p.sessionId === args.sessionId && p.request.requestId === args.requestId &&
          p.request.at === args.at && p.request.options.some(o => o.optionId === args.optionId && ["allow_once", "reject_once"].includes(o.kind)));
        if (!p) return failure("approval-unavailable", "请求已处理或无权操作");
        return await services.board!.decide(p.sessionId, p.request.requestId, String(args.optionId), p.request.at)
          ? ok({ answered: true }) : failure("approval-unavailable", "请求已处理");
      }
      if (input.op === "catalog" && (keys([]) || keys(["offset"]))) {
        const offset = args.offset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return bad();
        const visible = tasks.list().filter(task => taskFor(task.id) && runs.forTask(task.id).some(allowedRun));
        const board = sessions();
        const next = offset+60 < Math.max(visible.length,board.length) ? offset+60 : undefined;
        return ok({ next, sessions: board.slice(offset, offset+60), approvals: approvals(), host: host.label, role: scope.role, workspaces: scope.workspaceIds.flatMap((id) => {
          const w = workspace(id);
          return w ? [{ id, name: w.name.slice(0, 120) }] : [];
        }), harnesses: scope.harnesses.flatMap((id) => {
          const r = runtime(id);
          return r ? [{ id, name: r.name.slice(0, 120), kind: r.kind }] : [];
        }), tasks: visible.slice(offset,offset+60).map((t) => ({ id: t.id, title: t.title.slice(0, 120), workspaceId: t.workspaceId, latest: brief(runs.forTask(t.id).filter(allowedRun).at(-1)!) })) });
      }
      if (input.op === "task" && (keys(["taskId"]) || keys(["taskId","offset"]))) {
        const offset = args.offset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return bad();
        const task = taskFor(args.taskId);
        if (!task) return missing();
        const all = runs.forTask(task.id);
        const visible = all.filter(allowedRun);
        if (!visible.length) return missing();
        const latest = all.at(-1);
        const canContinue = Boolean(scope.role === "operate" && latest && allowedRun(latest) && !all.some((r) => active.has(r.status)) &&
          runs.continueOptions(task.id, latest.harness).resumeAvailable);
        return ok({ title: task.title.slice(0, 120), runs: visible.slice(Math.max(0,visible.length-offset-50), Math.max(0,visible.length-offset)).map(brief), next:offset+50<visible.length?offset+50:undefined, canContinue });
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

      if (input.op === "receipt" && keys(["requestId"]) && typeof args.requestId === "string" && idPattern.test(args.requestId)) {
        const run = runs.get("run_remote_" + digest(JSON.stringify([grant.id, args.requestId])));
        return run && taskFor(run.taskId) && allowedRun(run) ? ok(brief(run)) :
          failure("outcome-unknown", "No confirmed run yet. Check the host.");
      }
      const op = input.op;
      if (op !== "start" && op !== "continue") return bad();
      if (!keys(op === "start" ? ["workspaceId", "harness", "prompt", "requestId", ...(Object.hasOwn(args, "harnessModel") ? ["harnessModel"] : [])] : ["taskId", "prompt", "requestId", "expectedRunId"])) return bad();
      const harnessModel = validateNativeModel(args.harnessModel);
      const prompt = promptFor(args.prompt);
      if (!prompt || typeof args.requestId !== "string" || !idPattern.test(args.requestId)) return bad();
      const ws = op === "start" ? workspace(args.workspaceId) : undefined;
      const rt = op === "start" ? runtime(args.harness) : undefined;
      if (op === "start" && (!ws || !rt)) return failure("scope-denied", "Select a listed workspace and Harness.");
      const task = op === "continue" ? taskFor(args.taskId) : undefined;
      if (op === "continue" && !task) return missing();
      const requestKey = digest(JSON.stringify([grant.id, args.requestId]));
      const fingerprint = digest(JSON.stringify([op, ws?.id, rt?.id, task?.id, prompt, harnessModel, args.expectedRunId]));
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
        if (task && (!latest || latest.id !== args.expectedRunId || !allowedRun(latest) || all.some((r) => active.has(r.status)) ||
            !runs.continueOptions(task.id, latest.harness).resumeAvailable)) {
          return failure("resume-unavailable", "The task is active or can't resume with its current harness. Use the local UI for handoff.");
        }
        if (ws) workspaces.requireUsable(ws.id);
        if (rt) await runtimes.validateLaunch?.(rt.kind, harnessModel);
        if (!stillAuthorized()) return failure("device-denied", "Access revoked.");
        if (!await claim(file, { fingerprint })) return previous();
        const safePrompt = `User instruction for this Fabric task:\n\n${prompt}`;
        const { run } = task && latest
          ? await runs.continueTask(task.id, { prompt: safePrompt, mode: "resume", harness: latest.harness, fromRunId: latest.id }, { requireNativeResume: true, nativeRunId: runId })
          : await runs.submit({ id: `task_remote_${requestKey}`, workspaceId: ws!.id, harness: rt!.id, harnessModel, title: prompt.slice(0, 80), prompt: safePrompt }, { runId });
        await publish(file, { fingerprint, complete: true });
        return ok(brief(run));
      } finally { lockedTasks.delete(lockKey); }
    } catch (e) {
      return failure(e instanceof DomainError ? e.code : "host-error", "The host could not finish this operation. Do not submit a new request before checking its state in Fabric.");
    }
  };
  const recent=new Map<string,number>();
  const sealed=async(input:unknown):Promise<Reply>=>{
    if(!account) return dispatch(input);
    const denied=failure("device-denied","Approval or a valid encrypted request is required.");
    if(!record(input)||typeof input.id!=="string"||typeof input.nonce!=="string"||typeof input.box!=="string") return denied;
    const peer=account.members().get(input.id);
    if(!peer) return denied;
    const key=Buffer.from(peer.secret,"hex");
    const nonce=Buffer.from(input.nonce,"base64");
    if(nonce.length!==12 || nonce.toString("base64")!==input.nonce)return denied;
    const now=Date.now();
    for(const [n,t] of recent) if(t<now)recent.delete(n);
    if(recent.has(input.nonce))return denied;
    try{
      const box=Buffer.from(input.box,"base64");
      const decipher=createDecipheriv("aes-256-gcm",key,nonce);
      decipher.setAAD(Buffer.from("request:"+boot.route));
      decipher.setAuthTag(box.subarray(-16));
      const payload=JSON.parse(Buffer.concat([decipher.update(box.subarray(0,-16)),decipher.final()]).toString());
      if(!Number.isSafeInteger(payload.at)||Math.abs(now-payload.at)>60000)return denied;
      recent.set(input.nonce,now+120000);
      const result=await dispatch({...payload,deviceKey:peer.secret});
      if(account.members().get(input.id)?.role!==peer.role)return denied;
      const iv=randomBytes(12);
      const cipher=createCipheriv("aes-256-gcm",key,iv);
      cipher.setAAD(Buffer.from("reply:"+input.nonce));
      const encrypted=Buffer.concat([cipher.update(JSON.stringify(result)),cipher.final(),cipher.getAuthTag()]);
      return ok({iv:iv.toString("base64"),box:encrypted.toString("base64")});
    }catch{return denied;}
  };
  return { dispatch:sealed, connect: () => connectRemoteHost({ ...boot, relayUrl: boot.origin.replace(/^http/, "ws") + "/host" }, sealed) };
}

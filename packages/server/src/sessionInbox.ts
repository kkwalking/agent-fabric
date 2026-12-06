import { DomainError, now, type Run, type SessionInboxAction, type SessionInboxSection, type Store, type Task } from "@agentfabric/core";

interface RunState {
  running: boolean;
  latest?: Run;
}

/** One pass over the runs, not a separate run scan for every sidebar row. */
const storedLive = (run: Run) => run.status === "pending" || run.status === "starting" || run.status === "running";
type IsExecuting = (run: Run) => boolean;

function indexRuns(runs: readonly Run[], isExecuting: IsExecuting): Map<string, RunState> {
  const index = new Map<string, RunState>();
  for (const run of runs) {
    const state = index.get(run.taskId) ?? { running: false };
    if (storedLive(run) && isExecuting(run)) state.running = true;
    if (!state.latest || run.createdAt >= state.latest.createdAt) state.latest = run;
    index.set(run.taskId, state);
  }
  return index;
}

/** Board sessions may execute multiple turns against the same Run. */
function activityKey(task: Task, latest?: Run): string {
  if (!latest) return "";
  return JSON.stringify([latest.id, task.execution?.stages?.agent?.at ?? null]);
}

function activityAt(task: Task, latest?: Run): string {
  const recorded = task.metadata?.lastActivityAt;
  return [typeof recorded === "string" ? recorded : task.createdAt, latest?.updatedAt ?? ""].sort().at(-1)!;
}

export function sessionInboxRows(tasks: readonly Task[], runs: readonly Run[], isExecuting: IsExecuting) {
  const index = indexRuns(runs, isExecuting);
  return tasks.flatMap((task) => {
    if (task.deletedAt != null) return [];
    const run = index.get(task.id);
    const decision = task.inboxDisposition?.through === activityKey(task, run?.latest)
      ? task.inboxDisposition : undefined;
    const inboxStatus: SessionInboxSection = run?.running ? "running" : decision?.state ?? "pending";
    return [{
      id: task.id, title: task.title, workspaceId: task.workspaceId, createdAt: task.createdAt,
      inboxStatus, inboxAt: inboxStatus === "later" || inboxStatus === "done" ? decision!.at : activityAt(task, run?.latest),
    }];
  });
}

export async function moveSessionInInbox(store: Store, taskId: string, state: SessionInboxAction, isExecuting: IsExecuting): Promise<void> {
  const task = store.get<Task>("tasks", taskId);
  if (!task || task.deletedAt != null) throw new DomainError("task-not-found", "Conversation not found");
  const run = indexRuns(store.list<Run>("runs").filter((row) => row.taskId === taskId), isExecuting).get(taskId);
  if (run?.running) throw new DomainError("task-busy", "Wait for the current turn before organizing this conversation.");
  await store.update<Task>("tasks", taskId, {
    inboxDisposition: state === "pending" ? undefined : { state, at: now(), through: activityKey(task, run?.latest) },
  });
}

/**
 * Process-level teardown helpers for a graceful shutdown.
 *
 * Three things must hold when the platform stops:
 *
 * 1. **The store is never corrupted.** Every mutation is an atomic temp-file +
 *    rename, so whatever is on disk is a complete document; a stop can lose
 *    the newest mutation, never break the file. Nothing here writes anything.
 * 2. **No orphan work.** The harness CLIs, `git` and other local processes a
 *    Run spawned are killed.
 * 3. **No false record.** A stop is not a user action, so nothing here writes
 *    a terminal status: the Run keeps the phase its lifecycle last committed,
 *    and the next start's `ExecutionSupervisor.recoverInterrupted()` reads
 *    that phase and reports the precise next step (retry agent / validation /
 *    publish). Recording `cancelled` here would destroy that information.
 *
 * Everything is synchronous and best-effort. Synchronous is the point: the
 * caller exits the process immediately afterwards, so no shutdown step may
 * depend on the event loop turning — and a blocked event loop is exactly what
 * guarantees that no half-stopped lifecycle gets a chance to write "failed"
 * over the interrupted state (3). Every external command is bounded, and the
 * teardown as a whole respects a deadline.
 */
import { execFileSync } from "node:child_process";

/** Bound for one `pgrep` probe; a wedged probe must not stall the shutdown. */
const PROBE_TIMEOUT_MS = 2_000;
/** Default budget for the whole teardown. */
export const DEFAULT_TEARDOWN_DEADLINE_MS = 10_000;

function run(bin: string, args: string[], timeoutMs: number): string {
  return execFileSync(bin, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * The timeout one step may use, clamped to what is left of the deadline.
 * `null` means the deadline is spent and the step must not start. The teardown
 * runs synchronously, so it must bound itself: the caller's `setTimeout`
 * watchdog cannot fire while this is on the stack.
 */
function budgetUntil(deadline: number): number | null {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  return Math.min(PROBE_TIMEOUT_MS, remaining);
}

/**
 * Every descendant of `pid`. `pgrep -P` only lists direct children, so the
 * tree is walked level by level.
 *
 * Used to stop the processes a Run spawned, including harness CLIs and `git`.
 */
export function descendantPids(pid: number, deadline = Date.now() + DEFAULT_TEARDOWN_DEADLINE_MS): number[] {
  const found: number[] = [];
  const pending = [pid];
  while (pending.length > 0) {
    const probe = budgetUntil(deadline);
    if (probe === null) break;
    const current = pending.shift()!;
    let children: number[];
    try {
      children = run("pgrep", ["-P", String(current)], probe)
        .split("\n")
        .map((line) => Number(line.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      // A non-zero exit means "no children"; a missing `pgrep` means the same
      // for our purposes. Neither is fatal to the shutdown.
      children = [];
    }
    for (const child of children) {
      if (found.includes(child)) continue;
      found.push(child);
      pending.push(child);
    }
  }
  return found;
}

/** Kills every descendant of `pid` (children before their parents). */
export function killDescendants(pid: number, deadline?: number): number[] {
  const pids = descendantPids(pid, deadline);
  // Reverse order: a killed parent cannot spawn new work after its children.
  for (const child of [...pids].reverse()) {
    try {
      process.kill(child, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  return pids;
}

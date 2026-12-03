import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline";
import type {
  BackendExit,
  BackendProcess,
  BackendSpawnOptions,
  ExecutionBackend,
  RuntimeContext,
} from "@agentfabric/core";

/** Wraps a readable stream into an async iterator of lines. */
function streamLines(stream: Readable | null): AsyncIterable<string> {
  if (!stream) {
    return {
      [Symbol.asyncIterator]: () => ({
        async next(): Promise<IteratorResult<string>> {
          return { value: undefined as never, done: true };
        },
      }),
    };
  }
  const queue: string[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  const rl = createInterface({ input: stream });
  rl.on("line", (line: string) => {
    queue.push(line);
    notify?.();
    notify = null;
  });
  rl.on("close", () => {
    done = true;
    notify?.();
    notify = null;
  });
  return {
    [Symbol.asyncIterator]: () => ({
      async next(): Promise<IteratorResult<string>> {
        for (;;) {
          if (queue.length > 0) return { value: queue.shift()!, done: false };
          if (done) return { value: undefined as never, done: true };
          await new Promise<void>((resolvePromise) => (notify = resolvePromise));
        }
      },
    }),
  };
}

/** Resolves when the child exits; never rejects (spawn errors become `spawnError`). */
function childExited(child: ReturnType<typeof spawn>): Promise<BackendExit> {
  return new Promise((resolvePromise) => {
    child.once("error", (err: Error) => resolvePromise({ code: null, spawnError: err }));
    child.once("close", (code: number | null) => resolvePromise({ code }));
  });
}

/**
 * Spawns the harness CLI as a local process. `command[0]` is the binary
 * (resolved from PATH or overridden via AGENTFABRIC_*_BIN by the adapter).
 */
export const localExecutionBackend: ExecutionBackend = {
  type: "local",

  async spawn(ctx: RuntimeContext, command: string[], opts: BackendSpawnOptions = {}): Promise<BackendProcess> {
    const [bin, ...args] = command;
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: {
        ...process.env,
        // spawn(cwd:) changes the child's real working directory but
        // leaves the inherited $PWD pointing at the parent's. opencode 2
        // resolves its project root from $PWD, so without this a run's
        // file edits land in the AgentFabric process's launch directory
        // instead of the workspace. Keep $PWD honest about the real cwd.
        ...(opts.cwd ? { PWD: opts.cwd } : {}),
        ...(opts.env ?? {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = childExited(child);
    const onAbort = () => child.kill("SIGTERM");
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    // Race guard: the run may have been aborted while this spawn was being
    // prepared — the listener above would never fire.
    if (ctx.signal.aborted) onAbort();
    exited.then(() => ctx.signal.removeEventListener("abort", onAbort));
    return {
      stdout: streamLines(child.stdout),
      stderr: streamLines(child.stderr),
      exited,
      kill: () => child.kill("SIGKILL"),
    };
  },
};

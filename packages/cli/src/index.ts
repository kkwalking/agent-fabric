#!/usr/bin/env node
import { Command, Option } from "commander";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ApiClient } from "./client.js";
import { table, pretty, statusColor } from "./format.js";

function apiUrl(): string {
  return process.env.AGENTFABRIC_API ?? "http://localhost:7377";
}

/**
 * Commander collector for repeatable options. Without one, commander keeps
 * only the *last* occurrence — and the handlers below treat the value as an
 * array, so a single string was iterated character by character (`--tool
 * a,b` became `["a", ",", "b"]`).
 */
const collect = (value: string, previous: string[]): string[] => [...previous, value];

/** Global flags, mirrored onto subcommands further down. */
const GLOBAL_FLAGS = ["--api <url>", "--json", "--token <t>"];

function buildProgram(): Command {
  const program = new Command();
  program
    .name("af")
    .description("AgentFabric CLI — run any agent, on any model, in any environment")
    .version("0.1.0")
    .option("--api <url>", `AgentFabric API base URL (default: $AGENTFABRIC_API or ${apiUrl()})`)
    .option("--json", "output raw JSON")
    .option("--token <t>", "API token (default: $AGENTFABRIC_TOKEN, then $AGENTFABRIC_DATA_DIR/token)")
    .showHelpAfterError()
    .enablePositionalOptions();

  // Global options live on the program; a subcommand's own `opts()` does not
  // include them, so `optsWithGlobals()` is what actually resolves `--api` /
  // `--json` wherever they are written on the command line. The token is
  // resolved lazily by the client, so a usage error is still reported before
  // a missing-credential error.
  const cliToken = (cmd: Command): string | undefined => cmd.opts().token ?? program.opts().token;
  const client = (cmd: Command): ApiClient => new ApiClient(cmd.optsWithGlobals().api ?? apiUrl(), cliToken(cmd));
  const json = (cmd: Command): boolean => Boolean(cmd.optsWithGlobals().json);

  /* ---------------- config ---------------- */

  program
    .command("config")
    .description("view or update AgentFabric config")
    .argument("[key]", "config key (dot notation, e.g. server.port)")
    .argument("[value]", "new value (JSON parsed)")
    .action(async (key: string | undefined, value: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (key === undefined) {
        const cfg = await c.get<unknown>("/api/config");
        console.log(json(cmd) ? pretty(cfg) : pretty(cfg));
        return;
      }
      if (value === undefined) {
        const cfg = (await c.get<Record<string, unknown>>("/api/config")) ?? {};
        const parts = key.split(".");
        let cur: unknown = cfg;
        for (const p of parts) cur = (cur as Record<string, unknown>)?.[p];
        console.log(cur === undefined ? "(not set)" : JSON.stringify(cur));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        parsed = value;
      }
      const cfg = (await c.get<Record<string, unknown>>("/api/config")) ?? {};
      const parts = key.split(".");
      let cur = cfg;
      for (let i = 0; i < parts.length - 1; i++) {
        cur[parts[i]] = cur[parts[i]] ?? {};
        cur = cur[parts[i]] as Record<string, unknown>;
      }
      cur[parts[parts.length - 1]] = parsed;
      const updated = await c.put<unknown>("/api/config", cfg);
      console.log(json(cmd) ? pretty(updated) : "config updated");
    });

  /* ---------------- providers ---------------- */

  program
    .command("providers")
    .description("manage LLM providers")
    .argument("<action>", "list | add | update | remove")
    .argument("[name]", "provider name or id")
    .option("--type <type>", "openai | openai-compatible | anthropic | custom")
    .option("--base-url <url>", "custom API endpoint / base URL")
    .option("--api-key <key>", "API key (stored as a Secret)")
    .option("--header <k=v>", "extra header (repeatable)", collect, [] as string[])
    // No default: `add` treats absence as enabled (true), `update` treats
    // absence as "leave it as it is". With a `"true"` default the two cases
    // were indistinguishable, so a disabled provider could never be
    // re-enabled from the CLI.
    .option("--enabled <bool>", "enable/disable")
    .action(async (action: string, name: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (action === "list") {
        const rows = await c.get<Record<string, unknown>[]>("/api/providers");
        if (json(cmd)) return console.log(pretty(rows));
        console.log(table(rows.map((p) => ({ id: p.id, name: p.name, type: p.type, baseUrl: p.baseUrl ?? "", key: p.apiKeyMasked ?? "-", enabled: p.enabled }))));
        return;
      }
      if (action === "add") {
        if (!name) throw new Error("usage: af providers add <name> --type <type> [--base-url] [--api-key]");
        const headers: Record<string, string> = {};
        for (const h of (cmd.opts().header ?? []) as string[]) {
          const idx = h.indexOf("=");
          if (idx > 0) headers[h.slice(0, idx)] = h.slice(idx + 1);
        }
        const p = await c.post<unknown>("/api/providers", {
          name,
          type: cmd.opts().type ?? "openai-compatible",
          baseUrl: cmd.opts().baseUrl,
          apiKey: cmd.opts().apiKey,
          headers: Object.keys(headers).length ? headers : undefined,
          enabled: cmd.opts().enabled === undefined ? true : cmd.opts().enabled !== "false",
        });
        console.log(json(cmd) ? pretty(p) : `provider created: ${(p as { id: string }).id}`);
        return;
      }
      if (action === "update") {
        if (!name) throw new Error("usage: af providers update <id> [flags]");
        const body: Record<string, unknown> = {};
        if (cmd.opts().type) body.type = cmd.opts().type;
        if (cmd.opts().baseUrl !== undefined) body.baseUrl = cmd.opts().baseUrl;
        if (cmd.opts().apiKey !== undefined) body.apiKey = cmd.opts().apiKey;
        if (cmd.opts().enabled !== undefined) body.enabled = cmd.opts().enabled !== "false";
        // Headers are accepted on update too — silently dropping them made
        // `af providers update x --header k=v` a no-op with exit code 0.
        const headers: Record<string, string> = {};
        for (const h of (cmd.opts().header ?? []) as string[]) {
          const idx = h.indexOf("=");
          if (idx > 0) headers[h.slice(0, idx)] = h.slice(idx + 1);
        }
        if (Object.keys(headers).length) body.headers = headers;
        const p = await c.put<unknown>(`/api/providers/${name}`, body);
        console.log(json(cmd) ? pretty(p) : `provider updated: ${(p as { id: string }).id}`);
        return;
      }
      if (action === "remove") {
        if (!name) throw new Error("usage: af providers remove <id>");
        const r = await c.delete<unknown>(`/api/providers/${name}`);
        console.log(json(cmd) ? pretty(r) : "provider removed");
        return;
      }
      throw new Error(`unknown action: ${action}`);
    });

  /* ---------------- models ---------------- */

  program
    .command("models")
    .description("manage models")
    .argument("<action>", "list | add | remove")
    .argument("[name]", "model name or id")
    .option("--provider <id>", "provider id")
    .option("--alias <alias>", "convenient alias")
    .option("--param <k=v>", "model parameter (repeatable)", collect, [] as string[])
    .action(async (action: string, name: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (action === "list") {
        const rows = await c.get<Record<string, unknown>[]>("/api/models");
        if (json(cmd)) return console.log(pretty(rows));
        console.log(table(rows.map((m) => ({ id: m.id, name: m.name, alias: m.alias ?? "-", provider: m.providerId, enabled: m.enabled }))));
        return;
      }
      if (action === "add") {
        if (!name) throw new Error("usage: af models add <name> --provider <id> [--alias]");
        const params: Record<string, unknown> = {};
        for (const p of (cmd.opts().param ?? []) as string[]) {
          const idx = p.indexOf("=");
          if (idx > 0) params[p.slice(0, idx)] = p.slice(idx + 1);
        }
        const m = await c.post<unknown>("/api/models", {
          providerId: cmd.opts().provider,
          name,
          alias: cmd.opts().alias,
          parameters: Object.keys(params).length ? params : undefined,
        });
        console.log(json(cmd) ? pretty(m) : `model created: ${(m as { id: string }).id}`);
        return;
      }
      if (action === "remove") {
        if (!name) throw new Error("usage: af models remove <id>");
        const r = await c.delete<unknown>(`/api/models/${name}`);
        console.log(json(cmd) ? pretty(r) : "model removed");
        return;
      }
      throw new Error(`unknown action: ${action}`);
    });

  program.command("harnesses")
    .description("list Harnesses on the execution host or inspect their models")
    .argument("[kind]", "show exact model IDs for this Harness")
    .action(async (kind: string | undefined, _opts: unknown, cmd: Command) => {
      const rows = await client(cmd).get<Record<string, unknown>[]>(
        kind ? `/api/harnesses/${encodeURIComponent(kind)}/models` : "/api/harnesses"
      );
      console.log(json(cmd) ? pretty(rows) : table(rows));
    });

  /* ---------------- workspaces ---------------- */

  program
    .command("workspaces")
    .description("manage workspaces (durable, runtime-neutral working environments)")
    .argument("<action>", "list | add | import | save | usage | remove")
    .argument("[name]", "workspace name or id")
    .option("--path <dir>", "local directory path")
    .option("--run <id>", "run id to attribute a save to")
    .action(async (action: string, name: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (action === "list") {
        const rows = await c.get<Record<string, unknown>[]>("/api/workspaces");
        if (json(cmd)) return console.log(pretty(rows));
        console.log(table(rows.map((w) => ({
          id: w.id,
          name: w.name,
          type: w.type,
          source: w.source ?? "create",
          status: w.status ?? "ready",
          path: w.path ?? "-",
          lastSavedAt: w.lastSavedAt ?? "-",
        }))));
        return;
      }
      if (action === "add") {
        if (!name) throw new Error("usage: af workspaces add <name> --path <dir>");
        const w = await c.post<unknown>("/api/workspaces", { name, type: "local", path: cmd.opts().path });
        console.log(json(cmd) ? pretty(w) : `workspace created: ${(w as { id: string }).id}`);
        return;
      }
      if (action === "import") {
        if (!name) throw new Error("usage: af workspaces import <name> --path <dir>");
        const w = await c.post<unknown>("/api/workspaces/import", {
          name,
          path: cmd.opts().path,
        });
        console.log(json(cmd) ? pretty(w) : `workspace imported: ${(w as { id: string }).id} (${(w as { path?: string }).path ?? "-"})`);
        return;
      }
      if (action === "save") {
        if (!name) throw new Error("usage: af workspaces save <id> [--run <runId>]");
        const w = await c.post<unknown>(`/api/workspaces/${name}/save`, { runId: cmd.opts().run });
        console.log(json(cmd) ? pretty(w) : `workspace saved: ${name} at ${(w as { lastSavedAt?: string }).lastSavedAt}`);
        return;
      }
      if (action === "usage") {
        if (!name) throw new Error("usage: af workspaces usage <id>");
        const u = await c.get<Record<string, unknown>>(`/api/workspaces/${name}/usage`);
        console.log(json(cmd) ? pretty(u) : pretty(u));
        return;
      }
      if (action === "remove") {
        if (!name) throw new Error("usage: af workspaces remove <id>");
        const r = await c.delete<unknown>(`/api/workspaces/${name}`);
        console.log(json(cmd) ? pretty(r) : "workspace removed");
        return;
      }
      throw new Error(`unknown action: ${action}`);
    });

  /* ---------------- secrets ---------------- */

  program
    .command("secrets")
    .description("manage secrets (values never appear in logs/events)")
    .argument("<action>", "list | add | remove")
    .argument("[name]", "secret name or id")
    .option("--value <value>", "secret value")
    .option("--scope <scope>", "provider | git | runtime | env | service", "env")
    .action(async (action: string, name: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (action === "list") {
        const rows = await c.get<Record<string, unknown>[]>("/api/secrets");
        if (json(cmd)) return console.log(pretty(rows));
        console.log(table(rows.map((s) => ({ id: s.id, name: s.name, scope: s.scope, masked: s.masked }))));
        return;
      }
      if (action === "add") {
        if (!name) throw new Error("usage: af secrets add <name> --value <value>");
        const s = await c.post<unknown>("/api/secrets", { name, value: cmd.opts().value, scope: cmd.opts().scope });
        console.log(json(cmd) ? pretty(s) : `secret created: ${(s as { id: string }).id} (${(s as { masked: string }).masked})`);
        return;
      }
      if (action === "remove") {
        if (!name) throw new Error("usage: af secrets remove <id>");
        const r = await c.delete<unknown>(`/api/secrets/${name}`);
        console.log(json(cmd) ? pretty(r) : "secret removed");
        return;
      }
      throw new Error(`unknown action: ${action}`);
    });

  /* ---------------- agents (profiles) ---------------- */

  program
    .command("agents")
    .description("manage reusable agent profiles")
    .argument("<action>", "list | add | remove")
    .argument("[name]", "agent name or id")
    .option("--harness <kind>", "runtime id")
    .option("--model <id>", "model id or alias")
    .option("--system-prompt <text>", "system instructions")
    .option("--tool <tool>", "tool allowlist (repeatable)", collect, [] as string[])
    .option("--shell <policy>", "allow | deny | ask", "allow")
    .option("--max-duration <ms>", "max execution time in ms")
    .action(async (action: string, name: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (action === "list") {
        const rows = await c.get<Record<string, unknown>[]>("/api/agents");
        if (json(cmd)) return console.log(pretty(rows));
        console.log(table(rows.map((a) => ({ id: a.id, name: a.name, runtime: a.harness ?? "-", model: a.modelId ?? "-", description: a.description ?? "" }))));
        return;
      }
      if (action === "add") {
        if (!name) throw new Error("usage: af agents add <name> [--harness] [--model]");
        const tools = (cmd.opts().tool ?? []) as string[];
        const a = await c.post<unknown>("/api/agents", {
          name,
          harness: cmd.opts().harness,
          harnessModel: cmd.opts().model,
          systemInstructions: cmd.opts().systemPrompt,
          tools: tools.length ? tools : undefined,
          policy: {
            shell: cmd.opts().shell,
            maxDurationMs: cmd.opts().maxDuration ? Number(cmd.opts().maxDuration) : undefined,
          },
        });
        console.log(json(cmd) ? pretty(a) : `agent created: ${(a as { id: string }).id}`);
        return;
      }
      if (action === "remove") {
        if (!name) throw new Error("usage: af agents remove <id>");
        const r = await c.delete<unknown>(`/api/agents/${name}`);
        console.log(json(cmd) ? pretty(r) : "agent removed");
        return;
      }
      throw new Error(`unknown action: ${action}`);
    });

  /* ---------------- run ---------------- */

  program
    .command("run")
    .description('submit a task and execute it (use "-" to read prompt from stdin)')
    .argument("[prompt]", "task prompt")
    .option("--title <text>", "task title")
    .option("--harness <kind>", "runtime id")
    .option("--model <id>", "model id or alias")
    .option("--workspace <id>", "workspace id")
    .option("--profile <id>", "agent profile id")
    .option("--tool <tool>", "tool allowed for this task (repeatable)", collect, [] as string[])
    .option("--timeout <ms>", "task timeout in ms")
    .option("--from-repo", "use the current directory as the workspace")
    .option("--follow", "stream events live until the run finishes")
    .option("--no-wait", "submit and return immediately")
    .action(async (prompt: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      const opts = cmd.opts();
      let text = prompt;
      if (text === "-") {
        text = readFileSync(0, "utf8").trim();
      }
      if (!text) throw new Error('usage: af run "<prompt>" [--harness] [--model] [--from-repo] [--follow]');

      let workspaceId = opts.workspace;
      if (opts.fromRepo) {
        const abs = resolve(process.cwd());
        const ws = await c.post<{ id: string }>("/api/workspaces", {
          name: `repo-${abs.split("/").pop()}`,
          type: "local",
          path: abs,
        });
        workspaceId = ws.id;
        console.error(`workspace: ${ws.id} (${abs})`);
      }

      const result = await c.post<{ task: { id: string }; run: Record<string, unknown> }>("/api/runs", {
        prompt: text,
        title: opts.title,
        harness: opts.harness,
        harnessModel: opts.model,
        workspaceId,
        profileId: opts.profile,
        tools: (opts.tool as string[] | undefined)?.length ? opts.tool : undefined,
        timeoutMs: opts.timeout ? Number(opts.timeout) : undefined,
      });
      const runId = result.run.id as string;
      console.log(json(cmd) ? pretty(result) : `task ${result.task.id} -> run ${runId} (${result.run.status})`);

      if (opts.follow) {
        await followRun(c, runId, json(cmd));
      } else if (opts.wait !== false) {
        await waitForRun(c, runId, opts.timeout ? Number(opts.timeout) : undefined, json(cmd));
      }
    });

  program
    .command("tasks")
    .description("manage tasks (a task is the long-term goal; runs execute it)")
    .argument("<action>", "list | show | continue | options | detail | cancel | retry-run")
    .argument("[id]", "task id")
    .argument("[prompt]", "prompt (for continue / retry-run)")
    .option("--harness <kind>", "target runtime id (for continue)")
    .option("--model <id>", "model id (for continue)")
    .option("--mode <mode>", "resume | handoff | auto (default auto)")
    .option("--notes <text>", "user notes folded into the handoff")
    .option("--allow-degraded", "if the model summary is unavailable, continue with a degraded structured context")
    .action(async (action: string, id: string | undefined, prompt: string | undefined, _opts: unknown, cmd: Command) => {
      const c = client(cmd);
      if (action === "list") {
        const rows = await c.get<Record<string, unknown>[]>("/api/tasks");
        if (json(cmd)) return console.log(pretty(rows));
        console.log(table(rows.map(taskRow)));
        return;
      }
      if (!id) throw new Error(`usage: af tasks ${action} <id>`);
      if (action === "detail") {
        const detail = await c.get<Record<string, unknown>>(`/api/tasks/${id}/detail`);
        if (json(cmd)) return console.log(pretty(detail));
        const task = detail.task as Record<string, unknown>;
        console.log(`task       : ${task.id}  ${task.title}`);
        console.log(`workspace  : ${(detail.workspace as { path?: string } | null)?.path ?? "-"}`);
        console.log(`phase      : ${detail.phase} (${detail.status})`);
        console.log(`agent      : ${(detail.agent as { status?: string } | undefined)?.status ?? "-"}`);
        const failure = detail.failure as { stage: string; code: string; message: string } | undefined;
        if (failure) console.log(`failure    : [${failure.stage}/${failure.code}] ${failure.message}`);
        const retry = detail.retry as { agent: boolean };
        console.log(`retry      : agent=${retry.agent}`);
        return;
      }
      if (action === "cancel") {
        const t = await c.post<Record<string, unknown>>(`/api/tasks/${id}/cancel`);
        const execution = (t.execution ?? {}) as Record<string, unknown>;
        console.log(json(cmd) ? pretty(t) : `task ${id} -> ${execution.status ?? t.status ?? "cancelled"}`);
        return;
      }
      if (action === "retry-run") {
        const result = await c.post<{ run: { id: string } }>(`/api/tasks/${id}/retry-run`, { instruction: prompt });
        console.log(json(cmd) ? pretty(result) : `new run ${result.run.id} on the same workspace`);
        return;
      }
      if (action === "show") {
        const task = await c.get<Record<string, unknown>>(`/api/tasks/${id}`);
        console.log(pretty(task));
        return;
      }
      if (action === "options") {
        const o = await c.get<Record<string, unknown>>(`/api/tasks/${id}/continue-options`);
        console.log(json(cmd) ? pretty(o) : pretty(o));
        return;
      }
      if (action === "continue") {
        if (!prompt) throw new Error('usage: af tasks continue <id> "<prompt>" [--harness] [--mode] [--notes]');
        const opts = cmd.opts();
        const result = await c.post<Record<string, unknown>>(`/api/tasks/${id}/continue`, {
          prompt,
          harness: opts.harness,
          harnessModel: opts.model,
          mode: opts.mode,
          userNotes: opts.notes,
          allowDegradedHandoff: Boolean(opts.allowDegraded),
        });
        if (json(cmd)) return console.log(pretty(result));
        const run = result.run as Record<string, unknown>;
        console.log(`continuity : ${result.continuity}`);
        console.log(`${result.explanation}`);
        console.log(`run        : ${run.id} (${run.status})`);
        if (result.handoff) console.log(`handoff    : ${(result.handoff as { id: string }).id}`);
        if (result.runtimeSessionRef) console.log(`session ref: ${(result.runtimeSessionRef as { nativeSessionRef: string }).nativeSessionRef}`);
        return;
      }
      throw new Error(`unknown action: ${action}`);
    });

  // Positional options make commander stop scanning for global flags at the
  // subcommand name, so mirror them onto every subcommand to keep invocations
  // like `af tasks list --json` working.
  for (const cmd of program.commands) {
    for (const flag of GLOBAL_FLAGS) cmd.addOption(new Option(flag).hideHelp());
  }

  return program;
}

/* ---------------- helpers ---------------- */

function taskRow(t: Record<string, unknown>): Record<string, unknown> {
  return { id: t.id, title: t.title, runtime: t.harness ?? "-", workspace: t.workspaceId ?? "-", createdAt: t.createdAt };
}

async function followRun(c: ApiClient, runId: string, rawJson: boolean): Promise<void> {
  const seen = new Set<string>();
  const terminal = new Set(["run.completed", "run.failed", "run.cancelled", "run.timeout"]);
  await c.stream(`/api/runs/${runId}/events/stream`, (evt) => {
    const e = evt as { id: string; type: string; data: Record<string, unknown>; timestamp: string };
    if (seen.has(e.id)) return;
    seen.add(e.id);
    if (rawJson) {
      console.log(JSON.stringify(e));
    } else {
      const line = String(e.data?.line ?? e.data?.message ?? e.data?.text ?? e.data?.content ?? "");
      const label = e.type === "log" ? "" : `[${e.type}] `;
      if (line) console.log(`${label}${line}`);
      else if (e.type.startsWith("run.") || e.type.startsWith("tool.") || e.type.startsWith("model.")) {
        console.log(`${e.type} ${JSON.stringify(e.data)}`);
      }
    }
    return terminal.has(e.type);
  });
  const r = await c.get<{ status: string; cost?: number; artifactIds: string[] }>(`/api/runs/${runId}`);
  console.log(`\nrun ${runId}: ${statusColor(r.status)}  cost=$ ${r.cost ?? 0}  artifacts=${r.artifactIds.length}`);
}

async function waitForRun(c: ApiClient, runId: string, timeoutMs: number | undefined, rawJson: boolean): Promise<void> {
  const deadline = Date.now() + (timeoutMs ?? 10 * 60 * 1000) + 5000;
  for (;;) {
    const r = await c.get<{ status: string; usage?: unknown; artifactIds: string[]; cost?: number }>(`/api/runs/${runId}`);
    if (["completed", "failed", "cancelled", "timeout"].includes(r.status)) {
      if (rawJson) {
        console.log(JSON.stringify(r));
      } else {
        console.log(`\nrun ${runId}: ${statusColor(r.status)}  cost=$ ${r.cost ?? 0}  artifacts=${r.artifactIds.length}`);
      }
      return;
    }
    if (Date.now() > deadline) {
      console.error(`run ${runId} still ${r.status} (waited too long)`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

buildProgram().parseAsync(process.argv).catch((err) => {
  console.error(`\x1b[31merror:\x1b[0m ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});

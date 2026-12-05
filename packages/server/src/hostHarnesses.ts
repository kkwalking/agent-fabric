import { DomainError, hostHarnessCatalog, isHostHarness, type HostHarness } from "@agentfabric/core";
import { listCodexModels } from "@agentfabric/runtimes";
import { detectHarnessCli, harnessCliSpec } from "./harnessCli.js";
import { listAgentModels, type KanbanModelOption } from "./kanban/modelCatalog.js";

function spec(kind: HostHarness) {
  return harnessCliSpec(kind === "claude-code" ? "claude" : kind)!;
}

export async function installed(kind: HostHarness): Promise<boolean> {
  return Boolean((await detectHarnessCli(spec(kind))).path);
}

let codex: { until: number; models: Promise<KanbanModelOption[]> } | undefined;
export async function hostModels(kind: HostHarness): Promise<KanbanModelOption[]> {
  if (kind === "dsh") return []; // Board's ACP model option is not a headless CLI selector.
  if (kind !== "codex") return listAgentModels(kind === "claude-code" ? "claude" : kind);
  if (codex && codex.until > Date.now()) return codex.models;
  const models = listCodexModels().catch((error) => {
    if (codex?.models === models) codex = undefined;
    throw error;
  });
  codex = { until: Date.now() + 60_000, models };
  return models;
}

export const hostHarnesses = hostHarnessCatalog(async (kind, model) => {
  if (!isHostHarness(kind) || !await installed(kind)) {
    throw new DomainError("runtime-unavailable", "Install the selected Harness on the execution host before starting a task.");
  }
  if (model !== undefined) {
    let options: KanbanModelOption[];
    try { options = await hostModels(kind); }
    catch { throw new DomainError("config-invalid", "The host could not read this Harness's model catalog. Use its default or refresh after checking the CLI."); }
    if (!options.some((row) => row.value === model)) {
      throw new DomainError("config-invalid", "The selected model is not in this Harness's catalog on the execution host.");
    }
  }
});

import { createHash } from "node:crypto";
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

/** The CLI's exact route is authoritative. Labels are never sent as model IDs. */
async function capabilities(kind:HostHarness) {
  const available = await installed(kind);
  const models: {value:string;label:string;provider:string}[] = [];
  let reason:string|undefined;
  if (!available) reason="not-installed";
  else try {
    for (const {value,label,group} of await hostModels(kind)) {
      models.push({value,label,provider:group || (value.includes("/") ? value.split("/")[0] : kind)});
    }
  } catch { reason="model-catalog-unavailable"; }
  const version=createHash("sha256").update(JSON.stringify([kind,available,reason,models])).digest("hex");
  return {version,installed:available,models,reason};
}

export async function combinationCatalog() {
  return Promise.all(hostHarnesses.list().map(async ({id,name,kind})=>{
    if (!isHostHarness(kind)) throw new DomainError("runtime-unavailable","Unknown host Harness.");
    return {id,name,kind,...await capabilities(kind)};
  }));
}

export async function checkCombination(kind:unknown,model:unknown,version:unknown) {
  if (version===undefined) return;
  if(typeof kind==="string" && isHostHarness(kind)) {
    const row=await capabilities(kind);
    if (row.installed && row.version===version && (model==null || row.models.some(m=>m.value===model))) return;
  }
  throw new DomainError("combination-unavailable","执行主机的模型或 Harness 已变化，请重新选择。草稿已保留。");
}

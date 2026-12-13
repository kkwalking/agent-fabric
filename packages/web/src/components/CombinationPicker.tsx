import { useState } from "react";
import { get } from "../api";
import { useAsync } from "../components";
import { useI18n } from "../i18n-react";
import type { HostHarnessRow } from "./HostHarnessPicker";

export type Combination = {harness:string;model:string;fresh?:boolean};
type Model = {value:string;label:string;provider:string};
type Host = HostHarnessRow & {version:string;models:Model[];reason?:string};
export function useCombinations() {
  return useAsync<Host[]>((force)=>get("/api/combinations",undefined,force),[]);
}
export function supports(host:Host,model:string) {
  return host.installed && (!model || host.models.some(m=>m.value===model));
}

export function CombinationPicker({hosts,value,preferred,current,onChange}:{
  hosts:Host[];value:Combination;preferred?:string;current?:string;onChange:(v:Combination)=>void;
}) {
  const {language,t}=useI18n();
  const zh=language==="zh";
  const [search,setSearch]=useState("");
  const models=new Map<string,Model>();
  for (const host of hosts) for (const model of host.models) {
    models.set(JSON.stringify([model.provider,model.value]),model);
  }
  const active=hosts.find(h=>h.id===value.harness);
  const model=active?.models.find(m=>m.value===value.model);
  const compatible=(h:Host,m?:Model)=>h.installed && (!m || h.models.some(x=>x.provider===m.provider&&x.value===m.value));
  const rank=(h:Host)=>h.id===preferred?0:h.id===current?1:2;
  const ordered=[...hosts].sort((a,b)=>rank(a)-rank(b));
  const selectModel=(m?:Model)=>{
    const next=active && compatible(active,m)?active:ordered.find(h=>compatible(h,m));
    if(next) onChange({harness:next.id,model:m?.value??"",fresh:next.id===value.harness && value.fresh});
  };
  const exact=model ? JSON.stringify([model.provider,model.value]) : value.model?"missing":"";
  const query=search.toLowerCase().trim();
  return <>
    <div className="combination-filters">
      <input type="search" placeholder={t("thread.searchCombinations")} value={search} onChange={e=>setSearch(e.target.value)}/>
      <select className="pill" aria-label={zh?"模型":"Model"} value={exact}
        onChange={e=>selectModel(models.get(e.target.value))}>
        <option value="">{t(current && current===value.harness?"thread.keepSessionModel":"thread.harnessDefault")}</option>
        {exact==="missing" && <option disabled value="missing">{value.model} · {t("thread.combinationUnavailable")}</option>}
        {[...models].filter(([id,m])=>id===exact || [m.provider,m.value,m.label].join(" ").toLowerCase().includes(query))
          .map(([id,m])=><option key={id} value={id}>{m.provider} · {m.label} ({m.value})</option>)}
      </select>
    </div>
    <div className="combination-options" aria-label="Harness">
      {ordered.map(h=>{
        const enabled=compatible(h,model) && exact!=="missing";
        const reason=!h.installed?(zh?"未安装":"Not installed"):h.reason?t("thread.modelCatalogFailed"):
          !enabled?(zh?"不支持该模型":"Unsupported model"):h.id===preferred?(zh?"工作区首选":"Workspace preference"):
          h.id===current?(zh?"当前会话":"Current session"):current?(zh?"切换需交接":"Handoff required"):
          (zh?"可用":"Available");
        return <button type="button" className="combination-option" key={h.id} disabled={!enabled}
          data-harness={h.id} data-model={value.model} aria-pressed={value.harness===h.id}
          onClick={()=>onChange({harness:h.id,model:value.model,fresh:h.id===value.harness && value.fresh})}>
          <strong>{h.name}</strong><small>{reason}</small>
        </button>;
      })}
    </div>
  </>;
}

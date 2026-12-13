import {drafts,deviceId,localBridge, remoteBridge, useLink} from "../remoteLink";
import { CombinationPicker, useCombinations, supports, type Combination } from "../components/CombinationPicker";
import { useEffect, useState } from "react";
import { useDelivery } from "../remote";
import { ApiError, get, put } from "../api";
import { ErrorBox, Icon, Modal, useAsync } from "../components";
import { checksHarnessAuth, HarnessAuthHint } from "../components/HostHarnessPicker";
import { notifyRunsChanged, WORKSPACES_CHANGED_EVENT } from "../appEvents";
import { useI18n } from "../i18n-react";
import { navigate } from "../router";

type Preferences={favorites:Combination[];preferred:Combination|null};
const matches=(a:Combination|null,b:Combination)=>a?.harness===b.harness && a.model===b.model;

type WorkspaceRow = { id: string; name: string; type: string; harness?: string; harnessModel?: string };

export function NewTaskView({targetWorkspace}:{targetWorkspace?:string}) {
  const { language, t } = useI18n();
  const zh = language === "zh";
  const workspaces = useAsync<WorkspaceRow[]>((force) => get("/api/workspaces", undefined, force), []);
  const harnesses = useCombinations();
  const preferences=useAsync<Preferences>(()=>get("/api/combination-preferences",undefined,true),[]);
  const [saving,setSaving]=useState(false);
  const [saveError,setSaveError]=useState<string|null>(null);
  const preferred=preferences.data?.preferred??null;
  const favorites=preferences.data?.favorites??[];
  const shortcuts=preferred?[preferred,...favorites.filter(item=>!matches(preferred,item))]:favorites;
  const [picker,setPicker] = useState<Combination|null>(null);
  const [workspaceChoice, setWorkspaceChoice] = useState(targetWorkspace ?? "");
  const draft="fabric.new."+(workspaceChoice || workspaces.data?.find(w=>w.type==="local")?.id || "global");
  const [prompt,setPrompt]=useState(()=>drafts.getItem(draft)??"");
  useEffect(()=>setPrompt(drafts.getItem(draft)??""),[draft]);
  const [restrict,setRestrict]=useState(false);
  const [choice, setChoice] = useState("");
  const [model, setModel] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const reload = () => workspaces.reload();
    window.addEventListener(WORKSPACES_CHANGED_EVENT, reload);
    return () => window.removeEventListener(WORKSPACES_CHANGED_EVENT, reload);
  }, []);

  const local = (workspaces.data ?? []).filter(w => w.type === "local");
  const workspace = workspaceChoice ? local.find(w => w.id === workspaceChoice) : local[0];
  // Pin the first displayed workspace. A remote insert or removal may otherwise
  // silently change the destination of an existing draft.
  useEffect(()=>{ if (!workspaceChoice && workspace) setWorkspaceChoice(workspace.id); },[workspaceChoice,workspace?.id]);
  const link=useLink();
  const available = harnesses.data ?? [];
  const last = available.find(h=>h.id===localStorage.getItem("fabric.recentHarness."+deviceId) && supports(h,localStorage.getItem("fabric.recentModel."+deviceId)??""));
  const selected = available.find(row => row.id === (choice || workspace?.harness || preferred?.harness || last?.id) && row.installed);
  const selectedModel = model ?? (selected?.id === workspace?.harness ? workspace?.harnessModel :
    preferred ? preferred.model : selected===last?localStorage.getItem("fabric.recentModel."+deviceId):undefined) ?? "";
  // A preference refresh must never retarget a draft that already has a destination.
  useEffect(()=>{
    if(prompt && !choice && selected && !preferences.loading && !preferences.error){
      setChoice(selected.id);
      setModel(selectedModel);
    }
  },[prompt,choice,selected?.id,selectedModel,preferences.loading,preferences.error]);
  const canUse=(item:Combination)=>available.some(h=>h.id===item.harness && supports(h,item.model));
  const save=async(action:string,item:Combination)=>{
    setSaving(true);setSaveError(null);
    try {
      await put("/api/combination-preferences",{action,harness:item.harness,model:item.model,
        version:available.find(h=>h.id===item.harness)?.version});
      preferences.reload();
    } catch(e){setSaveError(e instanceof Error?e.message:String(e));}
    finally {setSaving(false);}
  };
  const delivery = useDelivery("/api/runs",prompt,(id,unchanged)=>{
    setError(null);
    notifyRunsChanged({taskId:id});
    if (unchanged) { drafts.removeItem(draft); navigate("/tasks/" + id); }
    else setError("主机已接收上一条消息，新草稿已保留");
  });
  const supportsDeny=selected && ["claude-code","pi","opencode"].includes(selected.kind);
  const blocked = preferences.loading || (!choice && !workspace?.harness && !!preferences.error) || (restrict && !supportsDeny) || delivery.blocked || !workspace || !selected || !supports(selected,selectedModel) || Boolean(workspaces.error || harnesses.error);
  const submit = async () => {
    if (!workspace || !selected || !prompt.trim() || busy || blocked) return;
    setBusy(true); setError(null);
    try {
      const result = await delivery.send({
        prompt: prompt.trim(), titleMode: "auto", workspaceId: workspace.id,
        policy:restrict?{shell:"deny"}:undefined,
        harness: selected.id, combinationVersion:selected.version, harnessModel: selectedModel || null,
      });
      localStorage.setItem("fabric.recentHarness."+deviceId,selected.id);
      localStorage.setItem("fabric.recentModel."+deviceId,selectedModel);
      drafts.removeItem(draft);
      notifyRunsChanged({ taskId: result.task.id });
      navigate(`/tasks/${result.task.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.code==="combination-unavailable") {harnesses.reload();setChoice("");setModel("");setPicker({harness:selected.id,model:selectedModel});}
      setError(e instanceof Error ? e.message : String(e)); setBusy(false);
    }
  };

  return <div className="new-task">
    <header className="new-task-heading">
      <h1>{t("newtask.title")}</h1>
    </header>
    <ErrorBox message={error ?? workspaces.error ?? harnesses.error ?? preferences.error} />
    {!workspaces.loading && !workspace && <ErrorBox message={t("newtask.missingWorkspace")} />}
    {!harnesses.loading && !harnesses.error && !available.some(row => row.installed) &&
      <div className="board-hint warn">{zh ? "这台执行主机上没有可选的 Harness。请在这台主机上安装所需的 CLI。" : "No Harness is available on this host. Install the required CLI on this machine."}</div>}
    <div className="composer new-task-composer">
      {(delivery.disconnected || delivery.blocked) && delivery.badge}
      <textarea disabled={busy || !workspace} rows={3} autoFocus placeholder={t("newtask.prompt.placeholder")} value={prompt}
        onChange={(e) => {setPrompt(e.target.value);drafts.setItem(draft,e.target.value);}} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(); }} />
      <div className="composer-bar">
        {(localBridge || remoteBridge) && <button type="button" className="pill" disabled={busy}
          title="选择执行设备" onClick={()=>remoteBridge ? void remoteBridge.chooseHost() : window.dispatchEvent(new Event("fabric:choose-host"))}>
          <Icon name="cloud" size={14}/> {link?.label??"本机"} ▾
        </button>}
        {local.length>0 && <select className="pill" value={workspace?.id??""} title={t("newtask.workspace.title")}
          onChange={e => { setWorkspaceChoice(e.target.value); setChoice(""); setModel(undefined); }}>
          {!workspace && <option disabled value="">{t("newtask.missingWorkspace")}</option>}
          {local.map(w => <option key={w.id} value={w.id}>{t("newtask.option.workspace", { name: w.name })}</option>)}
        </select>}
        <button type="button" className="pill" disabled={busy || !available.length}
          onClick={()=>{setSaveError(null);setPicker({harness:selected?.id ?? available.find(h=>h.installed)?.id ?? "",model:selectedModel});}}>
          {selected ? selected.name+" · "+(selectedModel || t("thread.harnessDefault")) : t("thread.chooseCombination")} ▾
        </button>
        {((selected && !supports(selected,selectedModel)) || (!selected && !harnesses.loading && !!(choice || workspace?.harness || preferred))) && <small role="alert">{t("thread.combinationUnavailable")}</small>}
        {picker && <Modal title={t("thread.chooseCombination")} onClose={()=>setPicker(null)}>
          <div className="combination-dialog">
            {shortcuts.length>0 && <div className="preset-list">
              {shortcuts.map(item=><div key={JSON.stringify([item.harness,item.model])}>
                <button className="pill" disabled={!canUse(item)} onClick={()=>setPicker(item)}>
                  {matches(preferred,item)?(zh?"默认":"Default"):"★"} · {item.harness} · {item.model||t("thread.harnessDefault")}
                  {!canUse(item) && " · "+t("thread.combinationUnavailable")}
                </button>
                <button disabled={saving || preferences.loading} onClick={()=>save(matches(preferred,item)?"unset":"remove",item)}>
                  {matches(preferred,item)?(zh?"取消默认":"Unset default"):(zh?"移除":"Remove")}
                </button>
              </div>)}
            </div>}
            <CombinationPicker hosts={available} value={picker} preferred={workspace?.harness} onChange={setPicker}/>
            <ErrorBox message={saveError}/>
            <div className="modal-actions">
              <button disabled={saving || preferences.loading || !canUse(picker) || favorites.some(item=>matches(item,picker))}
                onClick={()=>save("favorite",picker)}>{zh?"收藏组合":"Favorite"}</button>
              <button disabled={saving || preferences.loading || !canUse(picker) || matches(preferred,picker)}
                onClick={()=>save("prefer",picker)}>{zh?"设为主机默认":"Set host default"}</button><button onClick={()=>setPicker(null)}>{t("common.cancel")}</button>
              <button className="primary" disabled={!available.some(h=>h.id===picker.harness && supports(h,picker.model))}
                onClick={()=>{setChoice(picker.harness);setModel(picker.model);setPicker(null);}}>
                {t("thread.useNextMessage")}
              </button>
            </div>
          </div>
        </Modal>}
        {(supportsDeny || restrict) && <select className="pill" aria-label="命令执行权限" value={restrict?"deny":"default"}
          onChange={e=>setRestrict(e.target.value==="deny")}>
          <option value="default">默认权限</option><option disabled={!supportsDeny} value="deny">禁用 Shell 工具</option>
        </select>}
        {restrict && !supportsDeny && <small role="alert">当前执行器不支持此权限，请重新选择</small>}
        {selected && checksHarnessAuth(selected.id) && <HarnessAuthHint key={selected.id} harness={selected.id} />}
        <button className="send" title={t("newtask.submit.title")} disabled={busy || !prompt.trim() || blocked} onClick={() => void submit()}>
          {busy ? <span className="spinner" /> : <Icon name="arrowUp" size={16} />}
        </button>
      </div>
    </div>
  </div>;
}

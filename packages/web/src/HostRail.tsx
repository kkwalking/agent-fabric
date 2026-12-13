import { useEffect, useState } from "react";
import { localBridge } from "./remoteLink";
import { navigate } from "./router";
import { Icon, Modal } from "./components";

export type Panel = {id:string; task?:string};
type Task = {id:string; workspaceId?:string; title:string; status:string; live:boolean; updatedAt:string};
export type Host = {id:string; label:string; state:string; lastSync?:number; catalogAt?:number; catalogError?:string;
  catalog?:{workspaces:{id:string;name:string}[]; tasks:Task[]}};
type Action = "new" | "add" | "board";
const preference = "fabric.browseHost";
export function useHostRail(addLocal:()=>void) {
  const [hosts,setHosts] = useState<Host[]>([]);
  const [filter,select] = useState(()=>localStorage.getItem(preference) || "local");
  const [panel,setPanel] = useState<Panel|null>(null);
  const [error,setError] = useState("");
  const [choose,setChoose] = useState<Action>();
  const scope = hosts.some(h=>h.id===filter) || filter==="all" ? filter : "local";
  function change(id:string) { select(id); localStorage.setItem(preference,id); }
  function home() {
    setPanel(null);
    void localBridge?.manage("hide-panel");
  }
  useEffect(()=>{
    if (!localBridge) return;
    let alive = true;
    let received = false;
    const catalogs = localBridge.onCatalogs(rows=>{ received=true; if(alive) setHosts(rows); });
    const panels = localBridge.onPanel(value=>{
      setPanel(value);
      setError("");
      if (value && localStorage.getItem(preference)!=="all") change(value.id);
    });
    localBridge.manage<Host[]>("catalogs").then(rows=>{if(alive&&!received)setHosts(rows);}).catch(e=>setError(e.message));
    const offPicker=localBridge.onChooseHost(()=>setChoose("new"));
    const leave = () => home();
    window.addEventListener("popstate",leave);
    return ()=>{ alive=false; offPicker(); catalogs(); panels(); window.removeEventListener("popstate",leave); };
  },[]);
  useEffect(()=>{
    if (!panel || !localBridge) return;
    const content = document.querySelector("main.main")!;
    const update = () => void localBridge!.manage("panel-bounds",{
      id:panel.id,suspended:!!choose,left:content.getBoundingClientRect().left,
    }).catch(e=>setError(e.message));
    const observer = new ResizeObserver(update);
    observer.observe(content);
    update();
    return ()=>observer.disconnect();
  },[panel,choose]);
  function launch(action:Action, id=scope, task?:string, workspaceId?:string) {
    setChoose(undefined);
    setError("");
    if (id==="all" && hosts.length) {setChoose(action);return;}
    if (id==="local" || id==="all") {
      home();
      if(scope!=="all") change("local");
      if (action==="add") addLocal();
      else navigate(action==="new"?"/new":"/kanban");
      return;
    }
    if(task) sessionStorage.setItem("fabric.last."+id,task);
    void localBridge!.manage("open",{id,task,action,workspaceId}).catch(e=>setError(e.message));
  }
  useEffect(()=>{
    const chooseHost=()=>setChoose("new");
    window.addEventListener("fabric:choose-host",chooseHost);
    return ()=>window.removeEventListener("fabric:choose-host",chooseHost);
  },[]);
  const picker = choose && <Modal title="选择执行主机" onClose={()=>setChoose(undefined)}>
    <button className="nav-item" onClick={()=>launch(choose,"local")}>本机</button>
    {hosts.map(h=><button key={h.id} className="nav-item" disabled={h.state!=="online"}
      onClick={()=>launch(choose,h.id)}>{h.label} · {h.state==="online"?"在线":"离线"}</button>)}
  </Modal>;
  const tabs = <>
    {hosts.length>0 && <div className="host-tabs" aria-label="浏览设备">
      {[{id:"all",label:"全部"},{id:"local",label:"本机"},...hosts].map(h=>
        <button key={h.id} aria-pressed={scope===h.id} title={h.label} onClick={()=>{
          change(h.id);setError("");
          if(h.id==="all") return;
          if(h.id==="local") {home();return;}
          if("state" in h && h.state==="online") {
            const last=sessionStorage.getItem("fabric.last."+h.id);
            launch("new",h.id,h.catalog?.tasks.find(t=>t.id===last)?.id);
          } else {home();setError(h.label+" 离线，仅可查看已缓存的列表");}
        }}>
          {"state" in h && <i data-online={h.state==="online"}/>} {h.label}
        </button>)}
    </div>}
    {error && <small role="alert">{error}</small>}
  </>;
  const trees = hosts.filter(h=>scope==="all" || scope===h.id).map(h=>
    <HostTree key={h.id} host={h} active={panel?.id===h.id?panel.task:undefined}
      open={(task,workspace)=>launch("new",h.id,task,workspace)}/>);
  return {tabs,trees,picker,home,launch,scope,panel,showLocal:scope==="all" || scope==="local" || !hosts.length};
}

function HostTree({host,active,open}:{host:Host;active?:string;open:(task?:string,workspace?:string)=>void}) {
  const {catalog,state,label}=host;
  const online=state==="online";
  const groups=new Map(catalog?.workspaces.map(w=>[w.id,{...w,rows:[] as Task[]}]));
  for (const t of catalog?.tasks??[]) {
    const id=t.workspaceId && groups.has(t.workspaceId)?t.workspaceId:"";
    if (!groups.has(id)) groups.set(id,{id,name:"未分组",rows:[]});
    groups.get(id)!.rows.push(t);
  }
  return <section className="host-tree">
    <strong>{label} · {host.state==="online"?"在线":"未连接"}</strong>
    {!online && <small>离线 · {host.catalogAt?new Date(host.catalogAt).toLocaleString():state}</small>}
    {host.catalogError && <small role="alert">目录同步失败 · {host.catalogError}</small>}
    {!catalog && online && !host.catalogError && <small>正在同步…</small>}
    {catalog && !groups.size && <small>还没有工作区</small>}
    {[...groups.values()].map(w=><details key={w.id} open>
      <summary><Icon name="folder" size={14}/><span>{w.name}</span><small>{w.rows.length}</small>
        {w.id && <button disabled={!online} title="在此工作区新建会话" onClick={e=>{e.preventDefault();open(undefined,w.id);}}>＋</button>}
      </summary>
      {w.rows.map(t=><button key={t.id} disabled={!online} className="host-thread" aria-current={active===t.id}
        title={t.title+" · "+t.status+" · "+new Date(t.updatedAt).toLocaleString()} onClick={()=>open(t.id)}>
        <span>{t.title}</span><small>{t.live?"运行中":t.status==="needs_attention"?"待处理":new Date(t.updatedAt).toLocaleDateString()}</small>
      </button>)}
    </details>)}
  </section>;
}

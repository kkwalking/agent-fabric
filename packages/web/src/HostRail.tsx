import { useEffect, useState } from "react";
import { localBridge,deviceId,devicePath } from "./remoteLink";
import { visitDevice } from "./router";
import { Icon, Modal } from "./components";

export type Panel = {id:string; task?:string};
type Task = {pinned?:boolean;archived?:boolean;id:string; workspaceId?:string; title:string; status:string; live:boolean; updatedAt:string};
export type Host = {id:string; label:string; state:string; lastSync?:number; catalogAt?:number; catalogError?:string;
  catalog?:{workspaces:{id:string;name:string}[]; tasks:Task[]}};
type Action = "new" | "add" | "board";
const preference = "fabric.browseHost";
type Group={key:string;host:Host;id:string;name:string;tasks:Task[]};
type Layout={pinned:string[];collapsed:string[];order:string[]};
const toggle=(keys:string[],key:string)=>keys.includes(key)?keys.filter(k=>k!==key):[...keys,key];

export function useHostRail(add:()=>void,target:(id?:string)=>void) {
  const [hosts,setHosts]=useState<Host[]>([]);
  const [local,setLocal]=useState<Host>({id:"local",label:"本机",state:"online"});
  const [scope,select]=useState(()=>localStorage.getItem(preference)||"all");
  const [choose,setChoose]=useState<Action>();
  const [search,showSearch]=useState(false);
  const [error,setError]=useState("");
  const [archived,setArchived]=useState(false);
  const [expanded,expand]=useState<string[]>([]);
  const [workspace,manageWorkspace]=useState<Group>();
  const [editing,edit]=useState<{group:Group;task:Task}>();
  const [layout,setLayout]=useState<Layout>(()=>JSON.parse(localStorage.getItem("fabric.layout")||'{"order":[],"collapsed":[],"pinned":[]}'));
  const all=[local,...hosts];
  const groups:Group[]=[];
  for(const host of all){
    if(!host.catalog)continue;
    const map=new Map<string,Group>();
    const addGroup=(id:string,name:string)=>{
      const group={key:host.id+"."+id,host,id,name,tasks:[] as Task[]};
      map.set(id,group);groups.push(group);return group;
    };
    for(const w of host.catalog.workspaces)addGroup(w.id,w.name);
    for(const t of host.catalog.tasks){
      const group=map.get(t.workspaceId??"")??map.get("")??addGroup("","未分组");
      group.tasks.push(t);
    }
  }
  const rank=(key:string)=>{const i=layout.order.indexOf(key);return i<0?Infinity:i;};
  groups.sort((a,b)=>Number(layout.pinned.includes(b.key))-Number(layout.pinned.includes(a.key))||
    rank(a.key)-rank(b.key)||(b.tasks[0]?.updatedAt??"").localeCompare(a.tasks[0]?.updatedAt??""));
  function layoutChange(patch:Partial<Layout>){
    const next={...layout,...patch};setLayout(next);localStorage.setItem("fabric.layout",JSON.stringify(next));
  }
  function filter(id:string){select(id);localStorage.setItem(preference,id);}
  function launch(action:Action,id=scope,task?:string,workspaceId?:string){
    setChoose(undefined);setError("");
    if(id==="all"){
      if(action==="new")id=localStorage.getItem("fabric.destination")||"local";
      else if(hosts.length){setChoose(action);return;}
      else id="local";
    }
    if(id!=="local" && !all.some(h=>h.id===id && h.state==="online")){
      setError("上次使用的设备不可用，请选择在线设备");setChoose(action);return;
    }
    if(scope!=="all" && scope!==id)filter(id);
    localStorage.setItem("fabric.destination",id);
    if(action==="add" && id===deviceId){add();return;}
    if(id===deviceId)target(workspaceId);
    const path=task?"/tasks/"+encodeURIComponent(task):action==="board"?"/kanban":"/new";
    const query=id===deviceId?"":action==="add"?"?add=1":workspaceId?"?workspace="+encodeURIComponent(workspaceId):"";
    visitDevice(id,path+query);
  }
  useEffect(()=>{
    if(!localBridge)return;
    let alive=true,received=false;
    const off=localBridge.onCatalogs(rows=>{received=true;setHosts(rows);});
    void localBridge.manage<Host[]>("catalogs").then(rows=>{if(alive&&!received)setHosts(rows);}).catch(e=>setError(e.message));
    const stream=new EventSource("/api/sync/stream");
    let count=0,timer:number|undefined;
    stream.onmessage=()=>{
      if(timer)return;
      timer=window.setTimeout(async()=>{
        timer=undefined;
        const seq=++count;
        try{
          const response=await fetch("/api/sync/snapshot");
          if(!response.ok)throw Error("本机目录不可用");
          const catalog=await response.json();
          if(alive && seq===count)setLocal(h=>({...h,catalog}));
        }catch(e){if(alive)setError(String(e));}
      },60);
    };
    return ()=>{alive=false;off();stream.close();clearTimeout(timer);};
  },[]);
  useEffect(()=>{
    if(!localBridge)return;
    const off=localBridge.onNavigate(cmd=>launch(cmd.action as Action,cmd.id,cmd.task,cmd.workspaceId));
    const open=()=>setChoose("new");
    const key=(e:KeyboardEvent)=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){e.preventDefault();showSearch(true);}};
    window.addEventListener("fabric:choose-host",open);
    window.addEventListener("keydown",key);
    return ()=>{off();window.removeEventListener("keydown",key);window.removeEventListener("fabric:choose-host",open);};
  });
  async function modifyWorkspace(name?:string){
    if(!workspace || (!name && !confirm("移除工作区将保留磁盘文件和已有会话，确认移除？")))return;
    try{
      const response=await fetch(devicePath("/api/workspaces/"+encodeURIComponent(workspace.id),workspace.host.id),{
        method:name?"PUT":"DELETE",headers:{"content-type":"application/json"},body:name?JSON.stringify({name}):undefined});
      if(!response.ok)throw Error((await response.json()).error);
    }catch(e){setError(String(e));}finally{manageWorkspace(undefined);}
  }
  async function update(patch?:object){
    if(!editing)return;
    if(!patch && !confirm("将该会话移入回收站？"))return;
    const {group,task}=editing;
    try{
      const res=await fetch(devicePath("/api/tasks/"+encodeURIComponent(task.id),group.host.id),
        {method:patch?"PATCH":"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify(patch)});
      if(!res.ok)throw Error((await res.json()).error);
      edit(undefined);
    }catch(e){edit(undefined);setError(String(e));}
  }
  const picker=<>
    {choose && <Modal title="选择执行设备" onClose={()=>setChoose(undefined)}>
      {all.map(h=><button key={h.id} className="nav-item" disabled={h.state!=="online"}
        onClick={()=>launch(choose,h.id)}>{h.label} · {h.state==="online"?"在线":"离线"}</button>)}
    </Modal>}
    {search && <Find groups={groups} hosts={all} close={()=>showSearch(false)}
      open={(g,t)=>{showSearch(false);launch("new",g.host.id,t?.id,g.id||undefined);}}/>}
    {workspace && <Modal title={"工作区设置 · "+workspace.host.label} onClose={()=>manageWorkspace(undefined)}>
      <form className="devices" onSubmit={e=>{e.preventDefault();const name=String(new FormData(e.currentTarget).get("name")).trim();if(name)void modifyWorkspace(name);}}>
        <input name="name" required defaultValue={workspace.name} aria-label="工作区名称"/>
        <div className="modal-actions"><button type="button" onClick={()=>modifyWorkspace()}>移除工作区</button><button className="primary">保存名称</button></div>
      </form>
    </Modal>}
    {editing && <Modal title="会话设置" onClose={()=>edit(undefined)}>
      <form className="devices" onSubmit={e=>{e.preventDefault();void update({title:new FormData(e.currentTarget).get("title")});}}>
        <input name="title" defaultValue={editing.task.title} required aria-label="会话标题"/>
        <div className="modal-actions">
          <button type="button" onClick={()=>update({pinned:!editing.task.pinned})}>{editing.task.pinned?"取消置顶":"置顶"}</button>
          <button type="button" onClick={()=>update({archived:!editing.task.archived})}>{editing.task.archived?"取消归档":"归档"}</button>
          <button type="button" onClick={()=>update()}>删除</button>
          <button className="primary">保存标题</button>
        </div>
      </form>
    </Modal>}
  </>;
  const tabs=localBridge && <>
    <div className="host-tabs">
      <button aria-pressed={scope==="all"} onClick={()=>filter("all")}>全部</button>
      {all.slice(0,2).map(h=><button key={h.id} title={h.label} aria-pressed={scope===h.id} onClick={()=>filter(h.id)}>
        {h.id!=="local"&&<i data-online={h.state==="online"}/>} {h.label}</button>)}
      {all.length>2&&<select aria-label="更多设备" value={all.slice(2).some(h=>h.id===scope)?scope:""} onChange={e=>filter(e.target.value)}>
        <option disabled value="">更多</option>{all.slice(2).map(h=><option value={h.id} key={h.id}>{h.label}</option>)}</select>}
      <button title={archived?"显示当前会话":"查看归档"} aria-pressed={archived} onClick={()=>setArchived(!archived)}><Icon name="inbox" size={14}/></button>
    </div>
    {error && <small role="alert">{error}</small>}
    {hosts.filter(h=>scope==="all"||scope===h.id).map(h=>h.state!=="online"||h.catalogError?
      <small className="host-local" key={h.id}>{h.label} · {h.catalogError||"离线只读"} {h.catalogAt&&new Date(h.catalogAt).toLocaleString()}</small>:null)}
  </>;
  const visible=groups.filter(g=>(scope==="all"||scope===g.host.id)&&(!archived||g.tasks.some(t=>t.archived)));
  const trees=localBridge && <section className="host-tree">
    {!visible.length&&<small>{archived?"暂无归档会话":"暂无工作区"}</small>}
    {visible.map(g=>{
      const online=g.host.state==="online";
      const rows=g.tasks.filter(t=>!!t.archived===archived).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||b.updatedAt.localeCompare(a.updatedAt));
      const more=expanded.includes(g.key);
      const pin=layout.pinned.includes(g.key);
      return <details key={g.key} open={!layout.collapsed.includes(g.key)} onToggle={e=>{
        if(e.currentTarget.open===layout.collapsed.includes(g.key))layoutChange({collapsed:toggle(layout.collapsed,g.key)});
      }}>
        <summary draggable title={g.name+" · "+g.host.label} onDragStart={e=>e.dataTransfer.setData("text/plain",g.key)}
          onDragOver={e=>e.preventDefault()} onDrop={e=>{
            e.preventDefault();const key=e.dataTransfer.getData("text/plain");
            if(key===g.key||!groups.some(row=>row.key===key))return;
            const order=groups.map(row=>row.key).filter(id=>id!==key);
            order.splice(order.indexOf(g.key),0,key);layoutChange({order});
          }}>
          <button title={pin?"取消置顶工作区":"置顶工作区"} onClick={e=>{e.preventDefault();layoutChange({pinned:toggle(layout.pinned,g.key)});}}>
            {pin?"★":<Icon name="folder" size={14}/>}</button>
          <span>{g.name}</span><small>{rows.length}</small>
          {scope==="all" && <small title={g.host.label} className="device-tag">{g.host.id==="local"?"本机":g.host.label}</small>}
          {g.id && <button disabled={!online} title="工作区设置" onClick={e=>{e.preventDefault();manageWorkspace(g);}}>⋯</button>}
          {g.id && <button disabled={!online} title="新会话" onClick={e=>{e.preventDefault();launch("new",g.host.id,undefined,g.id);}}>＋</button>}
        </summary>
        {rows.slice(0,more?rows.length:5).map(t=><div key={t.id} className="host-item">
          <button disabled={!online} className="host-thread" aria-current={g.host.id===deviceId&&location.pathname.endsWith("/tasks/"+t.id)}
            title={t.title+" · "+t.status} onClick={()=>launch("new",g.host.id,t.id)}>
            <span>{t.pinned?"★ ":""}{t.title}</span>
            <small>{t.live?"运行中":t.status==="needs_attention"?"待处理":t.status==="failed"?"失败":new Date(t.updatedAt).toLocaleDateString()}</small>
          </button><button disabled={!online} title="会话设置" onClick={()=>edit({group:g,task:t})}>⋯</button>
        </div>)}
        {rows.length>5&&<button className="host-thread" onClick={()=>expand(toggle(expanded,g.key))}>{more?"收起":"展开其余 "+(rows.length-5)+" 个会话"}</button>}
      </details>;
    })}
  </section>;
  const searchButton=localBridge&&<button className="nav-item" onClick={()=>showSearch(true)}><Icon name="search" size={15}/>搜索 <small>⌘ K</small></button>;
  return {tabs,trees,picker,searchButton,home:()=>{},launch,scope,showLocal:!localBridge};
}

function Find({groups,hosts,close,open}:{groups:Group[];hosts:Host[];close:()=>void;open:(g:Group,t?:Task)=>void}){
  const [q,query]=useState(""),[device,filter]=useState(""),[index,select]=useState(0);
  const needle=q.trim().toLowerCase();
  const results=groups.filter(g=>!device||g.host.id===device).flatMap(g=>
    [undefined,...g.tasks].map(t=>({g,t,name:t?.title??g.name,at:t?.updatedAt??g.tasks[0]?.updatedAt??""})))
    .map(row=>({...row,score:row.name.toLowerCase().indexOf(needle)})).filter(r=>r.score>=0)
    .sort((a,b)=>a.score-b.score||b.at.localeCompare(a.at)).slice(0,100);
  return <Modal title="搜索工作区和会话" onClose={close}>
    <div className="devices find-devices">
      <div className="device-row"><input autoFocus type="search" placeholder="工作区名称或会话标题" value={q}
        onChange={e=>{query(e.target.value);select(0);}} onKeyDown={e=>{
          if(e.nativeEvent.isComposing)return;
          if(e.key==="Enter"){const row=results[index];if(row?.g.host.state==="online")open(row.g,row.t);}
          if(e.key==="ArrowDown"||e.key==="ArrowUp"){
            e.preventDefault();const next=Math.max(0,Math.min(index+(e.key==="ArrowDown"?1:-1),results.length-1));
            select(next);document.getElementById("match-"+next)?.scrollIntoView({block:"nearest"});
          }
        }}/>
        <select aria-label="筛选设备" value={device} onChange={e=>{filter(e.target.value);select(0);}}>
          <option value="">全部设备</option>{hosts.map(h=><option key={h.id} value={h.id}>{h.label}</option>)}</select></div>
      {!results.length&&<small>没有匹配的工作区或会话</small>}
      {results.map(({g,t,name},i)=><button key={g.key+(t?.id??"")} className="device-task" id={"match-"+i}
        aria-current={i===index} disabled={g.host.state!=="online"} onClick={()=>open(g,t)}>
        <span>{name}</span><small>{t?g.name:"工作区"} · {g.host.label}{g.host.state!=="online"?" · 离线":""}</small>
      </button>)}
    </div>
  </Modal>;
}

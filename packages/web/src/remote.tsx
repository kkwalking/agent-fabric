import { useEffect, useState } from "react";
import { ErrorBox, Icon, Modal } from "./components";
import { visitDevice,navigate } from "./router";
import { localBridge, remoteBridge, retry, useLink } from "./remoteLink";
import { ApiError, get, post } from "./api";
import "./remote.css";

const states: Record<string,string> = {online:"已连接",connecting:"连接中",reconnecting:"正在重连",
  "host-offline":"主机离线","relay-unavailable":"中继不可达","device-denied":"授权失效，请重新配对",
  "host-identity-mismatch":"主机身份变化，请核对后重新配对","registration-denied":"中继拒绝注册，请检查密钥",
  running:"执行中", completed:"已完成",failed:"失败",cancelled:"已取消",canceled:"已取消",needs_attention:"等你处理",
  awaiting_review:"待检查", starting:"启动中",pending:"排队中",interrupted:"中断",stopped:"已停止"};
const describe = (s: string) => states[s] ?? s;
const time = (ms: number) => new Date(ms).toLocaleTimeString();
const call = <T,>(action: string, args?: unknown) => localBridge!.manage<T>(action, args);
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function SharingSwitch({checked, change, status}: {
  checked: boolean; change: (enabled: boolean) => void; status?: string;
}) {
  return <label className="remote-switch">
    <span>允许可信电脑访问本机
      {status && <span className="remote-state" data-online={status === "online"}>{describe(status)}</span>}
      <small>可操作本机的工作区、会话、文件、设置和终端</small>
    </span>
    <input type="checkbox" role="switch" checked={checked} onChange={e=>change(e.target.checked)}/>
  </label>;
}

type Receipt = { task: {id: string}; run: { id: string } };
type Pending = { key: string; digest: string };
async function hash(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2,"0")).join("");
}

export function useDelivery(path: string, prompt: string, accepted: (id: string, unchanged: boolean) => void) {
  const link = useLink();
  const [pending,setPending] = useState<Pending | null>(null);
  const [ready,setReady] = useState(!localBridge);
  const receiptStore=remoteBridge??(localBridge?{
    async receipt(args:{op:string;path:string;key?:string;digest?:string}){
      const slot="fabric.pending.local."+args.path;
      const old=JSON.parse(localStorage.getItem(slot)??"null") as Pending|null;
      if(args.op==="get")return old;
      if(args.op==="claim" && !old)localStorage.setItem(slot,JSON.stringify({key:args.key,digest:args.digest}));
      else if(args.op==="clear" && old?.key===args.key)localStorage.removeItem(slot);
      else throw Error("receipt-mismatch");
      return null;
    }
  }:undefined);
  const [note,setNote] = useState("");
  const disconnected = !!link && link.state !== "online";
  useEffect(()=>{
    if(!receiptStore) return;
    let alive=true;
    void receiptStore.receipt({op:"get",path}).then(value=>{
      if(alive) {setPending(value);setReady(true);}
    }).catch(e=>{if(alive)setNote(message(e));});
    return ()=>{alive=false;};
  },[path]);
  async function clear(record:Pending) {
    await receiptStore!.receipt({op:"clear",path,key:record.key});
    setPending(null); setNote("");
  }
  async function check(record: Pending) {
    try {
      const result = await get<Receipt | null>("/api/message-receipts/" + record.key, undefined, true);
      if (!result) { setNote("主机尚未确认，请核对会话后再决定是否重发。"); return; }
      const unchanged = record.digest === await hash(prompt.trim());
      await clear(record);
      accepted(result.task.id, unchanged);
    } catch(e) { setNote(message(e)); }
  }
  useEffect(()=>{
    if (pending && !disconnected) void check(pending);
  }, [pending,disconnected]);
  async function send(body: unknown) {
    if (!receiptStore) return post<Receipt>(path,body);
    if (!ready || disconnected || pending) throw new Error("请先连接主机并核对上一条消息");
    const record = {key: (link?.clientId??await call<string>("local-request-id")) + "." + crypto.randomUUID(), digest: await hash(prompt.trim())};
    await receiptStore.receipt({op:"claim",path,...record});
    try {
      const result = await post<Receipt>(path,body,undefined,{"x-fabric-request": record.key});
      await clear(record);
      return result;
    } catch(e) {
      if (e instanceof ApiError && e.status < 500 && e.code !== "outcome-unknown") { await clear(record); throw e; }
      setPending(record);
      throw new Error("发送结果待确认，未自动重发");
    }
  }
  const badge = (link || pending || note) && <div className="delivery-note">
    {link && (disconnected ? <span role="status">{link.label} · {describe(link.state)}，已暂停写入，草稿保留 <button onClick={retry}>重新连接</button></span>
      : <b>{link.label} 执行</b>)}
    {!ready && note}
    {pending && <> · {note || "发送结果待确认"} <button disabled={disconnected} onClick={()=>check(pending)}>核对回执</button>
      <button onClick={()=>confirm("已在主机确认这条消息没有执行？清除后再次发送可能重复执行。") && clear(pending).catch(e=>setNote(message(e)))}>清除待确认状态</button></>}
  </div>;
  return {send, badge, blocked:!ready || disconnected || !!pending, disconnected};
}

type Device = {id:string;label:string;approved:boolean;seen:number;sharing:boolean;role:string;platform?:string;version?:string};
type Account = {enrolling?:boolean;locked?:boolean;unlocking?:boolean;email?:string;nickname?:string;avatar?:string;origin?:string;self?:string;sharing?:boolean;approved?:boolean;error?:string;host?:string;
  audit?:{action:string;actor:string;at:number}[]; devices?:Device[]};
type Peer = {id:string;label:string;transport?:string;latency?:number;state:string;catalog?:{workspaces:unknown[];tasks:{live:boolean}[]}};
type Prefs = {daemon?:{active:number;version:string;startedAt:number;draining:boolean;connections:number};label:string;preferences:Record<string,boolean>};
const preferences={login:"登录 macOS 时启动后台服务",background:"关闭窗口时保留桌面客户端",awake:"有活动会话时防止系统空闲睡眠",notifications:"任务完成、失败、等待输入和断线时通知我"};
const actions:Record<string,string>={login:"登录",logout:"退出",profile:"更新资料",rename:"设备改名",password:"修改密码",approve:"设备授权",revoke:"撤销授权",update:"设备更新"};

export function DeviceRail(){
  const [account,set]=useState<Account>();
  const [menu,show]=useState(false);
  const [activity,openActivity]=useState(false);
  useEffect(()=>{
    const read=()=>void call<Account>("account-status").then(set).catch(e=>set({error:message(e)}));
    read();const id=setInterval(read,2000);return ()=>clearInterval(id);
  },[]);
  const go=(page:string)=>{show(false);visitDevice("local","/settings/"+page);};
  const pending=account?.devices?.filter(d=>!d.approved && d.id!==account.self).length??0;
  const count=account?.devices?.filter(d=>d.approved && Date.now()-d.seen<45000).length??0;
  return <div className="fabric-user" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))show(false);}}>
    <button className="nav-item" title={account?.email??"登录账号"} onClick={()=>account?.email?show(!menu):go("account")}>
      <b>{account?.avatar || (account?.nickname??"A").slice(0,1).toUpperCase()}</b>
      <span>{account?.nickname??account?.email??"登录账号"}</span>
    </button>
    {account?.email && <button className="user-count" title="我的设备" onClick={()=>go("devices")}>{pending?pending+" 待批":"● "+count}</button>}
    <button aria-label="设置" title="设置" onClick={()=>go("general")}><Icon name="gear" size={15}/></button>
    {activity && <ActivityCenter close={()=>openActivity(false)}/>}
    {menu && <div className="user-pop">
      <button onClick={()=>{show(false);openActivity(true);}}>消息与审批</button>
      <button onClick={()=>go("account")}>账号与安全</button>
      <button onClick={()=>go("devices")}>我的设备</button>
      <button onClick={()=>go("remote")}>远程访问</button>
    </div>}
  </div>;
}

export function RemoteSettings({section}:{section:"account"|"devices"|"remote"|"daemon"}) {
  const [account,setAccount]=useState<Account>();
  const [prefs,setPrefs]=useState<Prefs>();
  const [hosts,setHosts]=useState<Peer[]>([]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [editing,edit]=useState("");
  const [capabilities,setCapabilities]=useState<Record<string,{name:string;installed:boolean;count:number}[]>>({});
  const [share,setShare]=useState(false);
  useEffect(()=>{
    let alive=true;
    const read=async()=>{
      try {
        const [a,h,p]=await Promise.all([call<Account>("account-status"),call<Peer[]>("catalogs"),call<Prefs>("status")]);
        if(alive){setAccount(a);setHosts(h);setPrefs(p);}
      } catch(e){if(alive)setError(message(e));}
    };
    void read();const timer=setInterval(read,1500);return ()=>{alive=false;clearInterval(timer);};
  },[]);
  async function act(action:string,args?:unknown){
    setBusy(true);setError("");setNotice("");
    try {
      if(action==="preferences" || action==="retry"){
        await call(action,args);setPrefs(await call<Prefs>("status"));
      } else setAccount(await call<Account>("account-"+action,args));
      if(action==="profile" || action==="password") setNotice("已保存");
    } catch(e){setError(message(e));} finally {setBusy(false);}
  }
  const title={account:"账号与安全",devices:"我的设备",remote:"远程访问",daemon:"后台服务"}[section];
  const peers=account?.devices??[];
  const render=(d:Device)=>{
    const self=d.id===account?.self;
    const host=hosts.find(h=>h.id===d.id);
    const online=d.approved && Date.now()-d.seen<45000;
    const desktop=d.role==="desktop";
    const id=d.id;
    return <details key={id} className="peer" open={!d.approved}>
      <summary>
        <div><b>{d.label}{self?" · 本机":""}</b>
          <small>{d.platform || (desktop?"电脑":"手机")} {d.version && " · "+d.version}
            {host?.state==="online"?" · "+host.transport+" · "+host.latency+" ms":!online&&d.seen?" · "+new Date(d.seen).toLocaleString():""}</small>
        </div>
        <span className="remote-state" data-online={online}>{!d.approved?"待批准":online?"在线":"离线"}</span>
      </summary>
      <small>核对码 <code>{id.slice(0,12)}</code> · {desktop?d.sharing?"共享中":"未共享":"手机访问"}</small>
      {host?.catalog && <small>{host.catalog.workspaces.length} 个工作区 · {host.catalog.tasks.length} 个会话 · {host.catalog.tasks.filter(t=>t.live).length} 个运行中</small>}
      <div className="device-row">
        {host && <button onClick={()=>void act("retry",{id})}>重新连接</button>}
        <button onClick={()=>edit(editing===id?"":id)}>重命名</button>
        {host?.state==="online" && <button onClick={()=>void call<{name:string;installed:boolean;count:number}[]>("capabilities",{id})
          .then(list=>setCapabilities(prev=>({...prev,[id]:list}))).catch(e=>setError(message(e)))}>查看执行环境</button>}
        {!desktop && <select aria-label="手机权限" value={d.approved?d.role:""} onChange={e=>{
          if(confirm("确认核对码 "+id.slice(0,12)+"，授权此手机访问所有共享主机？"))void act("approve",{id,role:e.target.value});
        }}><option disabled value="">选择权限并批准</option><option value="read">只读</option>
          <option value="operate">操作与停止</option><option value="approve">操作与审批</option></select>}
        {!self && desktop && !d.approved && <button className="primary" onClick={()=>confirm("已核对 "+id.slice(0,12)+"？此电脑可完整操作所有共享主机并批准其他设备。") && act("approve",{id})}>批准电脑</button>}
        {!self && <button onClick={()=>confirm("从账号移除 "+d.label+"？已开始的任务会继续运行。") && act("revoke",{id})}>{d.approved?"撤销授权":"拒绝"}</button>}
      </div>
      {editing===id && <form className="device-row" onSubmit={e=>{
        e.preventDefault();void act("rename",{id,name:new FormData(e.currentTarget).get("name")});edit("");
      }}><input name="name" aria-label="设备名称" defaultValue={d.label} required maxLength={64}/><button>保存</button></form>}
      {host?.state==="online" && capabilities[id]?.map(h=><div className="device-row" key={h.name}><div>{h.name}</div><small>{h.installed?h.count+" 个模型":"不可用"}</small></div>)}
    </details>;
  };
  return <section className="settings-page settings-page-wide devices" data-testid="host-settings">
    <h2 className="settings-page-title">{title}</h2>
    <ErrorBox message={error||account?.error||null}/>{notice && <p role="status">{notice}</p>}
    <fieldset disabled={busy}>
    {account?.enrolling && <p role="status">正在登记这台设备，请留意系统钥匙串授权提示。</p>}
    {account?.locked && <div className="remote-group">
      <p>{account.unlocking?"正在等待系统钥匙串授权，本机工作台可继续使用。":"设备密钥尚未解锁，请允许 AgentFabric 访问钥匙串。"}</p>
      <button disabled={account.unlocking} onClick={()=>void act("unlock")}>重新解锁</button>
    </div>}
    {section!=="daemon" && account && prefs && !account.email && !account.locked && !account.enrolling && <form className="remote-form" onSubmit={e=>{
      e.preventDefault();const form=e.currentTarget;
      void act("login",{...Object.fromEntries(new FormData(form)),sharing:share});
      form.querySelector<HTMLInputElement>("[name=password]")!.value="";
    }}>
      <p>登录自托管账号后，可在自己的设备之间查看工作区和会话。</p>
      <label>服务地址<input name="origin" type="url" required placeholder="https://fabric.example.com"/></label>
      <label>本机名称<input name="label" maxLength={64} required defaultValue={prefs.label}/></label>
      <label>邮箱<input name="email" type="email" required autoComplete="username"/></label>
      <label>密码<input name="password" type="password" required autoComplete="current-password"/></label>
      <SharingSwitch checked={share} change={setShare}/>
      <button className="primary">登录并登记本机</button>
    </form>}
    {account?.email && !account.approved && <p>请在可信电脑的「我的设备」中批准本机。核对码 <code>{account.self?.slice(0,12)}</code></p>}
    {account?.email && section==="account" && <>
      <div className="remote-group"><div className="device-row">
        <div><strong>{account.email}</strong><small>{account.origin}</small><small>本机核对码 {account.self?.slice(0,12)}</small></div>
        <button onClick={()=>confirm("退出账号并移除本机授权？") && act("logout")}>退出账号</button>
      </div></div>
      {account.approved && <>
        <h3>个人资料</h3>
        <form className="device-row" onSubmit={e=>{e.preventDefault();void act("profile",Object.fromEntries(new FormData(e.currentTarget)));}}>
          <input name="avatar" aria-label="头像符号" placeholder="头像符号" maxLength={12} defaultValue={account.avatar}/>
          <input name="name" aria-label="昵称" required maxLength={64} defaultValue={account.nickname}/>
          <button>保存资料</button>
        </form>
        <details className="relay-options"><summary>修改密码</summary>
          <form className="remote-form" onSubmit={e=>{
            e.preventDefault();if(!confirm("修改后其他设备会退出，需要重新批准。"))return;
            void act("password",Object.fromEntries(new FormData(e.currentTarget)));e.currentTarget.reset();
          }}>
            <label>原密码<input name="password" type="password" autoComplete="current-password" required/></label>
            <label>新密码<input name="nextPassword" type="password" autoComplete="new-password" minLength={10} required/></label>
            <button>修改密码</button>
          </form>
        </details>
        <h3>最近的账号活动</h3>
        {account.audit?.slice(0,10).map((log,i)=><div key={i} className="device-row">
          <div>{actions[log.action]??log.action} · {peers.find(d=>d.id===log.actor)?.label??log.actor.slice(0,12)}</div>
          <small>{new Date(log.at).toLocaleString()}</small></div>)}
      </>}
    </>}
    {section==="devices" && account?.approved && <>
      <p className="settings-page-desc">在新设备登录同一账号，核对设备码后在这里批准。点击设备查看详情。</p>
      {["电脑","手机"].map((title,i)=>{
        const list=peers.filter(d=>(d.role==="desktop")===!i);
        return list.length>0 && <div key={title}><h3>{title}</h3><div className="remote-group">{list.map(render)}</div></div>;
      })}
    </>}
    {section==="remote" && <>
      {account?.approved && <>
        <p className="settings-page-desc">会话、文件和 Agent 执行都留在本机。</p>
        <div className="remote-group">
          <SharingSwitch checked={!!account.sharing} change={sharing=>void act("share",{sharing})} status={account.sharing?account.host:undefined}/>
          <div className="device-row"><div>自动选择连接方式<small>优先局域网和 Tailscale，直连不可达时使用 Relay。</small></div></div>
        </div>
      </>}
    </>}
    {section==="daemon" && <>
      {prefs?.daemon && <div className="remote-group">
        <div className="device-row"><div><strong>AgentFabric {prefs.daemon.version}</strong>
          <small>启动于 {new Date(prefs.daemon.startedAt).toLocaleString()} · {prefs.daemon.active} 个活动任务</small>
          <small>退出桌面客户端后，任务和远程连接继续运行。</small>
        </div><span className="remote-state" data-online="true">{prefs.daemon.draining?"等待任务结束":"运行中"}</span></div>
        <div className="device-row">
          <button type="button" onClick={()=>void call("daemon-logs").catch(e=>setError(message(e)))}>查看日志</button>
          {(["restart","stop"] as const).map(verb=>{
            const label=verb==="stop"?"停止服务":"重启服务";
            return <button type="button" key={verb} onClick={async()=>{
              if(!confirm(label+"将断开本机的远程连接。确认继续？"))return;
              try{await call("daemon-"+verb);}
              catch(e){setError(message(e).includes("daemon-busy")?"仍有任务，已暂停接收新任务。请等待结束后重试。":message(e));}
            }}>{label}</button>;
          })}
          {prefs.daemon.draining && <button type="button" onClick={()=>confirm("强制停止将中断所有活动任务，确认继续？") && void call("daemon-stop",{force:true}).catch(e=>setError(message(e)))}>强制停止</button>}
        </div>
      </div>}
      <div className="remote-group">{prefs && Object.entries(preferences).map(([key,title])=>
        <label className="remote-switch" key={key}><span>{title}</span><input type="checkbox" role="switch"
          checked={!!prefs.preferences[key]} onChange={e=>void act("preferences",{[key]:e.target.checked})}/></label>)}</div>
    </>}
    </fieldset>
  </section>;
}

type Activity = {
  items:{id:string;key:string;read:boolean;title:string;status:string;updatedAt:string}[];
  approvals:{title:string;description:string;sessionId:string;requestId:string;at:string;options:{optionId:string;kind:string}[]}[];
};
function ActivityCenter({close}:{close:()=>void}){
  const [sources,setSources]=useState<Peer[]>([]);
  useEffect(()=>{
    let active=true;
    void call<Peer[]>("list").then(rows=>{if(active)setSources(rows);});
    const off=localBridge!.onCatalogs(setSources);
    return ()=>{active=false;off();};
  },[]);
  return <Modal title="消息与审批" onClose={close}><div className="devices activity-list">
    <ActivityGroup id="local" label="本机" close={close}/>
    {sources.map(peer=>peer.state==="online"?<ActivityGroup key={peer.id} id={peer.id} label={peer.label} close={close}/>:
      <p key={peer.id}>{peer.label} · {describe(peer.state)}</p>)}
  </div></Modal>;
}

function ActivityGroup({id,label,close}:{id:string;label:string;close:()=>void}){
  const [data,set]=useState<Activity>();
  const [error,fail]=useState("");
  const [busy,lock]=useState(false);
  const request=(decision?:unknown)=>id!=="local"?call<Activity>("activity",{id,decision}):
    fetch("/api/device-activity",decision?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(decision)}:{}).then(async r=>{
      if(!r.ok)throw Error("activity-unavailable");return await r.json() as Activity;
    });
  useEffect(()=>{
    if(busy)return;
    let active=true;
    let timer:number;
    const load=async()=>{
      try{const result=await request();if(active)set(result);}
      catch(e){if(active)fail(message(e));}
      finally{if(active)timer=window.setTimeout(load,3000);}
    };
    void load();
    return ()=>{active=false;clearTimeout(timer);};
  },[id,busy]);
  async function update(decision:unknown){
    lock(true);fail("");
    try{set(await request(decision));}catch(e){fail(message(e));}finally{lock(false);}
  }
  const unread=data?.items.filter(t=>!t.read)??[];
  return <fieldset disabled={busy}>
    <div className="device-row"><strong>{label} · {unread.length} 未读</strong>
      <button disabled={!unread.length} onClick={()=>update({read:unread.map(t=>t.key)})}>全部已读</button></div>
    <ErrorBox message={error||null}/>
    {data?.approvals.map(a=><div className="remote-group" key={a.sessionId+a.requestId}>
      <p>等待审批 · {a.title}</p><small>{a.description}</small>
      <div className="device-row">{a.options.map(o=><button key={o.optionId}
        onClick={()=>update({sessionId:a.sessionId,requestId:a.requestId,at:a.at,optionId:o.optionId})}>
        {o.kind==="allow_once"?"允许一次":"拒绝"}</button>)}</div>
    </div>)}
    {data?.items.map(t=><button key={t.key} className="device-task" onClick={async()=>{
      try{
        if(!t.read)await request({read:[t.key]});
        if(id==="local")visitDevice("local","/tasks/"+encodeURIComponent(t.id));
        else await call("open",{id,task:t.id});
        close();
      }catch(e){fail(message(e));}
    }}><span>{t.read?"":"● "}{t.title}</span><small>{describe(t.status)} · {new Date(t.updatedAt).toLocaleDateString()}</small></button>)}
    {data && !data.items.length && !data.approvals.length && <small>暂无消息</small>}
  </fieldset>;
}

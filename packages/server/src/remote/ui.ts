import { phoneAccount } from "./phone-account.js";
export const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#192237"><meta name="apple-mobile-web-app-capable" content="yes">
<title>AgentFabric · 远程会话</title><style>
:root{color-scheme:light dark;--line:#8883;--muted:#746f67;--accent:#a84300}
@media(prefers-color-scheme:dark){:root{--muted:#bcb9b4;--accent:#ffad72}}
*{box-sizing:border-box}body{font:15px/1.55 system-ui;max-width:44rem;margin:auto;padding:16px;overflow-wrap:anywhere}
header,.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}header{justify-content:space-between}
h1{font-size:19px}h2{font-size:16px}section,form,details{margin:16px 0}
input,button,textarea,select,summary{font:inherit;padding:9px 12px;max-width:100%;border-radius:11px;border:1px solid var(--line);background:transparent;color:inherit}
button,summary{cursor:pointer}button:disabled{opacity:.45}textarea,input{display:block;width:100%;font-size:16px;margin:8px 0}
button[type=submit],summary{background:#192237;color:white}small,#notice{font-size:13px;color:var(--muted)}
#notice{min-height:20px}#status,#rights{color:var(--accent)}#list{max-height:29vh;overflow:auto}
#list button{width:100%;display:block;text-align:left;border:0;border-bottom:1px solid var(--line);border-radius:0}
#list small{display:block}#list .selected{border-left:3px solid var(--accent);background:var(--line)}
article{border:1px solid var(--line);border-radius:12px;padding:12px;margin:8px 0}
pre{font:14px/1.65 system-ui;white-space:pre-wrap;overflow-wrap:anywhere;max-height:44vh;overflow:auto;padding:12px;background:var(--line);border-radius:12px}
</style><script src="/app.js" defer></script></head><body>
<header><h1>AgentFabric</h1><select hidden id="hosts" aria-label="切换主机"></select><span id="rights"></span></header>
<p id="notice" role="status"></p>
<details id="accounts" open><summary>账号与设备</summary>
<small>仅使用可信的自建 Relay。手机消息与回复通过设备密钥加密。</small>
<p id="accountState"></p><form id="signin">
<input id="email" type="email" required placeholder="邮箱" autocomplete="username">
<input id="pass" type="password" required placeholder="密码" autocomplete="current-password">
<input id="phoneLabel" maxlength="64" required placeholder="设备名称" value="手机">
<button type="submit">登录并申请访问</button></form>
<button id="signout" hidden>退出账号</button></details>
<main id="console" hidden>
<div class="row"><button id="refresh">刷新</button></div>
<div id="pending" hidden><p>有一条消息待确认，未自动重发。</p><button id="check">核对回执</button> <button id="clear">清除待确认状态</button></div>
<section id="approvals"></section><section id="board"></section>
<details id="create" hidden><summary>＋ 新会话</summary>
<form id="start"><div class="row"><select id="workspace" aria-label="工作区" required></select><select id="runtime" aria-label="Harness" required></select></div>
<textarea id="prompt" placeholder="发消息给主机…" maxlength="12000" required></textarea><button type="submit">发送</button></form></details>
<h2>工作区与会话</h2><select id="filterProject" aria-label="筛选工作区"></select><div id="list"></div>
<section id="detail" hidden><h2 id="title"></h2><select id="runs" aria-label="选择运行"></select>
<div class="row"><p id="status"></p><button id="stop" hidden>停止运行</button></div>
<pre id="output" tabindex="0"></pre>
<form id="continue" hidden><textarea id="followup" placeholder="在主机原会话中继续…" maxlength="12000" required></textarea>
<button type="submit">继续会话</button></form></section></main></body></html>`;

export const script = String.raw`
"use strict";
if("serviceWorker" in navigator) navigator.serviceWorker.register("/worker.js").catch(e=>console.warn(e));
const el = id => document.getElementById(id);
const slot = "fabric.hosts.account1";
const profiles = JSON.parse(localStorage.getItem(slot) || "[]");
let host = profiles.find(p=>p.route === localStorage.getItem("fabric.selected")) || profiles[0];
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2,"0")).join("");
const note = text => el("notice").textContent = text;
const pendingKey = () => "fabric.receipt." + host.route;
const pending = () => localStorage.getItem(pendingKey());
let taskId="",runId="",cursor=0,latest="",online=false,busy=false,generation=0,reading=false,operate=false,draftBase="";
const active = s => ["pending","starting","running"].includes(s);
const labels = {running:"运行中",pending:"等待中",starting:"启动中",failed:"失败",completed:"已完成",cancelled:"已取消",needs_attention:"待处理",stopped:"进程已停止",awaiting_review:"待检查"};
function node(tag,text) {
  const item = document.createElement(tag);
  item.textContent=text;
  return item;
}
function button(text,fn) {
  const item=node("button",text);
  item.onclick=guard(fn);
  return item;
}
function showError(e) {
  note((e.code || "network-error") + " · " + e.message);
  if (e.code === "device-denied") {
    el("console").hidden=true;
    el("output").textContent="";
    el("list").replaceChildren();
    el("approvals").replaceChildren();
    el("board").replaceChildren();
  }
}
function guard(fn) {
  return event => { event?.preventDefault(); Promise.resolve().then(fn).catch(showError); };
}
async function rpc(op,args={},endpoint=host) {
  const result=await phoneRpc(endpoint,op,args,async sealed=>{
    const response=await fetch("/rpc",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify(sealed),signal:AbortSignal.timeout(20000)});
    return response.json();
  });
  if (!result.ok) throw Object.assign(new Error(result.message),{code:result.code});
  return result.data;
}
function select(id,rows,wanted) {
  const box=el(id),old=wanted ?? box.value;
  box.replaceChildren(...rows.map(x=>new Option(x.name,x.id)));
  if (rows.some(x=>x.id===old)) box.value=old;
}
function choose(route) {
  localStorage.setItem(slot,JSON.stringify(profiles));
  localStorage.setItem("fabric.selected",route);
  location.reload();
}
${phoneAccount}
const phoneSlot="fabric.account.v1";
let phone=JSON.parse(localStorage.getItem(phoneSlot)||"null"), syncing=false;
let events,reconnect,failures=0,needsSync=false,refreshTimer;
function scheduleRefresh() {
  if (!host || document.hidden || refreshTimer) return;
  refreshTimer=setTimeout(()=>{
    refreshTimer=undefined;
    if (busy || reading) scheduleRefresh();
    else void refresh();
  },300);
}
function listen(ticket) {
  if (!ticket || events || document.hidden) return;
  clearTimeout(reconnect);
  const ws=events=new WebSocket(location.origin.replace(/^http/,"ws")+"/v1/events",["fabric-v1","ticket."+ticket]);
  ws.onopen=()=>{failures=0;scheduleRefresh();};
  ws.onmessage=event=>{
    if(events!==ws) return;
    if(event.data==="catalog") scheduleRefresh();
    if(event.data==="changed") {
      if(syncing) needsSync=true;
      else syncPhone();
    }
  };
  ws.onclose=event=>{
    if(events!==ws) return;
    events=undefined;
    if (phone && !document.hidden)
      reconnect=setTimeout(syncPhone,event.code===4003?0:Math.min(15000,500*2**Math.min(failures++,5)));
  };
}
function forget(profile) {
  localStorage.removeItem(indexSlot(profile));
  localStorage.removeItem("fabric.receipt."+profile.route);
}
function clearPhone() {
  ++generation;
  profiles.forEach(forget);
  clearTimeout(reconnect);
  events?.close();
  events=undefined;
  phone=null;
  localStorage.removeItem(phoneSlot);
  for(let i=profiles.length-1;i>=0;i--) if(profiles[i].account) profiles.splice(i,1);
  choose(profiles[0]?.route||"");
}
async function accountRequest(action,password) {
  if(syncing || !phone) return;
  syncing=true;
  try {
    const res=await fetch("/v1/auth/"+(action==="sync"?"refresh":action),{method:"POST",redirect:"error",headers:{"content-type":"application/json"},
      body:JSON.stringify(await phoneRequest(phone,action,password)),signal:AbortSignal.timeout(8000)});
    const data=await res.json();
    if(!res.ok) {
      if(data.code==="device-not-enrolled" && action==="sync") return clearPhone();
      throw Error(data.code||"账号服务不可用");
    }
    if(action==="logout") return clearPhone();
    localStorage.setItem(phoneSlot,JSON.stringify(phone));
    el("signin").hidden=true;
    el("signout").hidden=false;
    el("accountState").textContent=phone.email+" · "+phone.identity.id.slice(0,12)+(data.approved?" · 已批准":" · 请在可信电脑核对并批准此设备");
    listen(data.ticket);
    const visible=data.devices.filter(d=>d.approved&&d.sharing&&d.role==="desktop");
    const next=await Promise.all(visible.map(d=>phoneRoute(phone,d,location.origin)));
    const combined=profiles.filter(p=>!p.account).concat(next);
    if(JSON.stringify(combined)!==JSON.stringify(profiles)) {
      for(const p of profiles) if(!combined.some(x=>x.route===p.route && x.deviceId===p.deviceId)) forget(p);
      profiles.splice(0,profiles.length,...combined);
      localStorage.setItem(slot,JSON.stringify(profiles));
      if(!host || !profiles.some(p=>p.route===host.route && p.deviceId===host.deviceId)) {++generation;return choose(profiles[0]?.route||"");}
      select("hosts",profiles.map(p=>({id:p.route,name:p.label})),host.route);
    }
  } finally {syncing=false;if(needsSync){needsSync=false;queueMicrotask(syncPhone);}}
}
el("signin").onsubmit=guard(async()=>{
  if(syncing || localStorage.getItem(phoneSlot)) return;
  const password=el("pass").value;
  el("pass").value="";
  phone=await newPhone(el("email").value,el("phoneLabel").value);
  try {await accountRequest("login",password);} catch(e){phone=null;throw e;}
});
el("signout").onclick=guard(()=>accountRequest("logout"));
const syncPhone=guard(()=>{if(phone&&!document.hidden)return accountRequest("sync");});
if(phone) syncPhone();
setInterval(syncPhone,15000);
document.addEventListener("visibilitychange",()=>{
  if(document.hidden) {
    events?.close();
    events=undefined;
  } else {syncPhone();scheduleRefresh();}
});
el("hosts").onchange=()=>choose(el("hosts").value);
function disableWrites() {
  el("pending").hidden=!pending();
  for (const b of document.querySelectorAll("#console form button,#board button,#approvals button,#stop"))
    b.disabled=!online || !operate || busy || (!!pending() && b.type==="submit" && !!b.form);
}
function changeRun(id) {
  if (id===runId) return;
  runId=id;cursor=0;el("output").textContent="";el("status").textContent="";
}
function cards(data) {
  el("approvals").replaceChildren();
  for (const p of data.approvals) {
    const item=node("article","");
    item.append(node("b","等待审批 · "+p.title),node("p",p.request.title),node("p",p.agent+" · "+p.workspaceId));
    for (const o of p.request.options.filter(o=>["allow_once","reject_once"].includes(o.kind)))
      item.append(button(o.name,()=>control("decide",{sessionId:p.sessionId,requestId:p.request.requestId,optionId:o.optionId,at:p.request.at},p.request.title+" · "+o.name)));
    el("approvals").append(item);
  }
  el("board").replaceChildren();
  for (const s of data.sessions) {
    const item=node("article","");
    item.append(node("b",s.title),node("p","看板 · "+s.agent+" · "+(labels[s.status] || s.status)));
    const act=(action,label)=>item.append(button(label,()=>control("control",{sessionId:s.sessionId,action},label+" · "+s.title)));
    if (operate && s.canPause) act("pause","暂停空闲会话");
    if (operate && s.canResume) act("resume","恢复会话");
    if (operate && s.live && !s.canPause) act("stop","停止会话");
    el("board").append(item);
  }
}
let snapshot,expiry;
function renderOffline(){
  const filter=el("filterProject");
  if(!snapshot || Date.now()>=snapshot.at+86400000) {
    snapshot=null;
    el("rights").textContent="离线只读";
    localStorage.removeItem(indexSlot(host));
    filter.replaceChildren();
    el("list").textContent="暂无有效的离线目录";
    return;
  }
  select("filterProject",[{id:"",name:"全部工作区"},...snapshot.workspaces]);
  const rows=snapshot.tasks.filter(t=>!filter.value || filter.value===t.workspaceId);
  el("list").replaceChildren(...rows.map(t=>{
    const row=node("article",t.title);
    row.append(node("small",(labels[t.status]||t.status)+" · "+(snapshot.workspaces.find(w=>w.id===t.workspaceId)?.name||"")));
    return row;
  }));
  el("rights").textContent="离线只读 · "+new Date(snapshot.at).toLocaleString();
  clearTimeout(expiry);
  expiry=setTimeout(renderOffline,Math.max(0,snapshot.at+86400000-Date.now()));
}
async function offline(n) {
  operate=false;
  el("detail").hidden=el("create").hidden=true;
  changeRun("");
  el("approvals").replaceChildren();
  el("board").replaceChildren();
  el("rights").textContent="离线只读";
  const cached=localStorage.getItem(indexSlot(host));
  let value=null;
  try { if(cached) value=await openIndex(host,cached,Date.now()); }
  catch {note("离线目录校验失败，联网后重新同步");}
  if(n!==generation) return;
  snapshot=value;
  renderOffline();
}
async function refresh(wanted,wantedRun) {
  if (!host || busy || document.hidden || (reading && !wanted) || el("console").hidden) return;
  const n=++generation;
  reading=true;
  try {
    const data=await rpc("catalog");
    while(data.next && n===generation) {
      const page=await rpc("catalog",{offset:data.next});
      data.tasks.push(...page.tasks);
      data.sessions.push(...page.sessions);
      data.next=page.next;
    }
    if (n!==generation) return;
    clearTimeout(expiry);
    snapshot=null;
    let cacheError=false;
    try {
      const sealed=await sealIndex(host,data,Date.now());
      if(n!==generation) return;
      localStorage.setItem(indexSlot(host),sealed);
    } catch {cacheError=true;}
    if(n!==generation) return;
    operate=data.role==="operate";
    el("rights").textContent=operate?"可操作":"只读";
    el("create").hidden=!operate || !data.harnesses.length;
    select("workspace",data.workspaces);
    select("runtime",data.harnesses);
    cards(data);
    select("filterProject",[{id:"",name:"全部工作区"},...data.workspaces],wanted?"":undefined);
    if (el("filterProject").value) data.tasks=data.tasks.filter(t=>t.workspaceId===el("filterProject").value);
    const previous=taskId;
    taskId=wanted || taskId;
    if (!data.tasks.some(t=>t.id===taskId)) taskId=data.tasks[0]?.id || "";
    if (previous!==taskId) {changeRun("");latest="";el("followup").value="";draftBase="";}
    el("list").replaceChildren(...data.tasks.map(t=>{
      const b=button(t.title,()=>{
        if (el("followup").value && t.id!==taskId && !confirm("切换会话将清除当前草稿，继续？")) return;
        return refresh(t.id);
      });
      if (t.id===taskId) b.className="selected";
      b.append(node("small",(labels[t.latest.status] || t.latest.status)+" · "+t.latest.harness+" · "+(data.workspaces.find(w=>w.id===t.workspaceId)?.name || "")));
      return b;
    }));
    if (!taskId) el("list").textContent="暂无已授权的会话";
    el("detail").hidden=!taskId;
    if (taskId) {
      const task=await rpc("task",{taskId});
      while(task.next && n===generation) {
        const page=await rpc("task",{taskId,offset:task.next});
        task.runs.unshift(...page.runs);
        task.next=page.next;
      }
      if (n!==generation) return;
      el("title").textContent=task.title;
      const followLatest=!runId || runId===latest;
      latest=task.runs.at(-1).id;
      select("runs",[...task.runs].reverse().map(r=>({id:r.id,name:new Date(r.createdAt).toLocaleString()+" · "+r.harness})),wantedRun || (followLatest?latest:runId));
      changeRun(el("runs").value);
      el("continue").hidden=!operate || runId!==latest;
      el("continue").querySelector("button").hidden=!task.canContinue;
      for (let page=0;page<6;page++) {
        const result=await rpc("events",{runId,after:cursor});
        if (n!==generation) return;
        const out=el("output");
        const extra=result.events.map(e=>(e.role || e.type)+": "+e.text).join("\n");
        if (extra) out.textContent=(out.textContent+extra+"\n").slice(-130000);
        cursor=result.cursor;
        el("status").textContent=result.run.status;
        el("stop").hidden=!operate || !active(result.run.status);
        if (!result.more) break;
      }
    }
    online=true;
    note("已同步 · "+new Date().toLocaleTimeString()+(cacheError?" · 离线目录保存失败":""));
  } catch(e) {
    if (n!==generation) return;
    online=false;
    if(["device-denied","scope-denied"].includes(e.code)) forget(host);
    showError(e);
    await offline(n);
  } finally {if (n===generation) {reading=false;disableWrites();}}
}
el("filterProject").onchange=()=>{
  if(!online && snapshot) return renderOffline();
  if (el("followup").value && !confirm("切换工作区可能清除当前草稿，继续？")) {el("filterProject").value="";return;}
  void refresh();
};
el("followup").oninput=()=>{if (!draftBase || !el("followup").value) draftBase=latest;};
el("runs").onchange=()=>refresh(taskId,el("runs").value);
el("refresh").onclick=()=>refresh(taskId);
async function control(op,args,text) {
  if (!operate || busy || !online || !confirm(host.label+" · "+text+"？")) return;
  busy=true;generation++;reading=false;disableWrites();
  try {await rpc(op,args);} finally {busy=false;await refresh();}
}
el("stop").onclick=guard(()=>control("cancel",{runId},"停止本次执行，保留已修改的文件"));
async function send(op,args,field) {
  if (busy || !online || !operate || pending()) return;
  if (op==="continue" && draftBase && draftBase!==latest) {
    draftBase=latest;
    throw Error("另一端已更新会话，请核对最新消息再发送。");
  }
  const requestId=randomKey();
  localStorage.setItem(pendingKey(),requestId);
  busy=true;generation++;reading=false;disableWrites();
  el(field).disabled=true;
  try {
    const run=await rpc(op,{...args,requestId,prompt:el(field).value});
    localStorage.removeItem(pendingKey());el(field).value="";draftBase="";
    busy=false;await refresh(run.taskId,run.id);
  } catch(e) {
    if (["bad-request","scope-denied","not-found","resume-unavailable","task-busy","task-state-invalid"].includes(e.code))
      localStorage.removeItem(pendingKey());
    throw e;
  } finally {busy=false;el(field).disabled=false;disableWrites();}
}
el("check").onclick=guard(async()=>{
  const run=await rpc("receipt",{requestId:pending()});
  localStorage.removeItem(pendingKey());await refresh(run.taskId,run.id);
});
el("clear").onclick=()=>{if(confirm("请先在主机核对。再次发送可能导致重复执行。")){localStorage.removeItem(pendingKey());disableWrites();}};
el("start").onsubmit=guard(()=>send("start",{workspaceId:el("workspace").value,harness:el("runtime").value},"prompt"));
el("continue").onsubmit=guard(()=>send("continue",{taskId,expectedRunId:latest},"followup"));
if (host) {
  el("accounts").open=false;
  el("console").hidden=false;el("hosts").hidden=false;
  select("hosts",profiles.map(p=>({id:p.route,name:p.label})),host.route);
  disableWrites();void refresh();
  setInterval(()=>refresh(),30000);
  setInterval(()=>{if(!events || !online || active(el("status").textContent)) scheduleRefresh();},4000);
}
`;

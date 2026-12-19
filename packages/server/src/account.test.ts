import { WebSocket } from "ws";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { phoneAccount } from "./remote/phone-account.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as http } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer,deviceRouter } from "./app.js";
import { accountClient } from "./remote/account-client.js";
import { provisionAccount } from "./remote/account-directory.js";
import { deviceRequest, watchDesktopCatalog, type HostCatalog } from "./remote/catalog.js";
import { openDesktopProxy, probeDesktop, type DesktopProfile } from "./remote/device-client.js";
import { key } from "./remote/device-wire.js";
import { createRemoteRelay } from "./remote/relay.js";
import { digest } from "./remote/wire.js";

test("account login, bidirectional remote catalogs, mobile control, workspace creation and revocation", {timeout:30000}, async t=>{
  const fx=makeFixtures();
  const restore=useBins(fx,{ PI_CODING_AGENT_DIR:join(fx.dir,"pi"),FAKE_PI_SLEEP_MS:"200" });
  t.after(async()=>{restore();await rm(fx.dir,{recursive:true,force:true});});
  const dir=await mkdtemp(join(tmpdir(),"account-"));
  const file=join(dir,"directory");
  const email="owner@example.test",password=key();
  await provisionAccount(file,email,password);
  assert.ok(!(await readFile(file,"utf8")).includes(password));
  const reserve=http().listen(0,"127.0.0.1");
  await once(reserve,"listening");
  const port=(reserve.address() as AddressInfo).port;
  await new Promise<void>(resolve=>reserve.close(()=>resolve()));
  const origin="http://127.0.0.1:"+port;
  const relay=createRemoteRelay({publicOrigin:origin,hostKeySha256:digest(key()),accountFile:file});
  relay.server.listen(port,"127.0.0.1");
  await once(relay.server,"listening");
  await writeFile(join(dir,"index.html"),"test");
  const controls=new AbortController();
  const clean:Array<()=>void>=[];
  t.after(async()=>{
    controls.abort();
    for(const close of clean.reverse()) close();
    relay.disconnectHost();
    relay.server.closeAllConnections();
    relay.server.close();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const make=async(label:string)=>{
    const dataDir=join(dir,label);
    const router=deviceRouter();
    const host=await createServer({dataDir,port:0,staticDir:dir,router});
    let profiles:DesktopProfile[]=[];
    const client=accountClient(dataDir,(host.server!.address() as AddressInfo).port,host.summary,
      {encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},rows=>{router.update(rows);profiles=rows;},host.accountMobile);
    clean.push(()=>{client.close();host.shutdown();host.server!.closeAllConnections();host.server!.close();});
    return {router,client,base:"http://127.0.0.1:"+(host.server!.address() as AddressInfo).port,get profiles(){return profiles;},
      edit:(action:string,args:Record<string,string>)=>client.command("account-"+action,{origin,email,label,password,id:"",sharing:true,...args}),
      login:(sharing=true)=>client.command("account-login",{origin,email,label,password,id:"",sharing}),
      cmd:(action:string,id="",pw=password)=>client.command("account-"+action,{origin,email,label,password:pw,id,sharing:true})};
  };
  const mini=await make("mini"),air=await make("air"),idle=await make("idle");
  await assert.rejects(air.cmd("login","","wrong"),/login-denied/);
  const miniLogin=await mini.login();
  assert.equal(miniLogin.email,email);
  assert.ok(!("approved" in miniLogin) && !("audit" in miniLogin));
  const airLogin=await air.login();
  assert.ok(airLogin.self);
  assert.equal(airLogin.devices?.find(d=>d.id===airLogin.self)?.sharing,true);
  const idleLogin=await idle.login(false);
  assert.equal(idleLogin.sharing,false);
  assert.equal((await idle.cmd("status")).host,undefined,"a device with local control off does not host");
  await air.cmd("sync");
  const directory=await air.cmd("status");
  assert.equal(directory.devices?.find(d=>d.id===idleLogin.self)?.sharing,false);
  assert.equal(directory.devices?.find(d=>d.id===idleLogin.self)?.kind,"desktop");
  for(let i=0;i<40&&!air.profiles.length;i++) await delay(50);
  assert.equal(air.profiles.length,1,"same-account shared host is usable without approval");
  await mini.cmd("sync");
  assert.equal(air.profiles[0].label,"mini");
  assert.equal(mini.profiles[0].label,"air");
  const until=async(fn:()=>boolean)=>{for(let i=0;i<120&&!fn();i++) await delay(50);assert.ok(fn());};
  for(const client of [mini,air]) {
    for(let i=0;i<60 && (await client.cmd("status")).host!=="online";i++) await delay(50);
    assert.equal((await client.cmd("status")).host,"online");
    assert.deepEqual(await probeDesktop(client.profiles[0]),{tasks:[],active:0});
  }
  const remote=air.profiles[0];
  // Offline startup must not restore a runnable transport or expose a device key.
  const cold=join(dir,"cold");
  await mkdir(join(cold,"control-v1"),{recursive:true});
  await writeFile(join(cold,"control-v1/session"),await readFile(join(dir,"air/control-v1/session")));
  let coldRows:unknown;
  const restarted=accountClient(cold,0,()=>({}),{encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    (live,_,cached)=>{coldRows={live,cached};});
  try{
    await until(()=>!!coldRows);
    assert.deepEqual(coldRows,{live:[],cached:[{deviceId:remote.deviceId,label:"mini"}]});
  } finally {restarted.close();}
  const base=air.base+"/api/device-proxy/"+remote.deviceId;
  const desktopHeaders={"x-fabric-desktop":air.router.secret,"content-type":"application/json"};
  assert.equal((await fetch(base+"/api/sync/status")).status,403);
  assert.equal((await fetch(base+"/api/system/drain",{method:"POST",headers:desktopHeaders})).status,403);
  const initial=await fetch(base+"/api/sync/snapshot",{headers:desktopHeaders});
  assert.equal(initial.status,200);
  assert.equal(initial.headers.get("set-cookie"),null);
  assert.deepEqual((await initial.json()).workspaces,[]);
  const snapshots:HostCatalog[]=[];
  const watch=watchDesktopCatalog(remote,controls.signal,c=>snapshots.push(c)).catch(e=>e);
  await until(()=>snapshots.length>0);
  const proxy=await openDesktopProxy(remote);
  clean.push(proxy.close);
  const extra={[proxy.header]:proxy.windowKey};
  const page=await fetch(proxy.origin,{headers:extra});
  const cookie=page.headers.get("set-cookie")!.split(";")[0];
  await page.text();
  const start=performance.now();
  const response=await fetch(base+"/api/workspaces",{method:"POST",headers:desktopHeaders,
    body:JSON.stringify({name:"mini-workspace",type:"local",path:join(dir,"project")})});
  assert.equal(response.status,201);
  const row=await response.json();
  await until(()=>snapshots.at(-1)?.workspaces[0]?.id===row.id);
  t.diagnostic("loopback relay workspace visible after "+Math.round(performance.now()-start)+" ms");
  assert.ok((await readFile(join(dir,"mini/db.json"),"utf8")).includes(row.id));
  assert.ok(!(await readFile(join(dir,"air/db.json"),"utf8")).includes(row.id));
  assert.ok(!(await readFile(file,"utf8")).includes("mini-workspace"));
  const requestId=digest(remote.deviceKey)+"."+crypto.randomUUID();
  const input={prompt:"Report the project",workspaceId:row.id,harness:"pi",harnessModel:"local/pi-fixture-model"};
  const post=async(path:string,body:unknown,request=requestId)=>{
    const res=await fetch(proxy.origin+path,{method:"POST",headers:{...extra,cookie,"content-type":"application/json","x-fabric-request":request},
      body:JSON.stringify(body)});
    return await res.json();
  };
  const catalog=await (await fetch(proxy.origin+"/api/combinations",{headers:{...extra,cookie}})).json();
  const pi=catalog.find((item:{id:string})=>item.id==="pi");
  const pref=async(action:string,version=pi.version)=>fetch(proxy.origin+"/api/combination-preferences",{
    method:"PUT",headers:{...extra,cookie,"content-type":"application/json"},
    body:JSON.stringify({action,harness:"pi",model:"",version,ignored:"not-a-preference"})});
  assert.equal((await pref("prefer","stale")).ok,false);
  await Promise.all([pref("favorite"),pref("favorite"),pref("prefer")]);
  const preset={harness:"pi",model:""};
  assert.deepEqual(JSON.parse(await readFile(join(dir,"mini/combination-preferences.json"),"utf8")),
    {favorites:[preset],preferred:preset});
  assert.deepEqual(await (await pref("unset")).json(),{favorites:[preset],preferred:null});
  assert.deepEqual(await (await pref("remove")).json(),{favorites:[],preferred:null});
  const run=await (await fetch(base+"/api/runs",{method:"POST",headers:{...desktopHeaders,"x-fabric-request":requestId},
    body:JSON.stringify(input)})).json();
  assert.ok(run.task,JSON.stringify(run));
  assert.equal((await post("/api/runs",input)).run.id,run.run.id);
  assert.equal((await post("/api/runs",{...input,prompt:"Another message"})).code,"request-conflict");
  const receipt=await (await fetch(proxy.origin+"/api/message-receipts/"+requestId,{headers:{...extra,cookie}})).json();
  assert.equal(receipt.run.id,run.run.id);
  await until(()=>snapshots.at(-1)?.tasks.some(t=>t.id===run.task.id && t.status==="completed")===true);
  assert.ok(!(await readFile(join(dir,"air/db.json"),"utf8")).includes(run.task.id));
  const activity=await deviceRequest(remote,"activity") as {items:{key:string;read:boolean}[]};
  assert.ok(activity.items.length);
  await deviceRequest(remote,"activity",{read:[activity.items[0].key]});
  assert.equal((await deviceRequest(remote,"activity") as typeof activity).items[0].read,true);
  const turn={prompt:"Continue",harness:"pi",fromRunId:run.run.id};
  const beforeTurn=snapshots.length;
  const replies=await Promise.all([1,2].map(()=>post("/api/tasks/"+run.task.id+"/continue",turn,digest(remote.deviceKey)+"."+crypto.randomUUID())));
  assert.equal(replies.filter(r=>r.run).length,1,JSON.stringify(replies));
  assert.ok(replies.some(r=>["task-busy","task-state-invalid"].includes(r.code)));
  await until(()=>snapshots.length>beforeTurn && snapshots.at(-1)?.tasks.some(t=>t.id===run.task.id&&!t.live&&t.status==="completed")===true);
  const {newPhone,phoneRequest,phoneRoute,phoneRpc}=Function(phoneAccount+";return {newPhone,phoneRequest,phoneRoute,phoneRpc}")();
  const phone=await newPhone(email,"Phone");
  const send=async (path:string,body:unknown)=> (await fetch(origin+path,{method:"POST",headers:{"content-type":"application/json",origin},body:JSON.stringify(body)})).json();
  const login=await phoneRequest(phone,"login",password);
  const phoneLogin=await send("/v1/auth/login",login);
  assert.ok(!("approved" in phoneLogin));
  assert.equal(phoneLogin.devices?.find((d:{id:string})=>d.id===phone.identity.id)?.kind,"mobile");
  assert.equal((await send("/v1/auth/login",login)).code,"login-denied");
  const phoneDirectory=await send("/v1/auth/refresh",await phoneRequest(phone,"sync"));
  const endpoint=origin.replace(/^http/,"ws")+"/v1/events";
  const subscribe=(browserOrigin:string)=>new WebSocket(endpoint,["fabric-v1","ticket."+phoneDirectory.ticket],{origin:browserOrigin});
  await once(subscribe("https://wrong.example"),"error");
  const events=subscribe(origin);
  clean.push(()=>events.terminate());
  assert.equal(String((await once(events,"message"))[0]),"changed");
  assert.equal(events.protocol,"fabric-v1");
  await once(subscribe(origin),"error");
  const mobile=await phoneRoute(phone,phoneDirectory.devices.find((d:{label:string})=>d.label==="mini"),origin);
  for(let i=0;i<40;i++) {
    const result=await phoneRpc(mobile,"catalog",{},async(body:unknown)=>{
      assert.ok(!JSON.stringify(body).includes(mobile.deviceKey));
      const result=await send("/rpc",body);
      assert.ok(!JSON.stringify(result).includes("mini-workspace"));
      if(result.ok) assert.equal((await send("/rpc",body)).code,"device-denied");
      return result;
    });
    if(result.ok){assert.equal(result.data.workspaces[0].id,row.id);break;}
    assert.equal(result.code,"host-offline");
    await delay(50);
  }
  const phoneRun=await phoneRpc(mobile,"start",{workspaceId:row.id,harness:"pi",prompt:"Phone dispatch",requestId:digest(mobile.deviceKey)+"_phone_start"},(body:unknown)=>send("/rpc",body));
  assert.ok(phoneRun.ok,JSON.stringify(phoneRun));
  await assert.rejects(probeDesktop({...remote,deviceKey:mobile.deviceKey}),/device-denied/);
  const hint=once(events,"message",{signal:AbortSignal.timeout(3000)});
  const created=await fetch(proxy.origin+"/api/workspaces",{method:"POST",headers:{...extra,cookie,"content-type":"application/json"},
    body:JSON.stringify({name:"private-project",type:"local",path:join(dir,"other-project")})});
  assert.equal(created.status,201);
  assert.equal(String((await hint)[0]),"catalog");
  const closed=once(events,"close");
  await mini.cmd("revoke",phone.identity.id);
  assert.equal((await closed)[0],4003);
  await mini.cmd("revoke",airLogin.self);
  await assert.rejects(air.cmd("sync"),/device-not-enrolled|login-required/);
  assert.equal(air.profiles.length,0);
  await assert.rejects(probeDesktop(remote),/device-denied/);
  assert.equal((await fetch(base+"/api/workspaces",{headers:desktopHeaders})).status,403);
  await watch;
  assert.equal((await send("/account/v1",login)).code,"not-found");
  const profile=await mini.edit("profile",{name:"Owner",avatar:"🧑"});
  assert.equal(profile.nickname,"Owner");
  const renamed=await mini.edit("rename",{name:"Studio",id:profile.self!});
  assert.equal(renamed.devices?.[0].label,"Studio");
  await assert.rejects(mini.edit("password",{password:"bad",nextPassword:key()}),/login-denied/);
  const updated=key();
  const changed=await mini.edit("password",{nextPassword:updated});
  assert.deepEqual(changed.devices?.map(d=>d.id),[profile.self],"changing the password removes every other device");
  assert.ok(!("audit" in (await mini.cmd("status"))));
  await assert.rejects(idle.cmd("sync"),/device-not-enrolled|login-required/);
  await mini.cmd("logout");
  const relogin=await mini.cmd("login","",updated);
  assert.equal(relogin.self,profile.self,"re-login uses the same device identity");
  assert.equal(relogin.nickname,"Owner");
  assert.equal((await readFile(file)).subarray(0,15).toString(),"SQLite format 3");
});

test("locked vault leaves status available and retry does not overwrite the session",async t=>{
  const root=await mkdtemp(join(tmpdir(),"fabric-vault-"));
  const file=join(root,"control-v1","session");
  await mkdir(join(root,"control-v1"));
  const encrypted=JSON.stringify(Buffer.from("opaque").toString("base64"));
  await writeFile(file,encrypted);
  let attempts=0;
  let reject!: (reason:Error)=>void;
  const blocked=new Promise<string>((_,fail)=>{reject=fail;});
  const client=accountClient(root,0,()=>({}),{
    encryptString:()=>{throw Error("unexpected write");},
    decryptString:()=>{attempts++;return blocked;}
  },()=>{});
  t.after(async()=>{client.close();await rm(root,{recursive:true,force:true});});
  const args={origin:"",email:"",password:"",label:"",sharing:false,id:""};
  const status=()=>client.command("account-status",args);
  assert.equal((await status()).unlocking,true);
  await assert.rejects(client.command("account-login",args),/keychain-unavailable/);
  reject(Error("denied"));
  await delay(0);
  assert.equal((await status()).locked,true);
  assert.equal((await client.command("account-unlock",args)).error,"keychain-unavailable");
  assert.equal(attempts,2);
  assert.equal(await readFile(file,"utf8"),encrypted);
});

test("phone offline index is scoped, bounded and omits session contents",async()=>{
  const {sealIndex,openIndex}=Function(phoneAccount+";return {sealIndex,openIndex}")();
  const host={deviceKey:key(),deviceId:key(),route:key()};
  const workspaces=[{id:"one",name:"project"}];
  const tasks=[{id:"task",title:"private title",workspaceId:"one",latest:{status:"completed",output:"body"},prompt:"secret"}];
  const sealed=await sealIndex(host,{workspaces,tasks,approvals:["request"]},100);
  assert.ok(!sealed.includes("private title"));
  assert.deepEqual(await openIndex(host,sealed,101),{at:100,workspaces,tasks:[{id:"task",title:"private title",workspaceId:"one",status:"completed"}]});
  assert.equal(await openIndex(host,sealed,86400100),null);
  await assert.rejects(openIndex({...host,route:key()},sealed,101));
});

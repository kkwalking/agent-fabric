import {directEndpoints} from "./account-direct.js";
import {dial} from "./device-wire.js";
import { makeRemoteGateway, type MobileMembers } from "./gateway.js";
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, sign } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { deviceId, type DirectoryRequest, type Role, type DirectoryReply, type DeviceInfo } from "./account-directory.js";
import { type DesktopProfile } from "./device-client.js";
import { connectDesktopHost } from "./device-host.js";
import { key, relayOrigin, isKey } from "./device-wire.js";
import { configureHost, fingerprint, hostConfig, publish } from "./registry.js";
import { digest } from "./wire.js";

interface Vault { encryptString(value:string):Promise<Buffer>|Buffer; decryptString(bytes:Buffer):Promise<string>|string }
type OfflineHost={deviceId:string;label:string};
interface State {offline?:OfflineHost[];email:string; origin:string; signing:string; exchange:string; sharing:boolean}
type Args={avatar?:string;name?:string;nextPassword?:string;role?:Role;origin:string; email:string; password:string; label:string; sharing:boolean; id:string};
const publicPem=(privatePem:string)=>createPublicKey(privatePem).export({type:"spki",format:"pem"}).toString();
const privatePem=(key:ReturnType<typeof createPrivateKey>)=>key.export({type:"pkcs8",format:"pem"}).toString();
function mutualKey(state:State, peer:DeviceInfo, target:string) {
  const shared=diffieHellman({privateKey:createPrivateKey(state.exchange),publicKey:createPublicKey(peer.exchange)});
  return Buffer.from(hkdfSync("sha256",shared,state.origin+"|"+state.email,"fabric/"+(peer.role==="desktop"?"desktop":"mobile")+"/"+target,32)).toString("hex");
}

export function accountClient(root:string,port:number,summary:()=>unknown,vault:Vault,
    update:(profiles:DesktopProfile[],erase?:boolean,offline?:OfflineHost[])=>void,
    mobile?:{subscribe:(notify:()=>void)=>()=>void;services:Parameters<typeof makeRemoteGateway>[1];workspaces:()=>string[];harnesses:()=>string[]}) {
  const dir=join(root,"control-v1");
  const file=join(dir,"session");
  let state:State|undefined;
  let directory:DirectoryReply|undefined;
  let host:Awaited<ReturnType<typeof connectDesktopHost>>;
  let mobileMembers:MobileMembers=new Map();
  let mobileStop:(()=>void)|undefined;
  let allowed=new Map<string,string>();
  let closed=false, error="", lastSync=0;
  let direct:ReturnType<typeof directEndpoints>|undefined;
  let events:ReturnType<typeof dial>|undefined;
  let dirty=false;
  let retryAt=0,failures=0;
  function subscribe(s:State,ticket:string) {
    if(events || closed) return;
    const ws=events=dial(s.origin,"/v1/events",ticket);
    ws.on("message",()=>{if(events!==ws)return;dirty=true;tick();});
    ws.on("error",()=>ws.terminate());
    ws.once("close",()=>{if(events===ws)events=undefined;});
  }
  let pending:Promise<void>|undefined;
  function stop(erase=true) {
    events?.terminate();events=undefined;
    direct?.close();direct=undefined;
    mobileStop?.();
    mobileStop=undefined;
    mobileMembers.clear();
    host?.();
    host=undefined;
    allowed.clear();
    directory=undefined;
    update([],erase,erase ? [] : state?.offline);
  }
  async function save(value:State) {
    const encrypted=await vault.encryptString(JSON.stringify(value));
    if(closed)throw Error("account-closed");
    publish(file,encrypted.toString("base64"));
    state=value;
  }
  function selfId(s:State) { return deviceId(publicPem(s.signing),publicPem(s.exchange)); }
  async function sync(s:State, action:DirectoryRequest["action"], target?:string,password?:string,role?:Role,details?:Args) {
    const config=hostConfig(dir);
    if(!config || config.origin!==s.origin) throw new Error("account-config-required");
    const signing=publicPem(s.signing), exchange=publicPem(s.exchange);
    const id=deviceId(signing,exchange);
    const addresses=s.sharing && directory?.approved ?
      await (direct??=directEndpoints(dir,port,summary,()=>allowed)).refresh():[];
    const payload:DirectoryRequest={name:details?.name,avatar:details?.avatar,nextPassword:details?.nextPassword,email:s.email,action,target,role,at:Date.now(),nonce:key(),identity:{
      id,signing,exchange,addresses,platform:process.platform+" "+process.arch,version:process.env.FABRIC_DESKTOP_VERSION,role:"desktop",label:config.label,sharing:s.sharing,route:config.route,
      registration:digest(config.relayKey),fingerprint:fingerprint(dir),
    }};
    const signature=sign(null,Buffer.from(JSON.stringify(payload)),s.signing).toString("base64");
    const paths={login:"auth/login",logout:"auth/logout",sync:"auth/refresh",password:"auth/password",approve:"devices/approve",revoke:"devices/revoke",rename:"devices/rename",profile:"me"};
    const response=await fetch(s.origin+"/v1/"+paths[action],{method:"POST",redirect:"error",
      headers:{origin:s.origin,"content-type":"application/json"},signal:AbortSignal.timeout(8000),
      body:JSON.stringify({payload,signature,password})});
    if(closed) return;
    if(response.status===404) throw new Error("account-service-disabled");
    const reply=await response.json() as DirectoryReply & {code?:string};
    if(closed) return;
    if(!response.ok) {
      if(response.status===403 && action==="sync") {
        stop();
        if(reply.code==="device-not-enrolled") {state=undefined;rmSync(file,{force:true});}
      }
      throw new Error(reply.code??"account-unavailable");
    }
    if(action==="logout") {
      stop();
      state=undefined;
      rmSync(file,{force:true});
      return;
    }
    const profiles:(DesktopProfile & OfflineHost)[]=[];
    const phones:MobileMembers=new Map();
    const grants=new Map<string,string>();
    if(reply.approved) for(const peer of reply.devices) {
      if(!peer.approved || peer.id===id) continue;
      if(deviceId(peer.signing,peer.exchange)!==peer.id || !isKey(peer.route) || !isKey(peer.fingerprint)) throw new Error("invalid-directory");
      if(peer.role!=="desktop") {
        if(s.sharing) phones.set(peer.id,{role:peer.role,secret:mutualKey(s,peer,id)});
        continue;
      }
      if(s.sharing) grants.set(peer.id,digest(mutualKey(s,peer,id)));
      if(peer.sharing) profiles.push({deviceId:peer.id,addresses:peer.addresses,label:peer.label,origin:s.origin,route:peer.route,fingerprint:peer.fingerprint,
        deviceKey:mutualKey(s,peer,peer.id)});
    }
    const offline=profiles.map(({deviceId,label})=>({deviceId,label}));
    if(state!==s || JSON.stringify(s.offline)!==JSON.stringify(offline)) {
      // Drop removed devices before any potentially interactive vault write.
      for(const peerId of allowed.keys()) if(!grants.has(peerId)) {
        allowed.delete(peerId);
        host?.revoke(peerId);
      }
      direct?.revoke();
      for(const [peerId,member] of mobileMembers) if(phones.get(peerId)?.role!==member.role) mobileMembers.delete(peerId);
      if(s.offline?.some(old=>!offline.some(p=>p.deviceId===old.deviceId)))
        update(profiles.filter(p=>s.offline?.some(old=>old.deviceId===p.deviceId)));
      const started=Date.now();
      await save({...s,offline});
      if(Date.now()-started>=30000) {dirty=true;return;}
    }
    directory=reply;
    lastSync=Date.now();
    failures=0;retryAt=0;
    for(const peerId of allowed.keys()) if(!grants.has(peerId)) host?.revoke(peerId);
    allowed=grants;
    direct?.revoke();
    if(!s.sharing || !reply.approved) {direct?.close();direct=undefined;}
    if(reply.ticket) subscribe(s,reply.ticket);
    mobileMembers=phones;
    if(!phones.size) {mobileStop?.(); mobileStop=undefined;}
    else if(!mobileStop && mobile) {
      const gateway=await makeRemoteGateway(dir,mobile.services,{...mobile,members:()=>mobileMembers});
      if(closed) return;
      if(gateway) {
        const link=gateway.connect();
        const unsubscribe=mobile.subscribe(link.invalidate);
        mobileStop=()=>{unsubscribe();link();};
      }
    }
    if(!reply.approved || !s.sharing) {host?.();host=undefined;}
    else if(!host) {
      host=await connectDesktopHost(dir,port,"127.0.0.1",summary,()=>allowed);
      if(closed) {host?.();return;}
    }
    update(profiles);
    error="";
  }
  let unlocking=false;
  async function unlock() {
    if(closed || unlocking || state || !existsSync(file))return;
    unlocking=true;
    try {
      const bytes=Buffer.from(JSON.parse(readFileSync(file,"utf8")),"base64");
      const session=JSON.parse(await vault.decryptString(bytes));
      if(closed)return;
      state=session;
      update([],false,session.offline);
      error="";
      tick();
    } catch { error="keychain-unavailable"; }
    finally {unlocking=false;}
  }
  function status() {
    return {nickname:directory?.nickname,avatar:directory?.avatar,audit:directory?.audit,email:state?.email,origin:state?.origin,sharing:state?.sharing,self:state && selfId(state),
      approved:directory?.approved,devices:directory?.devices.map(({id,label,approved,sharing,seen,role,version,platform})=>({id,label,approved,sharing,seen,role,version,platform})),
      enrolling:!state && !!pending,unlocking,locked:!state && existsSync(file),error,lastSync,host:host?.status().state};
  }
  async function command(action:string,args:Args) {
    if(action==="account-status") return status();
    if(action==="account-unlock"){await unlock();return status();}
    if(unlocking || (!state && existsSync(file)))throw Error("keychain-unavailable");
    if(pending) await pending.catch(()=>{});
    if(closed || pending) throw new Error("account-busy");
    const run=async()=>{
      if(action==="account-login" && !state) {
        const origin=relayOrigin(args.origin);
        const prev=hostConfig(dir);
        if(prev && prev.origin!==origin) rmSync(join(dir,"remote-host.json"));
        configureHost(dir,origin,prev?.origin===origin?prev.relayKey:key(),args.label);
        const identity=join(dir,"identity");
        const keys=existsSync(identity)?JSON.parse(await vault.decryptString(Buffer.from(JSON.parse(readFileSync(identity,"utf8")),"base64"))):{
          signing:privatePem(generateKeyPairSync("ed25519").privateKey),exchange:privatePem(generateKeyPairSync("x25519").privateKey)};
        if(!existsSync(identity)) {
          const sealed=await vault.encryptString(JSON.stringify(keys));
          if(closed)throw Error("account-closed");
          publish(identity,sealed.toString("base64"));
        }
        const candidate:State={email:args.email.trim().toLowerCase(),origin,sharing:args.sharing===true,...keys};
        if(closed)throw Error("account-closed");
        await sync(candidate,"login",undefined,args.password);
      } else if(state) {
        if(action==="account-share") await sync({...state,sharing:args.sharing===true},"sync");
        else if(action==="account-logout") await sync(state,"logout");
        else if(action==="account-approve") await sync(state,"approve",args.id,undefined,args.role);
        else if(action==="account-revoke") await sync(state,"revoke",args.id);
        else if(action==="account-password") await sync(state,"password",undefined,args.password,undefined,args);
        else if(action==="account-profile") await sync(state,"profile",undefined,undefined,undefined,args);
        else if(action==="account-rename") await sync(state,"rename",args.id,undefined,undefined,args);
        else if(action==="account-sync") await sync(state,"sync");
        else throw new Error("unknown-account-action");
      } else throw new Error("login-required");
    };
    pending=run();
    try {await pending;return status();}
    catch(e){error=(e as Error).message;throw e;}
    finally {pending=undefined;if(dirty && !closed) queueMicrotask(tick);}
  }
  function tick() {
    if(!state || closed) {dirty=false;return;}
    if(lastSync && Date.now()-lastSync>45000 && directory) stop(false);
    if(!pending && Date.now()>=retryAt && (dirty || Date.now()-lastSync>14000 || !events)) {
      dirty=false;
      void command("account-sync",{} as Args).catch(()=>{retryAt=Date.now()+Math.min(8000,1000*2**failures++);});
    }
  }
  void unlock();
  const timer=setInterval(tick,1000);
  timer.unref();
  return {command,resume(){
    if(closed || !state)return;
    events?.terminate();events=undefined;
    retryAt=0;dirty=true;tick();
  },close(){closed=true;clearInterval(timer);stop(false);}};
}

import { createPublicKey, scrypt, timingSafeEqual, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { isKey, key } from "./device-wire.js";
import { digest, equalHash } from "./wire.js";
import { controlStore, initialize } from "./control-store.js";

const derive = promisify(scrypt);
export async function provisionAccount(file:string, email:string, password:string) {
  if (existsSync(file)) throw new Error("account-already-provisioned");
  if (!email.includes("@") || password.length < 10 || password.length>1024) throw new Error("invalid-account");
  const salt=key();
  const hash=(await derive(password,salt,64) as Buffer).toString("hex");
  initialize(file,email.trim().toLowerCase(),salt,hash);
}
export type Kind = "desktop" | "mobile";
export type DeviceInfo = {
  kind:Kind;
  id:string; label:string; signing:string; exchange:string; route:string; fingerprint:string;
  sharing:boolean; seen:number; addresses?:string[]; platform?:string; version?:string;
};
export type Enrollment = DeviceInfo & {registration:string};
export type DirectoryRequest = {
  email:string; name?:string;avatar?:string; nextPassword?:string; action:"rename"|"profile"|"password"|"login"|"sync"|"revoke"|"logout"; target?:string;
  nonce:string; at:number; identity:Omit<Enrollment,"seen">;
};
export type DirectoryReply = {devices:DeviceInfo[];nickname?:string;avatar?:string;ticket?:string};
export function deviceId(signing:string, exchange:string) {
  return digest(JSON.stringify([signing,exchange]));
}

// A self-hosted, single-owner directory. It never receives the private device
// keys or pairwise host access tokens. All calls require a fresh signature.
export function accountDirectory(file:string, disconnect:(route:string)=>void, changed:()=>void=()=>{}) {
  const store=controlStore(file);
  const {data}=store;
  const tickets=new Map<string,{id:string;until:number}>();
  const seen=new Map<string,number>();

  let attempts:number[]=[];
  const authorize = (route:unknown, secret:string) => data.devices.some(d=>
    d.kind==="desktop" && d.sharing && d.route===route && (seen.get(d.id)??0)>Date.now()-45000 && equalHash(d.registration,secret));
  async function request(body:{payload:DirectoryRequest;signature:string;password?:string}):Promise<DirectoryReply> {
    const {payload:p,signature}=body;
    const d=p.identity;
    const now=Date.now();
    if (!Number.isSafeInteger(p.at) || Math.abs(now-p.at)>60000 || !isKey(p.nonce) ||
        ![d.route,d.fingerprint,d.registration].every(isKey) || typeof d.label!=="string" ||
        !d.label.trim() || d.label.length>64 || /[\x00-\x1f\u202a-\u202e]/.test(d.label) ||
        typeof d.sharing!=="boolean" || typeof d.signing!=="string" || typeof d.exchange!=="string" ||
        d.id!==deviceId(d.signing,d.exchange)) throw new Error("invalid-device");
    if(d.kind!=="desktop" && d.kind!=="mobile") throw new Error("invalid-device");
    if(d.kind==="mobile" && d.sharing) throw new Error("invalid-device");
    const pub=createPublicKey(d.signing);
    if (pub.asymmetricKeyType!=="ed25519" || createPublicKey(d.exchange).asymmetricKeyType!=="x25519" ||
        !verify(null,Buffer.from(JSON.stringify(p)),pub,Buffer.from(signature,"base64"))) throw new Error("invalid-signature");
    if(!store.nonce(p.nonce,now)) throw new Error("account-replay");
    const startingHash=data.hash;
    const profile={...data};
    if(p.action==="login" || p.action==="password") {
      attempts=attempts.filter(t=>t>now-60000);
      if(attempts.length>=8) throw new Error("login-rate-limited");
      attempts.push(now);
      if(typeof body.password!=="string" || body.password.length>1024 ||
         !timingSafeEqual(await derive(body.password,data.salt,64) as Buffer,Buffer.from(data.hash,"hex"))) throw new Error("login-denied");
    }
    if(p.action==="password"){
      if(typeof p.nextPassword!=="string" || p.nextPassword.length<10 || p.nextPassword.length>1024) throw Error("invalid-password");
      profile.salt=key();
      profile.hash=(await derive(p.nextPassword,profile.salt,64) as Buffer).toString("hex");
    }
    if(startingHash!==data.hash) throw Error("login-denied");
    if(p.email!==data.email) throw new Error("login-denied");
    const rows=data.devices.map(row=>({...row}));
    let self=rows.find(row=>row.id===d.id);
    if(!self) {
      if(p.action!=="login" || rows.length>=32 || rows.some(row=>row.route===d.route)) throw new Error("device-not-enrolled");
      self={kind:d.kind,id:d.id,label:d.label,signing:d.signing,exchange:d.exchange,route:d.route,fingerprint:d.fingerprint,
        registration:d.registration,sharing:d.sharing,seen:0};
      rows.push(self);
    }
    if(self.kind!==d.kind || self.route!==d.route || self.registration!==d.registration || self.fingerprint!==d.fingerprint) throw new Error("identity-changed");
    if(p.action!=="login" && !store.valid(d.id,now)) throw Error("device-not-enrolled");
    if(p.action==="password") {
      // Changing the password ends every other device session, as the UI confirms.
      rows.splice(0, rows.length, self);
    }
    if(p.action==="rename" || p.action==="profile") {
      if(!p.name?.trim() || p.name.length>64 || /[\x00-\x1f\u202a-\u202e]/.test(p.name)) throw Error("invalid-name");
      if(p.action==="profile") {
        profile.nickname=p.name.trim();
        if(typeof p.avatar!=="string" || p.avatar.length>12) throw Error("invalid-avatar");
        profile.avatar=p.avatar;
      } else {
        const device=rows.find(row=>row.id===p.target);
        if(!device) throw Error("device-not-enrolled");
        device.label=p.name.trim();
      }
    }
    let close:string|undefined;
    if(self.sharing && !d.sharing) close=self.route;
    self.sharing=d.sharing;
    if(d.kind==="desktop") {
      if(Array.isArray(d.addresses) && d.addresses.length<=16 && d.addresses.every(a=>typeof a==="string" && a.length<=32)) self.addresses=d.addresses;
      self.platform=String(d.platform??"").slice(0,40);
      self.version=String(d.version??"").slice(0,32);
    }
    if(p.action==="revoke" || p.action==="logout") {
      const target=rows.find(row=>row.id===(p.action==="logout"?d.id:p.target));
      if(!target || (p.action==="revoke" && target===self)) throw new Error("account-forbidden");
      rows.splice(rows.indexOf(target),1);
      close=target.route;
    }
    const different=JSON.stringify(rows)!==JSON.stringify(data.devices);
    const wasOffline=(seen.get(self.id)??0)<now-45000;
    if(different || p.action!=="sync") {
      store.save(rows,self.id,p.action==="sync"?"update":p.action,p.target??self.id,profile,now);
      const removed=data.devices.filter(old=>!rows.some(row=>row.id===old.id));
      data.devices=rows;
      if(p.action==="password") Object.assign(data,{salt:profile.salt,hash:profile.hash});
      if(p.action==="profile") Object.assign(data,{nickname:profile.nickname,avatar:profile.avatar});
      for(const old of removed) {seen.delete(old.id);disconnect(old.route);}
    } else store.renew(self.id,now);
    if(close) disconnect(close);
    if(p.action!=="logout") seen.set(self.id,now);
    if(different || wasOffline || p.action==="profile") changed();
    for(const [k,v] of tickets) if(v.until<now || v.id===self.id) tickets.delete(k);
    const ticket=key();
    if(p.action!=="logout") tickets.set(ticket,{id:self.id,until:now+30000});
    return {ticket,nickname:data.nickname,avatar:data.avatar,
      devices:rows.map(({registration:_,...row})=>({...row,seen:seen.get(row.id)??0}))};
  }
  return {request,authorize,close:store.close,
    member(id:string){return data.devices.find(row=>row.id===id);},
    sharing(route:string){return data.devices.some(d=>d.route===route && d.sharing && d.kind==="desktop");},
    subscribe(ticket:string){
    const entry=tickets.get(ticket);
    tickets.delete(ticket);
    if(entry && entry.until>Date.now() && data.devices.some(row=>row.id===entry.id)) return entry.id;
  }};
}

// Shared by the no-build relay page and the protocol integration test.
export const phoneAccount = String.raw`
const utf8 = text => new TextEncoder().encode(text);
const hex = bytes => Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,"0")).join("");
function b64(bytes) {
  const view=new Uint8Array(bytes);
  let text="";
  for(let i=0;i<view.length;i+=8192) text+=String.fromCharCode(...view.subarray(i,i+8192));
  return btoa(text);
}
const raw = s => Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const sha = async value => hex(await crypto.subtle.digest("SHA-256",utf8(value)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
async function newPhone(email,label) {
  const make = async (name,use) => {
    const pair=await crypto.subtle.generateKey({name},true,[use]);
    const spki=b64(await crypto.subtle.exportKey("spki",pair.publicKey));
    return {secret:b64(await crypto.subtle.exportKey("pkcs8",pair.privateKey)),
      pub:"-----BEGIN PUBLIC KEY-----\n"+spki.match(/.{1,64}/g).join("\n")+"\n-----END PUBLIC KEY-----\n"};
  };
  const signing=await make("Ed25519","sign"), exchange=await make("X25519","deriveBits");
  const id=await sha(JSON.stringify([signing.pub,exchange.pub]));
  return {email:email.trim().toLowerCase(),sign:signing.secret,exchange:exchange.secret,
    identity:{id,kind:"mobile",label,signing:signing.pub,exchange:exchange.pub,sharing:false,
      route:random(),registration:random(),fingerprint:random()}};
}
async function phoneRequest(phone,action,password) {
  const payload={email:phone.email,action,nonce:random(),at:Date.now(),identity:phone.identity};
  const priv=await crypto.subtle.importKey("pkcs8",raw(phone.sign),"Ed25519",false,["sign"]);
  const signature=b64(await crypto.subtle.sign("Ed25519",priv,utf8(JSON.stringify(payload))));
  return {payload,signature,password};
}
async function phoneRoute(phone,d,origin) {
  const priv=await crypto.subtle.importKey("pkcs8",raw(phone.exchange),"X25519",false,["deriveBits"]);
  const pub=await crypto.subtle.importKey("spki",raw(d.exchange.replace(/-----[^-]+-----|\s/g,"")),"X25519",false,[]);
  const shared=await crypto.subtle.deriveBits({name:"X25519",public:pub},priv,256);
  const material=await crypto.subtle.importKey("raw",shared,"HKDF",false,["deriveBits"]);
  const deviceKey=hex(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt:utf8(origin+"|"+phone.email),
    info:utf8("fabric/mobile/"+d.id)},material,256));
  return {account:true,label:d.label,route:d.route,deviceKey,deviceId:phone.identity.id};
}
const indexSlot = host => "fabric.index."+host.deviceId+"."+host.route;
async function indexKey(host) {
  const secret=Uint8Array.from(host.deviceKey.match(/../g),v=>parseInt(v,16));
  const material=await crypto.subtle.importKey("raw",secret,"HKDF",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:utf8(host.deviceId),info:utf8("fabric/offline/"+host.route)},
    material,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
async function sealIndex(host,data,at) {
  const summary={at,workspaces:data.workspaces.map(({id,name})=>({id,name})),
    tasks:data.tasks.map(({id,title,workspaceId,latest})=>({id,title,workspaceId,status:latest.status}))};
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const box=await crypto.subtle.encrypt({name:"AES-GCM",iv},await indexKey(host),utf8(JSON.stringify(summary)));
  return JSON.stringify({iv:b64(iv),box:b64(box)});
}
async function openIndex(host,value,now) {
  const {iv,box}=JSON.parse(value);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw(iv)},await indexKey(host),raw(box));
  const data=JSON.parse(new TextDecoder().decode(plain));
  return data.at<=now && now-data.at<86400000 ? data : null;
}
async function phoneRpc(endpoint,op,args,send){
  const secret=Uint8Array.from(endpoint.deviceKey.match(/../g),v=>parseInt(v,16));
  const key=await crypto.subtle.importKey("raw",secret,"AES-GCM",false,["encrypt","decrypt"]);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const nonce=b64(iv);
  const route=endpoint.route;
  const body=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:utf8("request:"+route)},key,utf8(JSON.stringify({op,args,at:Date.now()})));
  const reply=await send({route,id:endpoint.deviceId,nonce,box:b64(body)});
  if(!reply.ok) return reply;
  const data=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw(reply.data.iv),additionalData:utf8("reply:"+nonce)},key,raw(reply.data.box));
  return JSON.parse(new TextDecoder().decode(data));
}
`;

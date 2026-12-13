import {randomBytes} from "node:crypto";
import {request,type IncomingMessage,type ServerResponse} from "node:http";
import type {Duplex} from "node:stream";
import {openDesktopProxy,type DesktopProfile} from "./device-client.js";

// Desktop-only capability. No remote response may set cookies, redirect, or
// supply executable content to the trusted local renderer.
export function deviceRouter(){
  const secret=randomBytes(32).toString("hex");
  const links=new Map<string,ReturnType<typeof connect>>();
  let profiles:DesktopProfile[]=[];
  async function connect(profile:DesktopProfile){
    const link=await openDesktopProxy(profile);
    try{
      const page=await fetch(link.origin,{headers:{[link.header]:link.windowKey},redirect:"error",signal:AbortSignal.timeout(10000)});
      const cookie=page.headers.get("set-cookie")?.split(";")[0];
      await page.body?.cancel();
      if(!cookie?.startsWith("af_token="))throw Error("device-auth-required");
      const capabilities=await fetch(link.origin+"/api/system/capabilities",{
        headers:{[link.header]:link.windowKey,cookie},redirect:"error",signal:AbortSignal.timeout(10000)});
      if(!capabilities.ok || (await capabilities.json() as {protocol:number}).protocol!==2)
        throw Error("protocol-incompatible");
      return {...link,cookie};
    }catch(error){link.close();throw error;}
  }
  function update(rows:DesktopProfile[]){
    for(const [id,promise] of links){
      const next=rows.find(p=>p.deviceId===id);
      const old=profiles.find(p=>p.deviceId===id);
      if(next && old && next.deviceKey===old.deviceKey && next.fingerprint===old.fingerprint &&
        next.route===old.route && JSON.stringify(next.addresses)===JSON.stringify(old.addresses))continue;
      links.delete(id);
      void promise.then(link=>link.close(),()=>{});
    }
    profiles=rows;
  }
  const matches=(req:IncomingMessage)=>req.url?.startsWith("/api/device-proxy/");
  async function route(req:IncomingMessage,res?:ServerResponse,socket?:Duplex,head?:Buffer){
    const fail=(status:number,code:string)=>{
      if(socket){socket.destroy();return;}
      if(res?.headersSent){res.destroy();return;}
      res?.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify({code,error:code}));
    };
    const match=/^\/api\/device-proxy\/([a-f0-9]{64})(\/api\/[a-zA-Z0-9_-]+[^#]*)$/.exec(req.url??"");
    if(!match || req.headers["x-fabric-desktop"]!==secret || !["GET","POST","PUT","DELETE","PATCH","HEAD"].includes(req.method??""))
      return fail(403,"device-denied");
    const [,id,path]=match;
    const pathname=new URL(path,"http://localhost").pathname;
    if(!pathname.startsWith("/api/") || /^\/api\/(device-proxy|system\/drain)/i.test(pathname) ||
      (socket && (!/^\/api\/kanban\/sessions\/[\w-]+\/(agent|terminal|ws)$/.test(pathname) || req.headers.upgrade?.toLowerCase()!=="websocket")))
      return fail(403,"scope-denied");
    const profile=profiles.find(p=>p.deviceId===id);
    if(!profile)return fail(403,"device-revoked");
    const pending=links.get(id)??connect(profile);
    links.set(id,pending);
    try{
      const link=await pending;
      if(links.get(id)!==pending)return fail(403,"device-revoked");
      const headers:Record<string,string>={[link.header]:link.windowKey,cookie:link.cookie};
      for(const name of ["content-type","accept","last-event-id","x-fabric-request","x-agentfabric-reveal","if-match","sec-websocket-key","sec-websocket-version","sec-websocket-protocol"]){
        const v=req.headers[name];if(typeof v==="string")headers[name]=v;
      }
      if(socket)Object.assign(headers,{connection:"Upgrade",upgrade:"websocket",origin:link.origin});
      const upstream=request(link.origin+path,{headers,method:req.method});
      upstream.on("error",()=>fail(502,"device-offline"));
      if(socket){
        socket.on("error",()=>upstream.destroy());
        socket.once("close",()=>upstream.destroy());
        upstream.once("upgrade",(reply,peer,extra)=>{
          const accept=reply.headers["sec-websocket-accept"];
          socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n");
          if(extra.length)socket.write(extra);
          if(head?.length)peer.write(head);
          peer.on("error",()=>socket.destroy());
          peer.once("close",()=>socket.destroy());
          socket.once("close",()=>peer.destroy());
          peer.pipe(socket).pipe(peer);
        });
        upstream.on("response",reply=>{reply.resume();socket.destroy();});
        upstream.end();
      }else if(res){
        res.once("close",()=>upstream.destroy());
        upstream.on("response",reply=>{
          const code=reply.statusCode??502;
          if(code>=300 && code<400){reply.resume();return fail(502,"unexpected-redirect");}
          const content=reply.headers["content-type"]??"";
          const type=content.startsWith("text/event-stream")?"text/event-stream":
            content.startsWith("application/json")?"application/json":"text/plain; charset=utf-8";
          res.writeHead(code,{"content-type":type,"cache-control":"no-store","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; sandbox"});
          reply.on("error",()=>res.destroy());
          reply.pipe(res);
        });
        req.pipe(upstream);
      }
    }catch(error){
      if(links.get(id)===pending) links.delete(id);
      if((error as Error).message==="protocol-incompatible")fail(409,"protocol-incompatible");
      else fail(502,"device-offline");
    }
  }
  return {update,route,matches,secret};
}

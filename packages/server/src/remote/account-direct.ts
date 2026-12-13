import { networkInterfaces } from "node:os";
import { isIPv4, type AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, connect, type TLSSocket } from "node:tls";
import { DEVICE_CERT,DEVICE_PRIVATE_KEY } from "./registry.js";
import { attachWorkbench } from "./device-host.js";
import { equalHash } from "./wire.js";
import { HOST_NAME,LIMIT,line } from "./device-wire.js";

function network(ip:string) {
  if(!isIPv4(ip)) return;
  const [a,b]=ip.split(".").map(Number);
  if(a===100 && b>=64 && b<128) return "Tailscale";
  if(a===10 || a===192 && b===168 || a===172 && b>=16 && b<32) return "LAN";
}

export function directEndpoints(dir:string,port:number,summary:()=>unknown,grants:()=>Map<string,string>) {
  const peers=new Map<TLSSocket,string>();
  const listeners=new Map<string,ReturnType<typeof createServer>>();
  const addresses=()=>[...listeners].flatMap(([ip,s])=>s.listening?[ip+":"+(s.address() as AddressInfo).port]:[]).sort();
  async function refresh() {
    const ips=new Set(Object.values(networkInterfaces()).flatMap(rows=>(rows??[])
      .filter(row=>!row.internal && network(row.address)).map(row=>row.address)).slice(0,16));
    for(const [ip,s] of listeners) if(!ips.has(ip)) {listeners.delete(ip);s.close();}
    for(const ip of ips) {
      if(listeners.has(ip)) continue;
      const s=createServer({minVersion:"TLSv1.3",handshakeTimeout:4000,
        cert:readFileSync(join(dir,DEVICE_CERT)),key:readFileSync(join(dir,DEVICE_PRIVATE_KEY))},socket=>{
        socket.on("error",()=>socket.destroy());
        peers.set(socket,"");
        socket.once("close",()=>peers.delete(socket));
        void (async()=>{
          const [op,token,extra]=(await line(socket)).split(" ");
          const peer=[...grants()].find(([,hash])=>equalHash(hash,token));
          if(!peer || extra!==undefined || !listeners.has(ip)) {socket.end("DENIED\n");return;}
          peers.set(socket,peer[0]);
          if(op==="INFO") socket.end("OK "+Buffer.from(JSON.stringify(summary())).toString("base64url")+"\n");
          else if(op==="OPEN") await attachWorkbench(socket,port,()=>grants().has(peer[0]));
          else socket.destroy();
        })().catch(()=>socket.destroy());
      });
      listeners.set(ip,s);
      s.maxConnections=LIMIT;
      await new Promise<void>(resolve=>{
        s.on("error",err=>{listeners.delete(ip);console.warn("direct-listen-failed",err.message);resolve();});
        s.listen(0,ip,resolve);
      });
    }
    return addresses();
  }
  return {refresh,revoke(){for(const [socket,id] of peers) if(id && !grants().has(id)) socket.destroy();},
    close(){for(const s of listeners.values())s.close();listeners.clear();for(const socket of peers.keys())socket.destroy();}};
}

export async function preferredConnection(endpoint:{addresses?:string[];transport?:string;fingerprint:string},relay:()=>Promise<TLSSocket>) {
  for(const kind of ["LAN","Tailscale"]) {
    const candidates=(endpoint.addresses??[]).filter(a=>network(a.split(":")[0])===kind).slice(0,4);
    if(!candidates.length) continue;
    const sockets=new Set<TLSSocket>();
    let winner:TLSSocket|undefined;
    try {
      winner=await Promise.any(candidates.map(addr=>new Promise<TLSSocket>((resolve,reject)=>{
        const [host,port]=addr.split(":");
        if(!/^\d{4,5}$/.test(port) || +port<1024 || +port>65535) return reject(Error("invalid-address"));
        const s=connect({host,port:+port,servername:HOST_NAME,minVersion:"TLSv1.3",rejectUnauthorized:false});
        sockets.add(s);
        const timer=setTimeout(()=>s.destroy(),800);
        s.on("error",reject);
        s.once("close",()=>{clearTimeout(timer);reject(Error("unreachable"));});
        s.once("secureConnect",()=>{
          clearTimeout(timer);
          const cert=s.getPeerCertificate();
          if(cert.fingerprint256?.replaceAll(":","").toLowerCase()!==endpoint.fingerprint ||
            !(Date.parse(cert.valid_from)<=Date.now() && Date.parse(cert.valid_to)>Date.now())) return reject(Error("host-identity-mismatch"));
          resolve(s);
        });
      })));
      endpoint.transport=kind;
      return winner;
    } catch(err) {
      if(err instanceof AggregateError && err.errors.some(e=>e.message==="host-identity-mismatch")) throw Error("host-identity-mismatch");
    } finally {for(const s of sockets) if(s!==winner)s.destroy();}
  }
  const socket=await relay();
  endpoint.transport="Relay";
  return socket;
}

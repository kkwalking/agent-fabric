import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { attachWorkbench } from "./device-host.js";
import { isKey, LIMIT, line } from "./device-wire.js";
import { DEVICE_CERT, DEVICE_PRIVATE_KEY, ensureIdentity, publish } from "./registry.js";
import { DIRECT_PORT, network, verificationCode, type NetworkReader, type Peer } from "./tailnet.js";
import { digest, equalHash } from "./wire.js";

type Device = {id: string; label: string; pairedAt: number; deviceHash: string};
type Settings = {nodeId: string; devices: Device[]};
export type ConfirmDirect = (peer: Peer, code: string, signal: AbortSignal) => Promise<boolean>;

/** Direct access is independent of the optional public relay and its credentials. */
export function directHost(dataDir: string, port: number, summary: () => unknown,
    confirm: ConfirmDirect, read: NetworkReader = network) {
  const dir = join(dataDir,"direct-access");
  const file = join(dir,"settings.json");
  let config: Settings | undefined = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : undefined;
  let listener: Server | undefined;
  let self: Peer | undefined;
  let error = "";
  let fingerprint = "";
  let closed = false;
  let pending: AbortController | undefined;
  let updating: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const channels = new Map<TLSSocket,string>();
  const cooldown = new Map<string,number>();

  function stop() {
    pending?.abort();
    listener?.close();
    listener = undefined;
    self = undefined;
    for (const socket of channels.keys()) socket.destroy();
    channels.clear();
  }

  async function accept(socket: TLSSocket) {
    const fields = (await line(socket)).split(" ");
    const current = await read();
    const peer = current.peers.find(p => p.ip === socket.remoteAddress);
    if (closed || !config || socket.destroyed || !peer || !self || self.ip !== socket.localAddress ||
        current.self.id !== config.nodeId || current.self.ip !== self.ip) return socket.destroy();
    channels.set(socket,peer.id);
    if (fields.length !== 2) return socket.destroy();
    const [action, key] = fields;
    if (action === "DISCOVER" && key === "AgentFabric/1") return socket.end("AgentFabric/1\n");
    if (!isKey(key)) return socket.destroy();
    const authorized = () => config?.devices.some(d => d.id === peer.id && equalHash(d.deviceHash,key)) === true;
    if (action === "REQUEST") {
      if (authorized()) return socket.end("OK\n");
      if (pending || (cooldown.get(peer.id) ?? 0) > Date.now()) return socket.end("BUSY\n");
      cooldown.set(peer.id,Date.now()+10000);
      const request = pending = new AbortController();
      const deadline = setTimeout(() => { request.abort(); socket.end("DENIED\n"); },60000);
      socket.once("close",()=>request.abort());
      try {
        const approved = await confirm(peer, verificationCode(key,fingerprint),request.signal);
        const now = await read();
        if (!approved || request.signal.aborted || !config || closed || socket.destroyed ||
            now.self.id !== config.nodeId || !now.peers.some(p=>p.id===peer.id && p.ip===peer.ip)) {
          return socket.end("DENIED\n");
        }
        const device = {id:peer.id,label:peer.label,deviceHash:digest(key),pairedAt:Date.now()};
        const next = {...config,devices:[...config.devices.filter(d=>d.id!==peer.id),device]};
        publish(file,next);
        config = next;
        for (const [other,id] of channels) if (id===peer.id && other!==socket) other.destroy();
        return socket.end("OK\n");
      } finally {
        clearTimeout(deadline);
        pending = undefined;
      }
    }
    if (!authorized()) return socket.end("DENIED\n");
    if (action === "INFO") return socket.end("OK " + Buffer.from(JSON.stringify(summary())).toString("base64url") + "\n");
    if (action === "OPEN") return attachWorkbench(socket,port,authorized);
    socket.destroy();
  }

  async function refresh(enable: boolean) {
    if (closed || (!config && !enable)) return;
    try {
      const net = await read();
      if (closed || (!config && !enable)) return;
      if (config && config.nodeId !== net.self.id) throw new Error("tailscale-identity: 本机身份变化，请关闭直连后重新开启");
      if (listener && self?.ip === net.self.ip) {
        for (const [s,id] of channels) if (id && !net.peers.some(p=>p.id===id && p.ip===s.remoteAddress)) s.destroy();
        return;
      }
      stop();
      fingerprint = ensureIdentity(dir);
      const server = listener = createServer({
        cert: readFileSync(join(dir,DEVICE_CERT)), key: readFileSync(join(dir,DEVICE_PRIVATE_KEY)),
        minVersion:"TLSv1.3", handshakeTimeout:5000,
      }, socket => {
        if (server!==listener || !config) return socket.destroy();
        channels.set(socket,"");
        socket.once("close",()=>channels.delete(socket));
        socket.on("error",()=>socket.destroy());
        void accept(socket).catch(()=>socket.destroy());
      });
      server.maxConnections = LIMIT;
      await new Promise<void>((resolve,reject)=>{
        server.once("error",reject);
        server.listen(DIRECT_PORT,net.self.ip,()=>{server.off("error",reject);resolve();});
      });
      server.on("error",e=>{ if (listener===server) { error=e.message; stop(); } });
      if (closed || server!==listener) { server.close(); return; }
      if (!config) {
        const next = {nodeId:net.self.id,devices:[]};
        publish(file,next);
        config = next;
      }
      self = net.self;
      error = "";
    } catch (e) {
      stop();
      error = e instanceof Error ? e.message : String(e);
      if (enable) throw e;
    }
  }

  function start(enable = false) {
    if (closed) throw new Error("host-closed");
    if (updating) return updating;
    if (!timer && (config || enable)) {
      timer = setInterval(()=>void start(),8000);
      timer.unref();
    }
    updating = refresh(enable).finally(()=>{updating=undefined;});
    return updating;
  }
  function close() {
    clearInterval(timer);
    timer = undefined;
    stop();
  }
  return {
    start,
    status: () => ({
      enabled:!!config, online:!!self, label:self?.label, error,
      devices:config?.devices.map(({id,label,pairedAt})=>({id,label,pairedAt,active:[...channels.values()].includes(id)})) ?? [],
    }),
    revoke(id:string) {
      if (!config || !config.devices.some(d=>d.id===id)) throw new Error("unknown-device");
      const next = {...config,devices:config.devices.filter(d=>d.id!==id)};
      publish(file,next);
      config = next;
      for (const [socket,owner] of channels) if (owner===id) socket.destroy();
      cooldown.delete(id);
    },
    async disable() {
      await updating;
      close();
      config = undefined;
      error = "";
      rmSync(dir,{recursive:true,force:true});
    },
    close() { closed=true; close(); },
  };
}

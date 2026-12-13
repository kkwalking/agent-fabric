import { useSyncExternalStore } from "react";
import type { Host } from "./HostRail";
export type PanelCommand = {task?:string;action:string;workspaceId?:string};

export interface LinkStatus {
  clientId: string; label: string; state: string; lastSync?: number; latency?: number;
}
type Pending={key:string;digest:string};
type Bridge = {
  remote:boolean;
  draft(key:string,value?:string|null):string|null;
  onCatalogs(fn:(rows:Host[])=>void):()=>void;
  onNavigate(fn:(cmd:PanelCommand & {id:string})=>void):()=>void;
  manage<T>(action: string, args?: unknown): Promise<T>;
};
declare global { interface Window { fabricDevice?: Bridge } }
export const device=typeof window==="undefined"?undefined:window.fabricDevice;
export const localBridge=device;
export const deviceId=device && /^\/devices(?:\/|$)/.test(location.pathname)
  ? /^\/devices\/(local|[a-f0-9]{64})\//.exec(location.pathname)?.[1] ?? "invalid"
  : "local";
export function devicePath(path:string,id=deviceId){
  if(!/^\/api\//.test(path) || id==="local")return path;
  if(!/^[a-f0-9]{64}$/.test(id))throw Error("invalid-device");
  return "/api/device-proxy/"+id+path;
}
const volatile=new Map<string,string>();
export const drafts={
  getItem:(key:string)=>device?device.draft(deviceId+":"+key):volatile.get(key),
  setItem:(key:string,value:string)=>device?device.draft(deviceId+":"+key,value):volatile.set(key,value),
  removeItem:(key:string)=>device?device.draft(deviceId+":"+key,null):volatile.delete(key)
};
export const remoteBridge=deviceId==="local"?undefined:{
  receipt:(args:object)=>device!.manage<Pending|null>("receipt",{...args,id:deviceId}),
  status:()=>device!.manage<LinkStatus>("link-status",{id:deviceId}),
  retry:async()=>{await device!.manage("retry",{id:deviceId});return device!.manage<LinkStatus>("link-status",{id:deviceId});},
  chooseHost:()=>window.dispatchEvent(new Event("fabric:choose-host")),
};
const listeners = new Set<() => void>();
let status: LinkStatus | undefined = remoteBridge ? { clientId: "", label: "远程主机", state: "connecting" } : undefined;
export const offline = () => Boolean(status && status.state !== "online");
export const useLink = () => useSyncExternalStore(fn => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}, () => status);
export function disconnected() {
  if (status && !offline()) update({ ...status, state: "reconnecting" });
}
function update(next: LinkStatus) {
  const recovered = offline() && next.state === "online";
  if (JSON.stringify(status) === JSON.stringify(next)) return;
  status = next;
  for (const fn of listeners) fn();
  if (recovered) window.dispatchEvent(new Event("fabric:connected"));
}
let serial = 0;
async function poll(force = false) {
  const current = ++serial;
  if (!remoteBridge) return;
  try {
    const next = await (force ? remoteBridge.retry() : remoteBridge.status());
    if (current === serial) update(next);
  } catch { disconnected(); }
}
export const retry = () => poll(true);
if (remoteBridge) {

  void poll();
  window.setInterval(() => void poll(), 1500);
}

import { useSyncExternalStore } from "react";
import type { Host, Panel } from "./HostRail";
export type PanelCommand = {task?:string;action:string;workspaceId?:string};

export interface LinkStatus {
  clientId: string; label: string; state: string; lastSync?: number; latency?: number;
}
type Bridge = {
  remote: true;
  receipt(args:{op:"get"|"claim"|"clear";path:string;key?:string;digest?:string}):Promise<{key:string;digest:string}|null>;
  status(): Promise<LinkStatus>;
  retry(): Promise<LinkStatus>;
  chooseHost():Promise<void>;
  home(): Promise<void>;
  onNavigate(fn: (command: PanelCommand) => void): () => void;
} | {
  remote: false;
  onCatalogs(fn:(rows:Host[])=>void):()=>void;
  onPanel(fn:(panel:Panel|null)=>void):()=>void;
  onChooseHost(fn:()=>void):()=>void;
  manage<T>(action: string, args?: unknown): Promise<T>;
};
declare global { interface Window { fabricDevice?: Bridge } }

export const device = typeof window === "undefined" ? undefined : window.fabricDevice;
export const localBridge = device && !device.remote ? device : undefined;
export const remoteBridge = device?.remote ? device : undefined;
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

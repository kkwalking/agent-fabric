import { openDesktopProxy, type DesktopProfile } from "./device-client.js";

interface Entry { id:string; title:string; workspaceId?:string; status:string; updatedAt:string; live:boolean }
export interface HostCatalog { epoch:string;revision:number; workspaces:{id:string;name:string}[]; tasks:Entry[] }

function catalog(input: HostCatalog): HostCatalog {
  const text = (s:string) => {
    if (typeof s !== "string" || s.length > 4096) throw new Error("invalid-catalog");
    return s;
  };
  return {
    epoch:text(input.epoch),revision:input.revision,
    workspaces:input.workspaces.map(w=>({id:text(w.id),name:text(w.name)})),
    tasks:input.tasks.map(t=>({id:text(t.id), title:text(t.title), status:text(t.status),
      workspaceId:t.workspaceId == null ? undefined : text(t.workspaceId), updatedAt:text(t.updatedAt),live:t.live === true})),
  };
}

// The loopback secret and host cookie stay in the main process. Only the
// fixed, read-only catalog above ever crosses into the privileged renderer.
export async function watchDesktopCatalog(profile:DesktopProfile, signal:AbortSignal, publish:(rows:HostCatalog)=>void) {
  const proxy = await openDesktopProxy(profile);
  const headers:Record<string,string> = {[proxy.header]:proxy.windowKey};
  const request = (path:string, stream=false) => fetch(proxy.origin+path,{
    headers,redirect:"error",signal:stream ? signal : AbortSignal.any([signal,AbortSignal.timeout(15000)]),
  });
  let timer:ReturnType<typeof setTimeout> | undefined;
  let watchdog:ReturnType<typeof setTimeout> | undefined;
  let current:HostCatalog|undefined;
  let running = false, dirty = false, stopped = false;
  const refresh = async () => {
    timer = undefined;
    if (running) return;
    running = true;
    try {
      do {
        dirty = false;
        const res = await request("/api/catalog");
        if (!res.ok) throw new Error("catalog-unavailable");
        const rows = catalog(await res.json());
        if(!Number.isSafeInteger(rows.revision)) throw Error("invalid-catalog-version");
        if(!stopped && !signal.aborted && (current?.epoch!==rows.epoch || current.revision<rows.revision)) {
          current=rows;
          publish(rows);
        }
      } while (dirty && !stopped);
    } catch {
      proxy.close();
    } finally { running = false; }
  };
  try {
    const page = await request("/");
    const cookie = page.headers.get("set-cookie")?.split(";")[0];
    await page.body?.cancel();
    if (!cookie?.startsWith("af_token=")) throw new Error("catalog-auth-required");
    headers.cookie = cookie;
    headers.accept = "text/event-stream";
    watchdog = setTimeout(()=>proxy.close(),40000);
    const res = await request("/api/catalog/stream",true);
    if (!res.ok || !res.body) throw new Error("catalog-unavailable");
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (!signal.aborted) {
      const part = await reader.read();
      if (part.done) break;
      watchdog.refresh();
      buffer += part.value;
      const frames = buffer.split("\n\n");
      buffer = frames.pop()!;
      if (buffer.length > 65536) throw new Error("invalid-catalog-frame");
      if (frames.some(frame=>frame.startsWith("data: "))) {
        dirty = true;
        if (!running && !timer) timer = setTimeout(refresh,100);
      }
    }
    if (!signal.aborted) throw new Error("catalog-disconnected");
  } finally {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    proxy.close();
  }
}

export async function deviceRequest(profile:DesktopProfile,action:"capabilities"|"activity",decision?:unknown) {
  const proxy=await openDesktopProxy(profile);
  try {
    const headers:Record<string,string>={[proxy.header]:proxy.windowKey};
    const init={headers,redirect:"error" as const,signal:AbortSignal.timeout(15000)};
    const page=await fetch(proxy.origin,init);
    const cookie=page.headers.get("set-cookie")?.split(";")[0];
    await page.arrayBuffer();
    if(!cookie?.startsWith("af_token="))throw Error("device-auth-required");
    headers.cookie=cookie;
    if(action==="activity") {
      headers["content-type"]="application/json";
      const res=await fetch(proxy.origin+"/api/device-activity",decision?
        {...init,method:"POST",body:JSON.stringify(decision)}:init);
      if(!res.ok) throw Error("activity-unavailable");
      return res.json();
    }
    const res=await fetch(proxy.origin+"/api/combinations",init);
    if(!res.ok) throw Error("capabilities-unavailable");
    return (await res.json() as {name:string;installed:boolean;models:unknown[]}[]).map(h=>({
      name:String(h.name).slice(0,120),installed:h.installed===true,count:h.models.length
    }));
  } finally {proxy.close();}
}

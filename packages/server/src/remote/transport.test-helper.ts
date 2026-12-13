import { directHost, type ConfirmDirect } from "./direct.js";
import { hostname } from "node:os";
import { relayOrigin } from "./device-wire.js";
import { configureHost, disableHost, hostConfig, registry, type Access } from "./registry.js";
import { connectDesktopHost } from "./device-host.js";
import { makeRemoteGateway } from "./gateway.js";

type Args = { origin: string; relayKey: string; label: string; id: string; access: Access };

/** Local process capability only. Never mount on the HTTP server served to paired clients. */
export function remoteManager(dir: string, services: Parameters<typeof makeRemoteGateway>[1],
    summary: () => unknown, catalog: () => unknown, confirm?: ConfirmDirect) {
  let direct: ReturnType<typeof directHost> | undefined;
  let desktop: Awaited<ReturnType<typeof connectDesktopHost>>;
  let mobile: ReturnType<NonNullable<Awaited<ReturnType<typeof makeRemoteGateway>>>["connect"]> | undefined;
  let port: number | undefined;
  let closed = false, busy = false;
  function stop() {
    desktop?.();
    mobile?.();
    desktop = mobile = undefined;
  }
  async function start(boundPort?: number) {
    port = boundPort;
    if (confirm && port !== undefined && !direct) {
      direct = directHost(dir,port,summary,confirm);
      void direct.start();
    }
    const gateway = await makeRemoteGateway(dir, services);
    if (closed) return;
    if (port !== undefined) desktop = await connectDesktopHost(dir, port, "127.0.0.1", summary);
    if (closed) { stop(); return; }
    mobile = gateway?.connect();
  }
  async function manage(action: string, args: Args) {
    if (closed) throw new Error("host-closed");
    const config = hostConfig(dir);
    const devices = config && registry(dir, config);
    if (action === "status") return {
      direct: direct?.status(),
      label: config?.label ?? hostname(), origin: config?.origin, ...desktop?.status(), mobileState: mobile?.status(), catalog: catalog(),
      devices: devices?.list().map(({ id, label, access, expires, pairedAt }) => ({ id, label, access, expires, pairedAt })) ?? [],
    };
    if (action === "test") {
      const start = Date.now();
      const response = await fetch(relayOrigin(args.origin) + "/healthz", { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok || !(await response.json() as { ok?: boolean }).ok) throw new Error("relay-unavailable: 中继未就绪");
      return Date.now() - start;
    }
    if (busy) throw new Error("host-busy");
    if (action === "enable-direct" || action === "disable-direct" || action === "revoke-direct") {
      if (!direct) throw new Error("desktop-required: 需要桌面端才能管理直连");
      busy = true;
      try {
        if (action === "enable-direct") await direct.start(true);
        if (action === "disable-direct") await direct.disable();
        if (action === "revoke-direct") direct.revoke(args.id);
      } finally { busy = false; }
      return;
    }
    if (action === "configure") {
      configureHost(dir, args.origin, args.relayKey || config?.relayKey || "", args.label);
      busy = true;
      try { stop(); await start(port); } finally { busy = false; }
      return;
    }
    if (action === "disable") { stop(); disableHost(dir); return; }
    if (!devices) throw new Error("remote-disabled: 请先开启远程访问");
    if (action === "invite") return devices.invite(args.label, args.access);
    if (action === "revoke") { devices.revoke(args.id); desktop?.revoke(args.id); return; }
    throw new Error("unknown-action");
  }
  return { start, manage, close() { closed = true; direct?.close(); stop(); } };
}

// Exercise the transport primitives in isolation. Never launched by Fabric.
export async function createServer(options:Parameters<typeof import("../app.js").createServer>[0]) {
  const host=await (await import("../app.js")).createServer(options);
  const remote=remoteManager(options.dataDir,host.accountMobile.services,host.summary,()=>({}));
  const address=host.server?.address();
  await remote.start(address && typeof address!=="string"?address.port:undefined);
  return {...host,manage:remote.manage,shutdown(){remote.close();host.shutdown();}};
}

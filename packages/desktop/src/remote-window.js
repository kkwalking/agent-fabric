/** Each host owns an isolated child view. The local window retains the rail and native IPC. */
const { app, WebContentsView, dialog, safeStorage, session, ipcMain, Notification } = require("electron");
const { createHash, randomBytes } = require("node:crypto");
const { existsSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

function remoteWindows({ load, localWindow, refreshMenu, notify }) {
  const windows = new Map(), states = new Map(), checking = new Map(), opening = new Map();
  let group = [];
  let offline = []; // Labels and ids only. Never pass these to the transport.
  let busy = false, closed = false;
  const watchers = new Map(), catalogs = new Map(), hydrated = new Set();
  const privateFile = (p,kind) => join(app.getPath("userData"), "fabric-"+kind+"-"+id(p));
  const queues=new Map();
  function serial(path,job) {
    const work=(queues.get(path)??Promise.resolve()).then(job,job);
    queues.set(path,work);
    const clear=()=>{if(queues.get(path)===work)queues.delete(path);};
    work.then(clear,clear);
    return work;
  }
  async function writePrivate(p, kind, data) {
    const bytes=await safeStorage.encryptStringAsync(JSON.stringify(data));
    if(closed || !group.includes(p))throw Error("device-forgotten");
    if(kind==="catalog" && catalogs.get(p)!==data)return;
    const path = privateFile(p,kind);
    const tmp = path+"."+randomBytes(12).toString("hex");
    try {
      writeFileSync(tmp,bytes,{mode:0o600,flag:"wx"});
      renameSync(tmp,path);
    } finally { rmSync(tmp,{force:true}); }
  }
  async function readPrivate(p,kind) {
    const path = privateFile(p,kind);
    if (!existsSync(path)) return;
    return JSON.parse((await safeStorage.decryptStringAsync(readFileSync(path))).result);
  }
  function catalogFor(p) {
    if (!hydrated.has(p)) {
      hydrated.add(p);
      void readPrivate(p,"catalog").then(entry=>{
        if(entry && !closed && (group.includes(p) || offline.includes(p)) && !catalogs.has(p)){
          catalogs.set(p,entry);
          publish();
        }
      }).catch(error=>console.error("catalog-cache-unavailable",error.message));
    }
    const value = catalogs.get(p);
    if (value && Date.now()-value.at > 24*60*60*1000 && states.get(p)?.state!=="online") {
      catalogs.delete(p);
      rmSync(privateFile(p,"catalog"),{force:true});
      return;
    }
    return value?.rows;
  }
  async function receipt(p, args) {
    if(!group.includes(p))throw Error("device-forgotten");
    const {path, op, key, digest} = args;
    if (typeof path!=="string" || !/^\/api\/(runs|tasks\/[a-zA-Z0-9_-]{1,128}\/continue)$/.test(path)) throw new Error("invalid-message-path");
    const all = await readPrivate(p,"pending") ?? {};
    if (op==="get") return all[path] ?? null;
    if (typeof key!=="string" || !key.startsWith(receiptId(p)+".") || !/^[a-f0-9]{64}\.[a-f0-9-]{36}$/.test(key)) throw new Error("invalid-request-id");
    if (op==="claim") {
      if (all[path] || Object.keys(all).length>=256) throw new Error("outcome-unknown");
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid-message-digest");
      all[path]={key,digest};
    } else if (op==="clear" && all[path]?.key===key) delete all[path];
    else throw new Error("receipt-mismatch");
    await writePrivate(p,"pending",all);
  }
  const send = (channel, data) => {
    const win = localWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  };
  function catalogRows() {
    return [...group,...offline].map(p=>({
      ...status(p),...(offline.includes(p)?{state:"account-offline"}:{}),catalog:catalogFor(p)
    }));
  }
  const publish = () => send("fabric:catalogs", catalogRows());
  function watch(p) {
    if (watchers.has(p) || closed) return;
    const control = new AbortController();
    watchers.set(p,control);
    void load().watchDesktopCatalog(p,control.signal,rows => {
      if (control.signal.aborted) return;
      const entry={at:Date.now(),rows};
      hydrated.add(p);
      catalogs.set(p,entry);
      void writePrivate(p,"catalog",entry).catch(error=>{
        if(!group.includes(p))return;
        states.set(p,{...states.get(p),catalogError:"目录缓存失败 · "+error.message});
        publish();
      });
      publish();
    }).catch(error => {
      if (!control.signal.aborted) {
        states.set(p,{...states.get(p),catalogError:error.message});
        publish();
      }
    }).finally(()=>{ if (watchers.get(p) === control) watchers.delete(p); });
  }
  let selected, generation = 0;
  function hide() {
    generation++;
    if (selected) windows.get(selected)?.win.setVisible(false);
    selected = undefined;
  }
  function dispose(p, erase = true) {
    if (erase) {
      rmSync(privateFile(p,"catalog"),{force:true});
      rmSync(privateFile(p,"pending"),{force:true});
    }
    hydrated.delete(p);
    watchers.get(p)?.abort();
    watchers.delete(p);
    catalogs.delete(p);
    if (selected === p) { hide(); send("fabric:panel",null); }
    windows.get(p)?.win.webContents.close();
  }
  function home() {
    hide();
    send("fabric:panel",null);
    const win = localWindow();
    win?.show();
    if (win?.isMinimized()) win.restore();
    win?.focus();
  }
  const run = (fn) => async () => {
    if (busy) return;
    busy = true;
    try { await fn(); }
    catch (error) { dialog.showErrorBox("AgentFabric 远程设备", error.message); }
    finally { busy = false; refreshMenu(); }
  };
  const saved = () => group;
  const id = p => p.deviceId;
  const receiptId = p => createHash("sha256").update(p.deviceKey).digest("hex");
  const status = p => ({ id: id(p), label: p.label, origin: p.origin, transport:p.transport,
    state: "connecting", ...states.get(p), catalogAt:catalogs.get(p)?.at });
  function probe(p) {
    if (checking.has(p)) return checking.get(p);
    const start = Date.now();
    const previous = states.get(p);
    const job = (async () => {
      let next;
      try {
        const summary = await load().probeDesktop(p);
        if (!Array.isArray(summary.tasks) || !summary.tasks.every(t=>t && typeof t.title === "string" &&
            typeof t.id === "string" && typeof t.status === "string" && typeof t.updatedAt === "string")) {
          throw new Error("invalid-summary");
        }
        next = { tasks: summary.tasks, state: "online", lastSync: Date.now(), latency: Date.now() - start };
      } catch (error) {
        if (closed || !saved().includes(p)) return;
        const state = String(error.message).split(":")[0];
        next = { ...previous, state };
        if (["device-denied","host-identity-mismatch"].includes(state)) {
          next = { state };
          dispose(p);
        }
      }
      if (closed || !saved().includes(p)) return;
      states.set(p, next);
      if (next.state === "online") watch(p);
      publish();
      if (previous && notify()) notifyChanges(p.label, previous, next, task=>run(() => open(p,task))());
    })().finally(() => checking.delete(p));
    checking.set(p, job);
    return job;
  }
  const poll = () => {
    for (const p of saved()) {
      if (group.includes(p) || !["device-denied","host-identity-mismatch"].includes(states.get(p)?.state)) void probe(p);
    }
  };
  ipcMain.handle("fabric:remote", async (event, action, args) => {
    for (const [p, {win, origin}] of windows) {
      if (win.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame ||
          new URL(event.senderFrame.url).origin !== origin) continue;
      if (!saved().includes(p)) throw new Error("device-forgotten");
      if (action === "receipt") return serial(privateFile(p,"pending"),()=>receipt(p,args));
      if(action==="choose-host" && selected===p) {
        send("fabric:choose-host",null);
        return;
      }
      if (action === "home") { if (selected === p) home(); return; }
      if (action === "retry") await probe(p);
      const {label, state, lastSync, latency} = status(p);
      return {label, state, lastSync, latency, clientId:receiptId(p),deviceId:p.deviceId};
    }
    throw new Error("invalid-window");
  });
  async function open(profile, task, action = "new", workspaceId) {
    if (!saved().includes(profile)) throw new Error("device-forgotten");
    hide();
    const ticket = generation;
    if (!windows.has(profile) && !opening.has(profile)) {
      opening.set(profile, create(profile).finally(() => opening.delete(profile)));
    }
    await opening.get(profile);
    const view = windows.get(profile)?.win;
    if (!view || ticket !== generation || closed || !saved().includes(profile)) return;
    selected = profile;
    const win = localWindow();
    win.show();
    win.focus();
    send("fabric:panel",{id:id(profile),task});
    view.webContents.send("fabric:navigate",{ task, action, workspaceId });
  }
  async function create(profile) {
    const link = await load().openDesktopProxy(profile);
    if (closed || !saved().includes(profile)) { link.close(); return; }
    const isolated = session.fromPartition("fabric-remote-" + randomBytes(16).toString("hex"), { cache: false });

    const isWorkbench = (value) => {
      const url = new URL(value);
      return url.origin === link.origin || url.origin === link.origin.replace(/^http:/, "ws:");
    };
    let remote;
    try {
      isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
      isolated.setPermissionCheckHandler(() => false);
      isolated.on("will-download", (event) => event.preventDefault());
      remote = new WebContentsView({
        webPreferences: { preload: join(__dirname, "remote-preload.js"), session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
      });
      remote.setVisible(false);
      localWindow().contentView.addChildView(remote);
      windows.set(profile, { win: remote, origin: link.origin });
      void probe(profile);
      // Protect the local forwarded port against other local pages and apps.
      // The bridge secret belongs to Electron, never to the renderer or remote host.
      isolated.webRequest.onBeforeRequest((details, reply) => {
        if (details.url.startsWith("data:") || details.url.startsWith("blob:")) return reply({});
        reply({ cancel: !isWorkbench(details.url) });
      });
      isolated.webRequest.onBeforeSendHeaders((details, reply) => {
        if (!isWorkbench(details.url)) { reply({ cancel: true }); return; }
        reply({ requestHeaders: { ...details.requestHeaders, [link.header]: link.windowKey } });
      });
      remote.webContents.on("will-navigate", (event, url) => { if (!isWorkbench(url)) event.preventDefault(); });
      remote.webContents.on("will-redirect", (event, url) => { if (!isWorkbench(url)) event.preventDefault(); });
      remote.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      remote.webContents.once("destroyed", () => {
        if (selected === profile) { hide(); send("fabric:panel",null); }
        const owner = localWindow();
        if (owner && !owner.isDestroyed()) owner.contentView.removeChildView(remote);
        windows.delete(profile);
        link.close();
        isolated.webRequest.onBeforeRequest(null);
        isolated.webRequest.onBeforeSendHeaders(null);
        void isolated.clearStorageData().catch(() => {});
      });
      await remote.webContents.loadURL(link.origin);
    } catch (error) {
      remote?.webContents.close();
      link.close();
      throw error;
    }
  }

  async function command(action, args = {}) {

    if (action === "list") return saved().map(status);
    const p = saved().find(profile => id(profile) === args.id);
    if ((action==="capabilities" || action==="activity") && p) return load().deviceRequest(p,action,args.decision);
    if (action === "catalogs") return catalogRows();
    if (action === "hide-panel") { hide(); return; }
    if (action === "panel-bounds" && (!p || selected !== p)) return;
    if (action === "panel-bounds") {
      const view = windows.get(p)?.win;
      if (!view) return;
      const [width,height] = localWindow().getContentSize();
      const zoom = localWindow().webContents.getZoomFactor();
      const x = Math.max(42,Math.round(args.left*zoom));
      if (!Number.isFinite(x) || x >= width) return;
      view.setBounds({x,y:0,width:width-x,height});
      view.setVisible(!args.suspended);
      return;
    }
    if (action === "open" && p) return open(p, args.task,args.action,args.workspaceId);
    if (action === "retry" && p) return probe(p);
    throw new Error("unknown-device");
  }
  const click = (action, args) => () => command(action, args).catch(error => dialog.showErrorBox("AgentFabric", error.message));
  let timer;
  return {
    command,
    accountProfiles(rows, erase=true, cached=[]) {
      if (closed) return;
      let renamed=false;
      const next = rows.map(row=>{
        const existing=group.find(p=>p.deviceId===row.deviceId && p.deviceKey===row.deviceKey && p.route===row.route && p.fingerprint===row.fingerprint);
        if(!existing) return row;
        if(existing.label!==row.label) renamed=true;
        Object.assign(existing,row);
        return existing;
      });
      if (!renamed && offline.length===0 && cached.length===0 && next.length===group.length && next.every((p,i)=>p===group[i])) return;
      for (const p of group) if (!next.includes(p)) { dispose(p,erase && !next.some(r=>id(r)===id(p))); states.delete(p); }
      for(const p of offline) dispose(p,erase && !next.some(r=>id(r)===id(p)));
      offline=cached;
      group=next;
      refreshMenu();
      publish();
      poll();
    },
    start() {
      const tick = () => { try { poll(); } catch (error) { console.error(error.message); } };
      tick();
      refreshMenu();
      timer = setInterval(()=>{tick();if(offline.length)publish();}, 6000);
    },
    menu: () => [
      { label: "本机工作台 / This Mac", click: home },
      ...group.map(p => ({label:p.label,click:click("open",{id:id(p)})})),
    ],
    close() {
      closed = true;
      clearInterval(timer);
      for (const p of saved()) dispose(p,false);
    },
  };
}

function notifyChanges(label, before, next, focus) {
  if (!Notification.isSupported()) return;
  function show(body,task) {
    const note = new Notification({title: "AgentFabric · " + label, body});
    note.on("click", ()=>focus(task));
    note.show();
  }
  if (before.state === "online" && next.state !== "online") show("连接中断 · " + next.state);
  const names = {completed: "已完成", failed: "失败", needs_attention: "等待输入", awaiting_review: "待检查", interrupted: "已中断"};
  if (!before.tasks || next.state !== "online") return;
  for (const task of next.tasks) {
    const old = before.tasks.find(row => row.runId === task.runId);
    if (Object.hasOwn(names, task.status) && old?.status !== task.status && (old || Date.parse(task.updatedAt) >= before.lastSync))
      show(names[task.status] + " · " + task.title,task.id);
  }
}
module.exports = { remoteWindows, notifyChanges };

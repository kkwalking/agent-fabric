/**
 * Desktop shell for AgentFabric — the macOS `.app` entry point.
 *
 * **CommonJS, and it must stay that way.** Electron loads a packaged app's main
 * script through its CommonJS loader; an ESM entry (`"type": "module"` or a
 * `.mjs` main) is silently never executed in a dock-launched app — the process
 * starts, no window appears, and nothing is logged, because no line of the
 * script ran. Plain CommonJS is the one form that runs both unpackaged
 * (`npm run desktop`) and inside the packaged app.
 *
 * Desktop and the LaunchAgent share the packaged runtime, with separate process lifetimes.
 */
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { remoteWindows, notifyChanges } = require("./remote-window.js");
const { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell, safeStorage, powerMonitor, powerSaveBlocker } = require("electron");

// Chromium switches tuned for a long-lived local app rather than a browser
// tab: never go dormant on the renderer (the window must stay interactive even
// while the machine is idle), but keep its caches bounded so a long session
// does not grow without limit.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disk-cache-size", String(128 * 1024 * 1024));

// A GUI process must not inherit "run me as plain Node": with
// `ELECTRON_RUN_AS_NODE` set, Electron runs the main script on Node — no window
// system, no Electron API. Clearing it here is always correct: nothing in this
// design starts a Node child process.
delete process.env.ELECTRON_RUN_AS_NODE;

/** Loopback host. The bundled server is never exposed beyond the machine. */
const HOST = "127.0.0.1";

/**
 * Renderer → native macOS folder chooser for "New workspace".
 *
 * The directory field stays a plain text input on the web, but the desktop
 * window gets the real NSOpenPanel: choosing a folder is a native action on
 * macOS, and a web autocomplete is a poor substitute for it. Only the app's
 * own loopback page may call this.
 */
ipcMain.handle("agentfabric:pick-directory", async (event, defaultPath) => {
  assertLocal(event);
  const options = {
    properties: ["openDirectory", "createDirectory"],
    defaultPath:
      typeof defaultPath === "string" && defaultPath.trim() ? defaultPath : undefined,
  };
  const owner = BrowserWindow.fromWebContents(event.sender);
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
});

/**
 * Where the app's runtime files are.
 *
 * Packaged: they are `extraResources` in `Contents/Resources` (`backend/`,
 * `web/`), not inside `app.asar` — a native module cannot be required from an
 * asar and the server bundle resolves `node-pty` next to itself. Unpackaged
 * (`npm run desktop`): the same files sit in the package directory.
 */
const bundled = app.isPackaged ? process.resourcesPath : join(__dirname, "..");
const backendEntry = join(bundled, "backend", "server.cjs");
const webDir = join(bundled, "web");
const daemon = require(join(app.isPackaged?bundled:join(bundled,".."),"daemon","index.cjs"));
const isDaemon=process.argv.includes("--fabric-daemon");
const ephemeral=process.env.FABRIC_EPHEMERAL==="1";
const managed=app.isPackaged && !process.env.AGENTFABRIC_DATA_DIR && process.execPath.startsWith("/Applications/");
const home=app.getPath("home");
const uiData=app.getPath("userData");
/** `~/.fabric` by default: the same directory the CLI and `npm run dev` use. */
const dataDir = process.env.AGENTFABRIC_DATA_DIR ?? join(app.getPath("home"), ".fabric");

if(isDaemon){
  const profile=join(dataDir,"runtime","electron");
  mkdirSync(profile,{recursive:true,mode:0o700});
  app.setPath("userData",profile);
  app.setPath("sessionData",profile);
  app.dock?.hide();
}

/** One window at a time: a second launch focuses the running one. */
let mainWindow = null;
const remote = remoteWindows({ load: () => require(backendEntry), localWindow: () => mainWindow, refreshMenu: buildMenu, notify: () => preferences.notifications });

/** The running in-process server, so a configuration restart can replace it. */
let backend = null;
const preferencePath = () => join(uiData, "host-preferences.json");
let preferences = { login:true, background: false, awake: true, notifications: true };
let lastSummary, blocker;
function assertLocal(event) {
  if (!backend || event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== `http://${HOST}:${backend.port}`) throw new Error("local-window-required");
}
function monitor() {
  if (!backend || quitting) return;
  const next = { ...backend.server.summary(), state: "online", lastSync: Date.now() };
  if ((isDaemon||ephemeral) && preferences.awake && next.active) {
    if (blocker === undefined) blocker = powerSaveBlocker.start("prevent-app-suspension");
  } else if (blocker !== undefined) {
    powerSaveBlocker.stop(blocker);
    blocker = undefined;
  }
  if (!isDaemon && lastSummary && preferences.notifications) notifyChanges("本机", lastSummary, next, () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
  lastSummary = next;
}
const drafts=new Map();
ipcMain.on("fabric:draft",(event,key,value)=>{
  event.returnValue=null;
  assertLocal(event);
  if(typeof key!=="string" || key.length>512)return;
  if(value===null)drafts.delete(key);
  else if(typeof value==="string")drafts.set(key,value);
  event.returnValue=drafts.get(key)??null;
});
ipcMain.handle("fabric:manage", async (event, action, args = {}) => {
  assertLocal(event);
  if (action.startsWith("account-")) return backend.account.command(action,args);
  if(action==="local-request-id")return require("node:crypto").createHash("sha256").update(dataDir).digest("hex");
  if(action==="daemon-logs")return shell.openPath(join(home,"Library/Logs/AgentFabric"));
  if(action==="daemon-stop" || action==="daemon-restart"){
    if(ephemeral)throw Error("daemon-unavailable");
    const verb=action.slice(7);
    if(args.force && dialog.showMessageBoxSync({type:"warning",message:"强制停止将中断本机活动任务",buttons:["取消","确认中断"],cancelId:0})!==1) return;
    await daemon.call(dataDir,verb,{force:args.force===true});
    if(verb==="stop")app.quit();
    else if(!managed || !preferences.login){
      setTimeout(()=>void daemon.connect({root:dataDir,binary:process.execPath,home,automatic:false,
        packaged:app.isPackaged,version:app.getVersion()}).catch(e=>dialog.showErrorBox("后台服务",e.message)),900);
    }
    return;
  }
  if (["catalogs","activity","capabilities","receipt","link-status","open","retry","list"].includes(action)) return remote.command(action, args);
  if (action === "overview") return { local: backend.server.summary(), hosts: await remote.command("list") };
  if (action === "preferences") {
    if (managed && typeof args.login==="boolean") daemon.register(process.execPath,home,args.login,false);
    const next = { ...preferences };
    for (const key of ["login","background","awake","notifications"]) if (typeof args[key] === "boolean") next[key] = args[key];
    writeFileSync(preferencePath(), JSON.stringify(next), {mode: 0o600});
    preferences = next;
    if(!ephemeral)await daemon.call(dataDir,"preferences",next);
    monitor();
    return;
  }
  if (action === "status") return { label: require("node:os").hostname(),
    preferences, daemon:ephemeral?null:await daemon.call(dataDir,"status") };
  throw new Error("unknown-device-action");
});

/**
 * Window geometry is remembered between launches: a desktop app that forgets
 * where the user put it (and how big) is the first thing people complain about.
 */
const windowStateFile = () => join(app.getPath("userData"), "window-state.json");

/** The remembered size and position, validated against the current screens. */
function lastBounds() {
  try {
    const saved = JSON.parse(require("node:fs").readFileSync(windowStateFile(), "utf8"));
    const { width, height, x, y } = saved;
    if (![width, height].every((n) => Number.isFinite(n) && n >= 960)) return { width: 1440, height: 900 };
    // A window restored onto a monitor that is no longer attached would be
    // invisible; only keep the position if a screen still covers it.
    const onScreen = screen.getAllDisplays().some(({ workArea }) =>
      Number.isFinite(x) && Number.isFinite(y) && x >= workArea.x && y >= workArea.y &&
      x < workArea.x + workArea.width && y < workArea.y + workArea.height
    );
    return onScreen ? { width, height, x, y } : { width, height };
  } catch {
    return { width: 1440, height: 900 };
  }
}

function rememberBounds(win) {
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    const { width, height, x, y } = win.getNormalBounds();
    writeFileSync(windowStateFile(), JSON.stringify({ width, height, x, y }));
  } catch {
    /* geometry is a convenience; failing to store it must not block quitting */
  }
}

/**
 * The application menu.
 *
 * `before-input-event` alone is not enough: the standard Edit items are what
 * make macOS show the shortcuts and route them through the focused element
 * (including the terminal's hidden textarea), and without an app menu there is
 * no way to reach the developer tools or to Quit from the menu bar at all.
 */
function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "toggleDevTools" },
        { role: "togglefullscreen" },
      ],
    },
    { label: "设备 / Devices", submenu: remote.menu() },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Cmd+<key> → the webContents command that performs it. */
const EDIT_SHORTCUTS = {
  a: "selectAll",
  c: "copy",
  v: "paste",
  x: "cut",
  z: "undo",
  y: "redo",
};
/** Set while quitting so the window's `close` handler stops asking. */
let quitting = false;

/**
 * A port nothing is listening on, so a stale dev server on the default port
 * cannot make the app fail to start. Released before the server binds it; the
 * window that follows makes a race practically impossible, and a bind failure
 * surfaces in the error dialog instead of a blank window.
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = require("node:net").createServer();
    probe.once("error", reject);
    probe.listen(0, HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startBackend(publish,restart) {
  mkdirSync(dataDir, { recursive: true });
  const fs=require("node:fs");
  const portFile=join(dataDir,"runtime","port");
  let port=await freePort();
  if(!ephemeral && fs.existsSync(portFile)){
    const preferred=Number(fs.readFileSync(portFile,"utf8"));
    if(Number.isInteger(preferred)&&preferred>1024&&preferred<=65535){
      port=await new Promise(resolve=>{
        const test=require("node:net").createServer();
        test.once("error",()=>resolve(port));
        test.listen(preferred,HOST,()=>test.close(()=>resolve(preferred)));
      });
    }
  }
  // Loaded only now: the bundle is large, and a failure here should reach the
  // error dialog below instead of killing the process before there is one.
  const { createServer,deviceRouter } = require(backendEntry);
  const router=deviceRouter();
  const server = await createServer({
    router,
    dataDir,
    staticDir: webDir,
    hookBaseUrl: `http://${HOST}:${port}/kanban-hooks/ingest`,
    // `port` makes the server bind and resolve only once it accepts
    // connections; without it the handle has no HTTP server at all.
    port,
    // Applying an edited configuration file means a restart: the listen address
    // and every value read once at boot come from the fresh server. The old one
    // is torn down first (its `shutdown` kills the work it started). Scheduled
    // off the request rather than run inside it, so the apply response is sent
    // before the server handling it goes away.
    restart,
    // Straight to stderr: `console.log` is exactly what the server wraps to
    // hand us this line, so calling it back would recurse.
    onLog: (line) => process.stderr.write(`[server] ${line}\n`),
  });
  if(!ephemeral)writeFileSync(portFile,String(port),{mode:0o600});
  const vault = {
    async encryptString(value) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error("keychain-unavailable");
      return safeStorage.encryptStringAsync(value);
    },
    async decryptString(bytes) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error("keychain-unavailable");
      return (await safeStorage.decryptStringAsync(bytes)).result;
    },
  };
  process.env.FABRIC_DESKTOP_VERSION = app.getVersion();
  const account = require(backendEntry).accountClient(dataDir,port,server.summary,vault,(rows,...rest)=>{router.update(rows);publish(rows,...rest);},server.accountMobile);
  // Explicit, one-shot unattended enrollment. Approval is always separate.
  if(process.argv.includes("--enroll-device")){
    const fs=require("node:fs");
    const file=join(dataDir,"enroll-device.json");
    if(fs.existsSync(file)){
      try {
        const st=fs.lstatSync(file);
        if(!st.isFile() || st.uid!==process.getuid() || (st.mode&0o077)!==0 || Date.now()-st.mtimeMs>300000) throw Error("invalid-enrollment-file");
        const input=JSON.parse(fs.readFileSync(file,"utf8"));
        fs.unlinkSync(file);
        void account.command("account-login",input).catch(e=>console.error("device-enrollment-failed",e.message));
      } catch(error){console.error("device-enrollment-failed",error.message);}
    }
  }
  return { server, port, account, secret:router.secret };
}

function preferencesFromDisk(){
  const fs=require("node:fs");
  if(fs.existsSync(preferencePath()))Object.assign(preferences,JSON.parse(fs.readFileSync(preferencePath(),"utf8")));
}
async function runService(){
  preferencesFromDisk();
  const service=await daemon.serve({root:dataDir,start:startBackend,version:app.getVersion(),
    preferences:next=>Object.assign(preferences,next),exit:code=>app.exit(code)});
  backend=service.backend;
  powerMonitor.on("resume",()=>backend.account.resume());
  powerMonitor.on("unlock-screen",()=>backend.account.resume());
  setInterval(monitor,4000).unref();
  process.once("SIGTERM",()=>service.stop());
  process.once("SIGINT",()=>service.stop());
}
async function attach(){
  if(ephemeral)return startBackend(remote.accountProfiles,()=>app.relaunch());
  const options={binary:process.execPath,root:dataDir,home,version:app.getVersion(),packaged:app.isPackaged,
    automatic:managed && preferences.login};
  let state=await daemon.connect(options);
  remote.accountProfiles(state.profiles,state.erase,state.cached);
  let polling=false;
  setInterval(async()=>{
    if(polling||quitting)return;
    polling=true;
    try{
      const next=await daemon.call(dataDir,"snapshot");
      if(next.protocol!==2 || next.version!==app.getVersion()) throw Error("protocol-incompatible");
      const changed=next.instanceId!==state.instanceId;
      state=next;
      remote.accountProfiles(next.profiles,next.erase,next.cached);
      if(changed && mainWindow){
        const old=new URL(mainWindow.webContents.getURL());
        await mainWindow.loadURL("http://"+HOST+":"+state.port+old.pathname);
      }
    }catch(error){
      remote.accountProfiles([],false,state.profiles.map(({deviceId,label})=>({deviceId,label})));
      if(!["ENOENT","ECONNREFUSED"].includes(error.code))console.error(error.message);
    }finally{polling=false;}
  },1000).unref();
  return {get secret(){return state.secret;},get port(){return state.port;},server:{summary:()=>state.summary},
    account:{command:(action,args)=>daemon.call(dataDir,action,args),
      resume:()=>daemon.call(dataDir,"resume").catch(e=>console.error(e.message))}};
}

async function createWindow(url) {
  const win = new BrowserWindow({
    // The app reopens at the size it was last used; first run uses these.
    ...lastBounds(),
    minWidth: 960,
    minHeight: 600,
    title: "AgentFabric",
    // The web UI is light; painting the window in its background colour means
    // the first frame is the app's own surface, not a black flash.
    backgroundColor: "#ffffff",
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: join(__dirname, "preload.js"),
    },
  });
  mainWindow = win;
  win.webContents.session.webRequest.onBeforeSendHeaders((details,reply)=>{
    const u=new URL(details.url);
    if(details.webContentsId===win.webContents.id && u.host===HOST+":"+backend?.port &&
       u.pathname.startsWith("/api/device-proxy/") && ["xhr","webSocket","other"].includes(details.resourceType)){
      details.requestHeaders["x-fabric-desktop"]=backend.secret;
    }
    reply({requestHeaders:details.requestHeaders});
  });

  // Show only once the first frame is ready, so the window never appears as an
  // empty white box while the UI chunk is still loading.
  win.once("ready-to-show", () => win.show());

  // Standard macOS editing shortcuts. The window has no menu bar entries for
  // them (there is no application menu with Edit roles yet), so without this
  // Cmd+C / Cmd+V / Cmd+A do nothing inside inputs — the most common thing a
  // user tries in a terminal or a task composer.
  win.webContents.on("before-input-event", (event, input) => {
    // Shift variants belong to the page (e.g. Cmd+Shift+V is "paste and match
    // style" in some apps; here they should not be hijacked).
    if (input.type !== "keyDown" || !input.meta || input.shift) return;
    const command = EDIT_SHORTCUTS[input.key.toLowerCase()];
    if (!command) return;
    event.preventDefault();
    win.webContents[command]();
  });
  const restrict = (event, target) => {
    if (new URL(target).origin !== `http://${HOST}:${backend?.port}`) event.preventDefault();
  };
  win.webContents.on("will-navigate", restrict);
  win.webContents.on("will-redirect", restrict);
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    void shell.openExternal(target);
    return { action: "deny" };
  });
  win.on("close", (event) => {
    if (!quitting) rememberBounds(win);
    if (quitting) return;
    event.preventDefault();
    if (preferences.background) win.hide();
    else app.quit();
  });
  await win.loadURL(url);
  return win;
}

async function boot() {
  try {
    backend = await attach();
    const { port } = backend;
    console.log(`[desktop] server listening on ${HOST}:${port}`);
    await createWindow(`http://${HOST}:${port}`);
  } catch (err) {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    // A Dock launch has no terminal: without this file the failure only exists
    // in a dialog there is no way to copy text out of.
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, "desktop-startup.log"), `${new Date().toISOString()}\n${message}\n`);
    } catch {
      /* the dialog still reports it */
    }
    dialog.showErrorBox("AgentFabric 启动失败", `${message}\n\n数据目录：${dataDir}`);
    app.exit(1);
  }
}

if (isDaemon) {
  app.on("activate",()=>{
    if(managed && backend)require("node:child_process").spawn(process.execPath,[],{detached:true,stdio:"ignore"}).unref();
  });
  app.on("window-all-closed",()=>{});
  app.whenReady().then(runService).catch(error=>{console.error(error);app.exit(1);});
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    mainWindow?.show();
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on("activate", () => { mainWindow?.show(); mainWindow?.focus(); });
  app.whenReady().then(async () => {
    const fs = require("node:fs");
    if (fs.existsSync(preferencePath())) {
      try { Object.assign(preferences, JSON.parse(fs.readFileSync(preferencePath(), "utf8"))); }
      catch (error) { dialog.showErrorBox("host-preferences-invalid", error.message); }
    }
    buildMenu();
    await boot();
    remote.start();
    const resume=()=>backend?.account.resume();
    powerMonitor.on("resume",resume);
    powerMonitor.on("unlock-screen",resume);
    monitor();
    setInterval(monitor, 4000).unref();
  });
  app.on("before-quit", () => {
    quitting=true;
    remote.close();
    if(ephemeral) {backend?.account.close();backend?.server.shutdown();}
  });
  app.on("window-all-closed", () => app.quit());
}

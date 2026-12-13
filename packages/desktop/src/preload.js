/**
 * Renderer bridge for the desktop window.
 *
 * The web UI is the same page in a browser and in the packaged app; this
 * preload adds only the things a browser cannot do. Keep it a CommonJS file —
 * a sandboxed Electron preload is loaded as plain JavaScript, not as an ES
 * module.
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agentfabric", {
  /** Opens the native macOS folder chooser; resolves to null when cancelled. */
  pickDirectory: (defaultPath) => ipcRenderer.invoke("agentfabric:pick-directory", defaultPath),
});

contextBridge.exposeInMainWorld("fabricDevice", {
  remote: /^\/devices\/[a-f0-9]{64}\//.test(location.pathname),
  onCatalogs: (fn) => {
    const listener = (_event, value) => fn(value);
    ipcRenderer.on("fabric:catalogs", listener);
    return () => ipcRenderer.removeListener("fabric:catalogs", listener);
  },
  draft:(key,value)=>ipcRenderer.sendSync("fabric:draft",key,value),
  onNavigate:fn=>{
    const listener=(_event,cmd)=>fn(cmd);
    ipcRenderer.on("fabric:navigate",listener);
    return ()=>ipcRenderer.removeListener("fabric:navigate",listener);
  },
  manage: (action, args) => ipcRenderer.invoke("fabric:manage", action, args),
});

// No local administration, native filesystem access or general-purpose IPC in this partition.
const { contextBridge, ipcRenderer } = require("electron");
let pending, navigate;
ipcRenderer.on("fabric:navigate", (_event, command) => {
  if (navigate) navigate(command);
  else pending = command;
});
contextBridge.exposeInMainWorld("fabricDevice", {
  remote: true,
  receipt: args => ipcRenderer.invoke("fabric:remote","receipt",args),
  status: () => ipcRenderer.invoke("fabric:remote", "status"),
  retry: () => ipcRenderer.invoke("fabric:remote", "retry"),
  chooseHost: () => ipcRenderer.invoke("fabric:remote", "choose-host"),
  home: () => ipcRenderer.invoke("fabric:remote", "home"),
  onNavigate: (fn) => {
    navigate = fn;
    if (pending) { fn(pending); pending = undefined; }
    return () => { navigate = undefined; };
  },
});

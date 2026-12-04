/** A remote host is a second, isolated workbench, never a navigation of the local privileged renderer. */
const { app, BrowserWindow, clipboard, dialog, safeStorage, session } = require("electron");
const { createHash, randomBytes } = require("node:crypto");
const { existsSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

function remoteWindows({ load, localWindow, refreshMenu }) {
  const profilePath = () => join(app.getPath("userData"), "remote-device.v1");
  let win = null;
  let busy = false;
  let candidate;
  const saved = () => existsSync(profilePath());
  const storage = () => {
    if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === "basic_text") {
      throw new Error("设备凭据无法安全保存，请先解锁系统钥匙串。");
    }
  };
  const run = (fn) => async () => {
    if (busy) return;
    busy = true;
    try { await fn(); }
    catch (error) { dialog.showErrorBox("AgentFabric 远程设备", error.message); }
    finally { busy = false; refreshMenu(); }
  };
  async function open(profile) {
    if (win && !win.isDestroyed()) { win.focus(); return; }
    const link = await load().openDesktopProxy(profile);
    const isolated = session.fromPartition("fabric-remote-" + randomBytes(16).toString("hex"), { cache: false });
    const remoteTitle = "AgentFabric · " + profile.label + "（远程）";
    const isWorkbench = (value) => {
      const url = new URL(value);
      return url.origin === link.origin || url.origin === link.origin.replace(/^http:/, "ws:");
    };
    try {
      isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
      isolated.setPermissionCheckHandler(() => false);
      isolated.on("will-download", (event) => event.preventDefault());
      const remote = win = new BrowserWindow({
        width: 1440, height: 900, minWidth: 960, minHeight: 600, show: false, title: remoteTitle,
        webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
      });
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
      remote.on("page-title-updated", (event) => { event.preventDefault(); remote.setTitle(remoteTitle); });
      remote.on("closed", () => {
        if (win === remote) win = null;
        link.close();
        isolated.webRequest.onBeforeRequest(null);
        isolated.webRequest.onBeforeSendHeaders(null);
        void isolated.clearStorageData().catch(() => {});
      });
      await remote.loadURL(link.origin);
      if (!remote.isDestroyed()) remote.show();
    } catch (error) {
      win?.destroy();
      link.close();
      throw error;
    }
  }

  return {
    menu: () => [
      { label: "本机工作台 / This Mac", click: () => { localWindow()?.restore(); localWindow()?.focus(); } },
      { label: "打开已配对的主机… / Open Paired Host…", enabled: saved(), click: run(async () => {
        storage();
        const profile = JSON.parse(safeStorage.decryptString(readFileSync(profilePath())));
        await open(profile);
      }) },
      { label: "从剪贴板配对… / Pair from Clipboard…", enabled: !saved(), click: run(async () => {
        storage();
        const code = clipboard.readText().trim();
        const api = load();
        const endpoint = api.parseDesktopInvite(code);
        const result = await dialog.showMessageBox(localWindow(), {
          type: "warning", buttons: ["配对", "取消"], defaultId: 1, cancelId: 1,
          message: `连接 ${endpoint.label}？`,
          detail: `Relay：${endpoint.origin}\n请确认配对码是你在目标设备生成的。配对后的 App 可像在主机本地一样操作任务、文件和设置。`,
        });
        if (result.response !== 0) return;
        const digest = createHash("sha256").update(code).digest("hex");
        if (candidate?.digest !== digest) candidate = { digest, deviceKey: randomBytes(32).toString("hex") };
        const profile = await api.pairDesktop(code, candidate.deviceKey);
        const temporary = profilePath() + "." + randomBytes(12).toString("hex");
        try {
          writeFileSync(temporary, safeStorage.encryptString(JSON.stringify(profile)), { mode: 0o600, flag: "wx" });
          renameSync(temporary, profilePath());
        } finally { rmSync(temporary, { force: true }); }
        candidate = undefined;
        await open(profile);
      }) },
      { label: "忘记配对 / Forget Paired Host", enabled: saved(), click: run(async () => {
        const { response } = await dialog.showMessageBox(localWindow(), {
          type: "warning", buttons: ["忘记", "取消"], defaultId: 1, cancelId: 1,
          message: "从本机移除配对？", detail: "这不会停止远端任务。若要撤销这台设备的访问，请在主机上关闭遥控或重新生成配对码。",
        });
        if (response !== 0) return;
        win?.destroy();
        rmSync(profilePath(), { force: true });
      }) },
    ],
    close: () => win?.destroy(),
  };
}
module.exports = { remoteWindows };

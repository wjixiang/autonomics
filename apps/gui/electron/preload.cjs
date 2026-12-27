const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("autonomicsBrowser", {
  setActive: (tabId, active) => ipcRenderer.send("browser:activity", tabId, active),
  setBounds: (tabId, bounds) => ipcRenderer.send("browser:bounds", tabId, bounds),
  setTheme: (mode) => ipcRenderer.send("browser:theme", mode),
  command: (tabId, action, address, initialProfileId) =>
    ipcRenderer.invoke("browser:command", tabId, action, address, initialProfileId),
  profiles: (action, value) => ipcRenderer.invoke("browser:profiles", action, value),
  downloads: (action, id) => ipcRenderer.invoke("browser:downloads", action, id),
  onDownloadsUpdated: (listener) => {
    const receive = (_event, entries) => listener(entries);
    ipcRenderer.on("browser:downloads-updated", receive);
    return () => ipcRenderer.removeListener("browser:downloads-updated", receive);
  },
  onFocusAddress: (listener) => {
    const receive = (_event, tabId) => listener(tabId);
    ipcRenderer.on("browser:focus-address", receive);
    return () => ipcRenderer.removeListener("browser:focus-address", receive);
  },
  onOpenFind: (listener) => {
    const receive = (_event, tabId) => listener(tabId);
    ipcRenderer.on("browser:open-find", receive);
    return () => ipcRenderer.removeListener("browser:open-find", receive);
  },
  library: (tabId, url, pdfUrl) => ipcRenderer.invoke("browser:library", tabId, url, pdfUrl),
  snapshot: (tabId, pickElement) => ipcRenderer.invoke("browser:snapshot", tabId, pickElement),
  onOpen: (listener) => {
    const receive = (_event, request) => listener(request);
    ipcRenderer.on("browser:open", receive);
    return () => ipcRenderer.removeListener("browser:open", receive);
  },
  subscribe: (listener) => {
    const receive = (_event, tabId, state) => listener(tabId, state);
    ipcRenderer.on("browser:state", receive);
    return () => ipcRenderer.removeListener("browser:state", receive);
  },
});

contextBridge.exposeInMainWorld("autonomicsDesktop", {
  openExternalLink: (address) => ipcRenderer.invoke("desktop:open-external-link", address),
  saveFile: (filename, bytes) => ipcRenderer.invoke("desktop:save-file", filename, bytes),
  openAcpWorkspaceFile: (workspaceId, path, action) =>
    ipcRenderer.invoke("desktop:open-acp-workspace-file", workspaceId, path, action),
  pickFolder: (title) => ipcRenderer.invoke("desktop:pick-folder", title),
  getProcessMetrics: () => ipcRenderer.invoke("desktop:process-metrics"),
});

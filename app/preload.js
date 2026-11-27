const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("lyusic", {
    status: () => ipcRenderer.invoke("status"),
    install: opts => ipcRenderer.invoke("install", opts),
    onStep: fn => ipcRenderer.on("step", (_e, step) => fn(step)),
    openExternal: url => ipcRenderer.invoke("openExternal", url),
    openSpotify: () => ipcRenderer.invoke("openSpotify"),
});

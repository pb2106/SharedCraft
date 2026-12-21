import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("sharedcraft", {
  getConfig: () => ipcRenderer.invoke("sharedcraft:get-config"),
  saveConfig: (partial: Record<string, unknown>) =>
    ipcRenderer.invoke("sharedcraft:save-config", partial),
  acceptEula: (accepted: boolean) => ipcRenderer.invoke("sharedcraft:accept-eula", accepted),
  openEulaLink: () => ipcRenderer.invoke("sharedcraft:open-external", "https://aka.ms/MinecraftEULA"),
  startSession: () => ipcRenderer.invoke("sharedcraft:start-session"),
  stopSession: () => ipcRenderer.invoke("sharedcraft:stop-session"),
  onLog: (callback: (event: unknown) => void) => {
    ipcRenderer.on("sharedcraft:log", (_ev, data) => callback(data));
  },
  onProgress: (callback: (event: unknown) => void) => {
    ipcRenderer.on("sharedcraft:progress", (_ev, data) => callback(data));
  },
});

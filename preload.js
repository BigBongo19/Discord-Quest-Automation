const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAuth", {
  openLogin: () => ipcRenderer.invoke("discord-login"),
  getSavedToken: () => ipcRenderer.invoke("get-saved-token"),
  logout: () => ipcRenderer.invoke("discord-logout"),
  onTokenReceived: (callback) =>
    ipcRenderer.on("token-received", (_, token) => callback(token)),
});

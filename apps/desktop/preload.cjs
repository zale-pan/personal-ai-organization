"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const ALLOWED_PURPOSES = new Set(["project", "backup", "restore"]);

const desktopAPI = Object.freeze({
  bootstrap: () => ipcRenderer.invoke("desktop:bootstrap"),
  saveAppearance: (appearance) => ipcRenderer.invoke("desktop:appearance:save", appearance),

  pickDirectory: (purpose) => {
    if (!ALLOWED_PURPOSES.has(purpose)) {
      return Promise.resolve({
        ok: false,
        code: "DESKTOP_INVALID_INPUT",
        message: "invalid directory picker purpose",
      });
    }
    return ipcRenderer.invoke("desktop:pickDirectory", { purpose });
  },

  draft: Object.freeze({
    read: (params) => ipcRenderer.invoke("desktop:draft:read", params),
    write: (params) => ipcRenderer.invoke("desktop:draft:write", params),
    onFlushRequest: (handler) => {
      if (typeof handler !== "function") {
        return () => {};
      }
      const listener = (_event, payload) => {
        const requestId = payload && typeof payload.requestId === "string" ? payload.requestId.trim() : "";
        if (!requestId) return;
        Promise.resolve()
          .then(() => handler())
          .then(
            (res) => ({
              requestId,
              ok: Boolean(res && res.ok !== false),
              dirty: Boolean(res && res.dirty),
              pendingMessages: Boolean(res && res.pendingMessages),
              saved: Boolean(res && res.saved),
              error: res && typeof res.error === "string" ? res.error : undefined,
            }),
            (err) => ({
              requestId,
              ok: false,
              dirty: true,
              saved: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          )
          .then((reply) => ipcRenderer.invoke("desktop:draft:flush-reply", reply))
          .catch(() => {
            // main process may have already timed out or closed
          });
      };
      ipcRenderer.on("desktop:draft:flush-request", listener);
      return () => {
        ipcRenderer.removeListener("desktop:draft:flush-request", listener);
      };
    },
  }),

  recent: Object.freeze({
    list: () => ipcRenderer.invoke("desktop:recent:list"),
    resume: () => ipcRenderer.invoke("desktop:recent:resume"),
    marks: (params) => ipcRenderer.invoke("desktop:recent:marks", params),
    record: (params) => ipcRenderer.invoke("desktop:recent:record", params),
  }),

  quit: Object.freeze({
    request: (params) => ipcRenderer.invoke("desktop:quit:request", params),
  }),

  state: Object.freeze({
    getStatus: () => ipcRenderer.invoke("desktop:state:status"),
  }),

  credentials: Object.freeze({
    status: () => ipcRenderer.invoke("desktop:credentials:status"),
    save: (params) => ipcRenderer.invoke("desktop:credentials:save", params),
    clear: (params) => ipcRenderer.invoke("desktop:credentials:clear", params),
  }),

  setTitleBarTheme: (theme) => ipcRenderer.invoke("desktop:set-title-bar-theme", theme),
});

contextBridge.exposeInMainWorld("desktopAPI", desktopAPI);

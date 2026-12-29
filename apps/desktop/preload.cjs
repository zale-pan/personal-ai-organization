"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

const ALLOWED_PURPOSES = new Set(["project", "backup", "restore"]);

// The renderer subscribes while the welcome surface is mounted. It cannot
// supply a path, a File, or a synthetic event to the native resolver.
function onProjectDrop(listener) {
  if (typeof listener !== "function") return;
  let alive = true;
  let checking = false;
  const drop = async event => {
    if (!event.isTrusted || !event.target?.closest?.("[data-project-drop]")) return;
    event.preventDefault();
    if (checking) return;
    const data = event.dataTransfer;
    const invalid = { ok: false, message: "请只拖入一个本地项目文件夹。" };
    if (!data || data.files.length !== 1 || data.items.length !== 1 || data.items[0]?.kind !== "file" ||
        data.types.some(type => type !== "Files")) {
      listener(invalid);
      return;
    }
    checking = true;
    listener({ checking: true });
    try {
      const path = webUtils.getPathForFile(data.files[0]);
      const result = path ? await ipcRenderer.invoke("desktop:project:drop", path) : invalid;
      if (alive) listener(result);
    } catch { if (alive) listener(invalid); }
    finally { checking = false; }
  };
  window.addEventListener("drop", drop, true);
  return () => {
    alive = false;
    window.removeEventListener("drop", drop, true);
  };
}

const desktopAPI = Object.freeze({
  initialTheme: process.argv.includes("--atelier-theme=light") ? "light"
    : process.argv.includes("--atelier-theme=system") ? "system" : "dark",
  bootstrap: () => ipcRenderer.invoke("desktop:bootstrap"),
  ...(process.platform === "win32" && typeof webUtils?.getPathForFile === "function" ? { onProjectDrop } : {}),
  saveAppearance: (appearance) => ipcRenderer.invoke("desktop:appearance:save", appearance),
  reviewProgress: (params) => ipcRenderer.invoke("desktop:review:progress", params),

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
    remove: (params) => ipcRenderer.invoke("desktop:recent:remove", params),
    marks: (params) => ipcRenderer.invoke("desktop:recent:marks", params),
    messageMarks: (params) => ipcRenderer.invoke("desktop:recent:message-marks", params),
    away: (params) => ipcRenderer.invoke("desktop:recent:away", params),
    inbox: (params) => ipcRenderer.invoke("desktop:recent:inbox", params),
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

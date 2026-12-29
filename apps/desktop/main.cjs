"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const childProcess = require("node:child_process");
const path = require("node:path");
const { DesktopServiceHost } = require("./service-host.cjs");
const { DesktopStateStore, canonicalizePath, isValidExpectedRevision, validInboxChange } = require("./state-store.cjs");
const {
  DesktopCredentialsStore,
  validateCredentialSaveRequest,
  validateCredentialClearRequest,
} = require("./credentials-store.cjs");

const ALLOWED_DIR_PURPOSES = new Set(["project", "backup", "restore"]);

function isAllowedNavigationUrl(targetUrl, serviceOrigin) {
  if (typeof targetUrl !== "string" || typeof serviceOrigin !== "string" || !serviceOrigin) {
    return false;
  }
  try {
    const parsed = new URL(targetUrl);
    return parsed.origin === serviceOrigin && parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function validateIpcSender(event, mainWindow, serviceOrigin) {
  if (!event || !mainWindow || (typeof mainWindow.isDestroyed === "function" && mainWindow.isDestroyed())) {
    return { ok: false, code: "DESKTOP_INVALID_SENDER", message: "main window unavailable" };
  }
  if (event.sender !== mainWindow.webContents) {
    return { ok: false, code: "DESKTOP_INVALID_SENDER", message: "IPC sender is not main window" };
  }
  if (!event.senderFrame || event.senderFrame !== mainWindow.webContents.mainFrame) {
    return { ok: false, code: "DESKTOP_INVALID_SENDER", message: "subframe IPC call rejected" };
  }
  const frameUrl = typeof event.senderFrame.url === "string" ? event.senderFrame.url : "";
  if (!isAllowedNavigationUrl(frameUrl, serviceOrigin)) {
    return { ok: false, code: "DESKTOP_INVALID_SENDER", message: "untrusted sender origin rejected" };
  }
  return { ok: true };
}

function validatePickDirectoryRequest(payload) {
  if (!payload || typeof payload !== "object" || !ALLOWED_DIR_PURPOSES.has(payload.purpose)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid directory purpose" };
  }
  return { ok: true, purpose: payload.purpose };
}

// A mapped network drive has a normal drive letter. Check it before even
// probing the path. Only a validated drive root reaches the fixed command.
function localDrive(root) {
  const windows = process.env.SystemRoot;
  if (process.platform !== "win32" || !/^[a-z]:\\$/i.test(root) || !windows) return "unknown";
  const program = path.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise(resolve => {
    childProcess.execFile(program, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "[System.IO.DriveInfo]::new($env:PA_DROP_DRIVE).DriveType.ToString()"], {
      shell: false, windowsHide: true, timeout: 10000, maxBuffer: 4096,
      env: { SystemRoot: windows, WINDIR: windows, PA_DROP_DRIVE: root },
    }, (error, output) => {
      if (error) return resolve(error.killed || error.code === "ETIMEDOUT" ? "timeout" : "unknown");
      resolve(["Fixed", "Removable"].includes(output.trim()) ? "local" : "unsupported");
    });
  });
}

async function resolveDroppedProject(raw, serviceHost) {
  const invalid = { ok: false, message: "请拖入一个本地项目文件夹，或点击“打开项目目录”选择。" };
  if (typeof raw !== "string" || !/^[a-z]:\\[^\\]/i.test(raw) || raw.length > 32767) return invalid;
  const drive = raw.slice(0, 3);
  const parts = raw.slice(3).split("\\");
  if (parts.some(p => !p || p !== p.trim() || /[\x00-\x1f<>:"/|?*]|\.$/.test(p))) return invalid;
  try {
    const driveStatus = await localDrive(drive);
    if (driveStatus === "timeout") {
      return { ok: false, code: "DESKTOP_DRIVE_TIMEOUT", message: "系统检查本地磁盘超时，请稍后重试或点击“打开项目目录”选择。" };
    }
    if (driveStatus !== "local") return invalid;
    const binding = await serviceHost.queryWorkspaceBinding();
    if (!binding.ok || binding.bound !== false) return invalid;
    // Refuse junctions and symlinks, including those above the dropped folder.
    let current = drive;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return invalid;
    }
    const actual = fs.realpathSync.native(current);
    if (actual.toLowerCase() !== raw.toLowerCase()) return invalid;
    fs.opendirSync(actual).closeSync();
    return { ok: true, path: actual };
  } catch { return invalid; }
}

function validateDraftReadRequest(payload) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid draft read payload" };
  }
  const rawRoot = typeof payload.workspaceRoot === "string" ? payload.workspaceRoot.trim() : "";
  const canonicalRoot = canonicalizePath(rawRoot);
  if (!canonicalRoot) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "workspaceRoot must be an absolute path" };
  }
  const projectId = typeof payload.projectId === "string" ? payload.projectId.trim() : "";
  const viewer = typeof payload.viewer === "string" && payload.viewer.trim() ? payload.viewer.trim() : "owner";
  if (!projectId || projectId.length > 128 || projectId.includes("..") || projectId.includes("/") || projectId.includes("\\")) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid projectId" };
  }
  if (viewer.length > 128 || viewer.includes("..")) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid viewer" };
  }
  const { conversationId = "default" } = payload;
  if (typeof conversationId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid conversationId" };
  }
  return {
    ok: true,
    workspaceRoot: path.resolve(rawRoot),
    canonicalWorkspaceRoot: canonicalRoot,
    projectId,
    viewer,
    conversationId,
  };
}

function validateDraftWriteRequest(payload) {
  const base = validateDraftReadRequest(payload);
  if (!base.ok) return base;
  if (!isValidExpectedRevision(payload.expectedRevision)) {
    return {
      ok: false,
      code: "DESKTOP_INVALID_INPUT",
      message: "expectedRevision must be a non-negative safe integer",
    };
  }
  return {
    ...base,
    expectedRevision: payload.expectedRevision,
  };
}

function validateDraftScope(payload, binding, options = {}) {
  const isWrite = Boolean(options.write);
  const valid = isWrite ? validateDraftWriteRequest(payload) : validateDraftReadRequest(payload);
  if (!valid.ok) return valid;

  if (!binding || binding.ok === false) {
    return {
      ok: false,
      code: (binding && binding.code) || "DESKTOP_SERVICE_UNAVAILABLE",
      message: (binding && binding.message) || "无法核对宿主当前工作区绑定",
    };
  }
  if (!binding.bound || typeof binding.root !== "string" || typeof binding.projectId !== "string") {
    return {
      ok: false,
      code: "DESKTOP_WORKSPACE_UNBOUND",
      message: "当前未绑定项目工作区，拒绝草稿操作。",
    };
  }
  const boundCanonicalRoot = canonicalizePath(binding.root);
  if (!boundCanonicalRoot || boundCanonicalRoot !== valid.canonicalWorkspaceRoot || binding.projectId !== valid.projectId) {
    return {
      ok: false,
      code: "DESKTOP_WORKSPACE_MISMATCH",
      message: "草稿请求的目录或项目与宿主当前绑定不一致，已拒绝。",
    };
  }
  if (isWrite && (binding.readOnly === true || binding.workspaceMode === "restored-read-only")) {
    return {
      ok: false,
      code: "DESKTOP_READ_ONLY",
      message: "当前为只读恢复副本，禁止写入草稿。",
    };
  }
  return valid;
}

function validateRecentRecordRequest(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.path !== "string" || !payload.path.trim()) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "project path is required" };
  }
  const rawPath = payload.path.trim();
  if (rawPath.includes("\0")) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid null byte in path" };
  }
  if (!path.isAbsolute(rawPath)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "project path must be absolute" };
  }
  return {
    ok: true,
    path: path.resolve(rawPath),
    projectId: typeof payload.projectId === "string" && payload.projectId.trim() ? payload.projectId.trim() : null,
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : path.basename(rawPath),
  };
}

function validateRecentScope(payload, binding, field) {
  if (!payload || typeof payload.viewer !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(payload.viewer) ||
      Object.keys(payload).some(k => !["workspaceRoot", "projectId", "viewer", field].includes(k) &&
        !(field === "ids" && k === "conversationId"))) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT" };
  }
  const scope = validateDraftScope(payload, binding);
  if (!scope.ok) return scope;
  if (binding.readOnly || binding.workspaceMode !== "read-write") return { ok: false, code: "DESKTOP_READ_ONLY" };
  return { ...scope, [field]: payload[field] };
}

function validateMarksScope(payload, binding) {
  return validateRecentScope(payload, binding, "marks");
}

function validateMessageMarksScope(payload, binding) {
  if (typeof payload?.conversationId !== "string") return { ok: false, code: "DESKTOP_INVALID_INPUT" };
  return validateRecentScope(payload, binding, "ids");
}

function validateAwayScope(payload, binding) {
  if (payload?.viewer !== "owner") return { ok: false, code: "DESKTOP_INVALID_INPUT" };
  return validateRecentScope(payload, binding, "summary");
}

function validateInboxScope(payload, binding) {
  if (payload?.viewer !== "owner" || (payload.change !== undefined && !validInboxChange(payload.change))) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT" };
  }
  return validateRecentScope(payload, binding, "change");
}

function watchCloseOptions(activity) {
  if (activity?.watching !== true || activity.unknown) return null;
  return {
    type: activity.busy ? "warning" : "question",
    title: "助手正在跟进",
    message: "关闭窗口后，要继续跟进这个项目吗？",
    detail: activity.busy
      ? "最小化后继续跟进。退出会暂停跟进，并尝试取消正在执行的任务。已发出的模型请求仍可能计费。"
      : "最小化后按原设置继续，可能产生模型费用。退出会暂停跟进，下次打开项目后可继续。",
    buttons: ["最小化继续跟进", "暂停跟进并退出", "返回窗口"],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

function taskExitOptions(activity) {
  const assistant = activity.reasons?.includes("active_delegation");
  return {
    type: "warning",
    title: activity.unknown ? "任务状态未知" : "存在活动任务",
    message: activity.unknown ? "暂时无法确认任务状态。继续退出可能取消正在执行的任务。"
      : assistant ? "助手正在处理请求，确定要退出吗？" : "仍有任务正在执行，确定要退出吗？",
    detail: (activity.watching ? "退出会暂停跟进，并尝试取消活动任务。" : "退出会尝试取消活动任务。") +
      (assistant ? "已发出的模型请求仍可能计费。" : ""),
    buttons: ["返回工作", "取消任务并退出"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function taskbarReminder(getWindow, platform = process.platform) {
  let flashing = false;
  return (active) => {
    const win = getWindow();
    if (platform !== "win32" || !win || win.isDestroyed()) {
      flashing = false;
      return;
    }
    const show = active && (win.isMinimized() || !win.isFocused());
    if (show === flashing) return;
    try {
      win.flashFrame(show);
      flashing = show;
    } catch { /* the native window may already be closing */ }
  };
}

function titleBarOverlay(dark) {
  return {
    color: dark ? "#121513" : "#EFEFED",
    symbolColor: dark ? "#E8EAE5" : "#191C1A",
    height: 42,
  };
}

function startDesktopApp() {
  const { app, BrowserWindow, dialog, ipcMain, safeStorage, nativeTheme } = require("electron");

  const customDataRoot = process.env.PA_DESKTOP_DATA_ROOT ? path.resolve(process.env.PA_DESKTOP_DATA_ROOT) : null;
  if (customDataRoot) {
    fs.mkdirSync(customDataRoot, { recursive: true });
    app.setPath("userData", customDataRoot);
  }

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  const dataRoot = customDataRoot || app.getPath("userData");
  const stateStore = new DesktopStateStore(dataRoot);
  const credentialsStore = new DesktopCredentialsStore({ dataRoot, safeStorage });
  let mainWindow = null;
  const remind = taskbarReminder(() => mainWindow);
  const serviceHost = new DesktopServiceHost({
    isPackaged: app.isPackaged,
    resourcesRoot: app.isPackaged ? process.resourcesPath : null,
    nodeExecutable: process.env.PA_NODE_RUNTIME_ROOT
      ? path.join(path.resolve(process.env.PA_NODE_RUNTIME_ROOT), "node.exe")
      : undefined,
    serverRoot: app.isPackaged ? undefined : path.resolve(__dirname, "..", ".."),
    webDistDir: process.env.PA_WEB_DIST_ROOT
      ? path.resolve(process.env.PA_WEB_DIST_ROOT)
      : app.isPackaged
        ? undefined
        : path.resolve(__dirname, "..", "..", "dist"),
    resolveCredentials: () => credentialsStore.resolveEnvOverrides(),
    onWatchAttention: remind,
  });

  let serviceOrigin = "";
  let quittingConfirmed = false;
  let shuttingDown = false;
  const pendingFlushRequests = new Map();

  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  const handleGuarded = (channel, handler) => {
    ipcMain.handle(channel, async (event, payload) => {
      const check = validateIpcSender(event, mainWindow, serviceOrigin);
      if (!check.ok) {
        return check;
      }
      return await handler(payload, event);
    });
  };

  const flushRendererDraftBeforeExit = (timeoutMs = 5_000) => {
    if (!mainWindow || mainWindow.isDestroyed() || !serviceOrigin) {
      return Promise.resolve({ ok: true, dirty: false, saved: false, skipped: true });
    }
    const currentUrl = typeof mainWindow.webContents.getURL === "function" ? mainWindow.webContents.getURL() : "";
    if (!isAllowedNavigationUrl(currentUrl, serviceOrigin)) {
      return Promise.resolve({ ok: true, dirty: false, saved: false, skipped: true });
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolveFlush) => {
      const timer = setTimeout(() => {
        pendingFlushRequests.delete(requestId);
        resolveFlush({
          ok: false,
          timedOut: true,
          dirty: true,
          saved: false,
          code: "DESKTOP_DRAFT_FLUSH_TIMEOUT",
          error: `退出前保存草稿握手超时（${timeoutMs}ms），未确认草稿是否已写入。`,
        });
      }, timeoutMs);

      pendingFlushRequests.set(requestId, {
        webContents: mainWindow.webContents,
        mainFrame: mainWindow.webContents.mainFrame,
        resolve: (reply) => {
          clearTimeout(timer);
          resolveFlush(reply);
        },
      });

      try {
        mainWindow.webContents.send("desktop:draft:flush-request", { requestId });
      } catch (err) {
        clearTimeout(timer);
        pendingFlushRequests.delete(requestId);
        resolveFlush({
          ok: false,
          dirty: true,
          saved: false,
          code: "DESKTOP_DRAFT_FLUSH_FAILED",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };

  const requestAppExit = async ({ source, cancelActive = false, force = false }) => {
    if (quittingConfirmed) {
      return { ok: true, status: "stopped" };
    }
    if (shuttingDown) {
      return { ok: false, code: "DESKTOP_EXIT_IN_PROGRESS", message: "正在关闭中，请稍候。" };
    }

    shuttingDown = true;
    try {
      // Flush without discarding anything. A user who only wants to minimize
      // must never have to consent to losing a draft or an unconfirmed send.
      const flushRes = await flushRendererDraftBeforeExit(5_000);
      let shouldCancelActive = Boolean(cancelActive);
      const initial = source === "window-close" ? await serviceHost.queryActivity() : null;
      const watchOptions = watchCloseOptions(initial);
      if (watchOptions) {
        if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, code: "DESKTOP_EXIT_BLOCKED" };
        const choice = await dialog.showMessageBox(mainWindow, watchOptions);
        if (choice.response === 0) {
          if (!mainWindow.isDestroyed()) mainWindow.minimize();
          return { ok: true, status: "minimized" };
        }
        if (choice.response !== 1) return { ok: false, cancelledByUser: true, code: "DESKTOP_EXIT_CANCELLED" };
        shouldCancelActive = initial.busy;
      }
      if (!flushRes.ok) {
        if (source === "quit-ipc") {
          return {
            ok: false,
            code: flushRes.pendingMessages ? "DESKTOP_UNCONFIRMED_MESSAGES" : flushRes.code || "DESKTOP_DRAFT_SAVE_FAILED",
            message: flushRes.error || "退出前保存草稿失败，已保留当前窗口。",
          };
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          const draftChoice = await dialog.showMessageBox(mainWindow, {
            type: flushRes.pendingMessages ? "warning" : "error",
            title: flushRes.pendingMessages ? "仍有消息未确认保存" : "草稿保存失败",
            message: flushRes.error || "退出前保存草稿失败，未保存的输入可能会丢失。",
            buttons: ["返回窗口", flushRes.pendingMessages ? "放弃未保存内容并退出" : "丢弃未保存草稿并退出"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          if (draftChoice.response !== 1) {
            return { ok: false, cancelledByUser: true, code: "DESKTOP_DRAFT_SAVE_FAILED" };
          }
        } else {
          return {
            ok: false,
            code: flushRes.code || "DESKTOP_DRAFT_SAVE_FAILED",
            message: flushRes.error || "草稿保存失败",
          };
        }
      }

      // Step 2: Check busy activity consistently for window close and before-quit
      if (source !== "quit-ipc") {
        // A task may have started during the dialog or the draft flush. Prior
        // consent never covers an unknown status.
        const activity = initial && !watchOptions && (flushRes.ok || initial.unknown)
          ? initial : await serviceHost.queryActivity();
        if (activity.busy && (!shouldCancelActive || activity.unknown)) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            const choice = await dialog.showMessageBox(mainWindow, taskExitOptions(activity));
            if (choice.response !== 1) {
              return { ok: false, cancelledByUser: true, code: "DESKTOP_EXIT_CANCELLED" };
            }
            shouldCancelActive = true;
          } else {
            return { ok: false, code: "DESKTOP_EXIT_BLOCKED", message: "存在活动任务且无法确认取消" };
          }
        }
      }

      // Step 3: Stop local service and verify combined shutdown-result + exit status
      const stopped = await serviceHost.stop({
        cancelActive: shouldCancelActive,
        force: Boolean(force),
        timeoutMs: 10_000,
      });

      if (!stopped.ok) {
        if (source === "quit-ipc") {
          if (force && stopped.forced && stopped.terminated) {
            quittingConfirmed = true;
            setImmediate(() => {
              if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
              app.quit();
            });
          }
          return stopped;
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          const forceChoice = await dialog.showMessageBox(mainWindow, {
            type: "error",
            title: "服务关闭失败",
            message: stopped.message || "本地服务未能正常退出。",
            buttons: ["返回排查", "强制终止本应用服务并退出"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          if (forceChoice.response === 1) {
            const forcedStop = await serviceHost.stop({ cancelActive: true, force: true, timeoutMs: 3_000 });
            quittingConfirmed = true;
            mainWindow.destroy();
            app.quit();
            return {
              ...forcedStop,
              ok: false,
              forced: true,
              status: "failed",
            };
          }
        }
        return stopped;
      }

      quittingConfirmed = true;
      if (source === "quit-ipc") {
        setImmediate(() => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
          app.quit();
        });
        return { ok: true, status: "stopping" };
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.destroy();
      }
      app.quit();
      return { ok: true, status: "stopped" };
    } finally {
      shuttingDown = false;
    }
  };

  const registerIpcHandlers = () => {
    handleGuarded("desktop:bootstrap", async () => {
      if (serviceHost.status !== "ready" || !serviceHost.localUrl) {
        return {
          ok: false,
          code: "DESKTOP_SERVICE_UNAVAILABLE",
          message: serviceHost.lastError || "local service not ready",
        };
      }
      return {
        localUrl: serviceHost.localUrl,
        sessionToken: serviceHost.sessionToken,
        desktopVersion: app.getVersion(),
        appearance: stateStore.getAppearance(),
      };
    });

    handleGuarded("desktop:state:status", async () => stateStore.getStatus());
    handleGuarded("desktop:appearance:save", async (payload) => stateStore.saveAppearance(payload));

    handleGuarded("desktop:credentials:status", async () => credentialsStore.getStatus());

    handleGuarded("desktop:credentials:save", async (payload) => {
      const valid = validateCredentialSaveRequest(payload);
      if (!valid.ok) return valid;
      const result = credentialsStore.save(valid);
      if (result.ok && valid.apiKey) {
        serviceHost.addRedactedSecret(valid.apiKey);
      }
      return result;
    });

    handleGuarded("desktop:credentials:clear", async (payload) => {
      const valid = validateCredentialClearRequest(payload);
      if (!valid.ok) return valid;
      return credentialsStore.clear(valid.backend);
    });

    handleGuarded("desktop:pickDirectory", async (payload) => {
      const valid = validatePickDirectoryRequest(payload);
      if (!valid.ok) return valid;
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: false, code: "DESKTOP_INVALID_SENDER", message: "window unavailable" };
      }
      const titleMap = {
        project: "选择项目目录",
        backup: "选择备份目录",
        restore: "选择恢复目标目录",
      };
      const result = await dialog.showOpenDialog(mainWindow, {
        title: titleMap[valid.purpose],
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { ok: true, cancelled: true };
      }
      return { ok: true, cancelled: false, path: path.resolve(result.filePaths[0]) };
    });
    handleGuarded("desktop:project:drop", raw => resolveDroppedProject(raw, serviceHost));

    handleGuarded("desktop:review:progress", async payload => {
      const binding = await serviceHost.queryWorkspaceBinding();
      const valid = validateDraftScope(payload, binding);
      if (!valid.ok || payload.viewer !== "owner" || binding.workspaceMode !== "read-write" || binding.readOnly) {
        return { ok: false };
      }
      return stateStore.reviewProgress(payload, safeStorage);
    });

    handleGuarded("desktop:draft:read", async (payload) => {
      const binding = await serviceHost.queryWorkspaceBinding();
      const valid = validateDraftScope(payload, binding, { write: false });
      if (!valid.ok) return valid;
      return stateStore.readDraft({
        workspaceRoot: valid.workspaceRoot,
        projectId: valid.projectId,
        viewer: valid.viewer,
        conversationId: valid.conversationId,
      });
    });

    handleGuarded("desktop:draft:write", async (payload) => {
      const binding = await serviceHost.queryWorkspaceBinding();
      const valid = validateDraftScope(payload, binding, { write: true });
      if (!valid.ok) return valid;
      return stateStore.writeDraft({
        workspaceRoot: valid.workspaceRoot,
        projectId: valid.projectId,
        viewer: valid.viewer,
        conversationId: valid.conversationId,
        expectedRevision: valid.expectedRevision,
        body: typeof payload.body === "string" ? payload.body : "",
        parked: payload.parked,
        intent: payload.intent,
        workTaskId: payload.workTaskId,
        quotePrefixLength: payload.quotePrefixLength,
        selectedRoleIds: Array.isArray(payload.selectedRoleIds) ? payload.selectedRoleIds : [],
        hadAttachments: Boolean(payload.hadAttachments),
        attachmentDescriptions: Array.isArray(payload.attachmentDescriptions) ? payload.attachmentDescriptions : [],
      });
    });

    handleGuarded("desktop:draft:flush-reply", async (payload, event) => {
      const requestId = payload && typeof payload.requestId === "string" ? payload.requestId.trim() : "";
      if (!requestId || !pendingFlushRequests.has(requestId)) {
        return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "unknown or expired flush requestId" };
      }
      const pending = pendingFlushRequests.get(requestId);
      if (event.sender !== pending.webContents || event.senderFrame !== pending.mainFrame) {
        return { ok: false, code: "DESKTOP_INVALID_SENDER", message: "flush reply sender mismatch" };
      }
      pendingFlushRequests.delete(requestId);
      pending.resolve({
        ok: Boolean(payload.ok),
        dirty: Boolean(payload.dirty),
        pendingMessages: Boolean(payload.pendingMessages),
        saved: Boolean(payload.saved),
        error: typeof payload.error === "string" ? payload.error : undefined,
      });
      return { ok: true };
    });

    handleGuarded("desktop:recent:list", async () => stateStore.listRecentProjects());
    handleGuarded("desktop:recent:remove", payload => stateStore.removeRecentProject(payload));

    // Serialize binding checks as well as writes. A slower check from an older
    // selection must never overwrite a later pin or acknowledgement.
    let marksTail = Promise.resolve();
    const recentState = (channel, validate, access) => handleGuarded(channel, payload => {
      const request = marksTail.then(async () => {
        const valid = validate(payload, await serviceHost.queryWorkspaceBinding());
        return valid.ok ? access(valid) : valid;
      });
      marksTail = request.then(() => undefined, () => undefined);
      return request;
    });
    recentState("desktop:recent:marks", validateMarksScope, valid => stateStore.conversationMarks(valid));
    recentState("desktop:recent:message-marks", validateMessageMarksScope, valid => stateStore.messageMarks(valid));
    recentState("desktop:recent:away", validateAwayScope, valid => stateStore.awaySummary(valid));
    recentState("desktop:recent:inbox", validateInboxScope, valid => stateStore.inbox(valid));

    handleGuarded("desktop:recent:resume", async () => {
      const binding = await serviceHost.queryWorkspaceBinding();
      if (!binding.ok || !binding.bound || binding.readOnly || binding.workspaceMode !== "read-write") {
        return { ok: false };
      }
      return stateStore.readNavigation(binding);
    });

    let selection = 0;
    handleGuarded("desktop:recent:record", async (payload) => {
      const valid = validateRecentRecordRequest(payload);
      if (!valid.ok) return valid;
      if (payload.conversationId !== undefined) {
        const seq = ++selection;
        const binding = await serviceHost.queryWorkspaceBinding();
        if (seq !== selection) return { ok: true };
        const scope = validateDraftScope({
          workspaceRoot: valid.path, projectId: valid.projectId, viewer: payload.viewer, conversationId: payload.conversationId,
        }, binding);
        if (!scope.ok) return scope;
        if (payload.viewer !== "owner" || binding.readOnly || binding.workspaceMode !== "read-write") {
          return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "仅记录可写项目拥有者的对话。" };
        }
        valid.conversationId = scope.conversationId;
      }
      return stateStore.recordRecentProject(valid);
    });

    handleGuarded("desktop:set-title-bar-theme", async (theme) => {
      if (theme !== "light" && theme !== "dark") {
        return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid title bar theme" };
      }
      if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setTitleBarOverlay === "function") {
        mainWindow.setTitleBarOverlay(titleBarOverlay(theme === "dark"));
      }
      return { ok: true };
    });

    handleGuarded("desktop:quit:request", async (payload) => {
      const intent = payload && typeof payload.intent === "string" ? payload.intent : "";
      if (intent !== "cancelAndExit" && intent !== "forceExit") {
        return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "unsupported quit intent" };
      }
      return await requestAppExit({
        source: "quit-ipc",
        cancelActive: true,
        force: intent === "forceExit",
      });
    });
  };

  const createMainWindow = async () => {
    const started = await serviceHost.start();
    if (!started.ok) {
      dialog.showErrorBox(
        "Atelier 启动失败",
        `${started.message || "本地服务启动失败"}\n（错误码：${started.code || "DESKTOP_SERVICE_UNAVAILABLE"}）`,
      );
      app.quit();
      return;
    }

    serviceOrigin = new URL(started.localUrl).origin;
    const savedBounds = stateStore.getWindowBounds();
    const { theme } = stateStore.getAppearance();
    const dark = theme === "system" ? nativeTheme.shouldUseDarkColors : theme === "dark";
    const iconPath = path.join(__dirname, "icon.png");

    mainWindow = new BrowserWindow({
      width: Math.max(390, savedBounds.width || 1440),
      height: Math.max(600, savedBounds.height || 900),
      minWidth: 390,
      minHeight: 600,
      title: "Atelier",
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
      show: true,
      autoHideMenuBar: true,
      backgroundColor: dark ? "#1D1C1A" : "#FAFAF7",
      titleBarStyle: "hidden",
      ...(process.platform !== "darwin" ? { titleBarOverlay: titleBarOverlay(dark) } : {}),
      webPreferences: {
        additionalArguments: [`--atelier-theme=${theme}`],
        preload: path.join(__dirname, "preload.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    });

    mainWindow.setMenuBarVisibility(false);
    mainWindow.on("focus", () => remind(false));

    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.webContents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
    mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
      if (!isAllowedNavigationUrl(targetUrl, serviceOrigin)) {
        event.preventDefault();
      }
    });

    mainWindow.on("resize", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        const b = mainWindow.getBounds();
        stateStore.saveWindowBounds(b);
      }
    });

    mainWindow.on("close", (event) => {
      if (quittingConfirmed) return;
      event.preventDefault();
      void requestAppExit({ source: "window-close" });
    });

    await mainWindow.loadURL(started.localUrl);
  };

  app.whenReady().then(async () => {
    registerIpcHandlers();
    await createMainWindow();
  });

  app.on("before-quit", (event) => {
    if (quittingConfirmed) return;
    if (serviceHost.child || serviceHost.status === "failed" || (mainWindow && !mainWindow.isDestroyed())) {
      event.preventDefault();
      void requestAppExit({ source: "before-quit" });
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}

if (process.versions && process.versions.electron) {
  startDesktopApp();
}

module.exports = {
  taskbarReminder,
  isAllowedNavigationUrl,
  validateIpcSender,
  validatePickDirectoryRequest,
  resolveDroppedProject,
  validateDraftReadRequest,
  validateDraftWriteRequest,
  validateDraftScope,
  validateRecentRecordRequest,
  validateMarksScope,
  validateMessageMarksScope,
  validateAwayScope,
  validateInboxScope,
  watchCloseOptions,
  taskExitOptions,
  validateCredentialSaveRequest,
  validateCredentialClearRequest,
};

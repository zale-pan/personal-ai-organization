"use strict";

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function verifyPackagedResources(resourcesRoot) {
  const manifestPath = path.join(resourcesRoot, "resource-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      code: "DESKTOP_RESOURCE_MISSING",
      message: `缺少打包资源清单：${manifestPath}`,
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      code: "DESKTOP_RESOURCE_CORRUPT",
      message: `资源清单解析失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const requiredFiles = Array.isArray(manifest.requiredChecks) ? manifest.requiredChecks : [];
  for (const item of requiredFiles) {
    const abs = path.resolve(resourcesRoot, item.relativePath);
    if (!abs.startsWith(path.resolve(resourcesRoot))) {
      return {
        ok: false,
        code: "DESKTOP_RESOURCE_INVALID",
        message: `资源路径越界：${item.relativePath}`,
      };
    }
    if (!fs.existsSync(abs)) {
      return {
        ok: false,
        code: "DESKTOP_RESOURCE_MISSING",
        message: `缺少必要运行资源：${item.relativePath}`,
      };
    }
    if (item.sha256) {
      const actual = sha256File(abs);
      if (actual !== item.sha256) {
        return {
          ok: false,
          code: "DESKTOP_RESOURCE_HASH_MISMATCH",
          message: `资源校验不匹配：${item.relativePath}（期望 ${item.sha256.slice(0, 12)}，实际 ${actual.slice(0, 12)}）`,
        };
      }
    }
  }
  return { ok: true, manifest };
}

class DesktopServiceHost {
  constructor(options = {}) {
    this.isPackaged = Boolean(options.isPackaged);
    this.resourcesRoot = options.resourcesRoot ? path.resolve(options.resourcesRoot) : null;
    this.nodeExecutable = options.nodeExecutable ? path.resolve(options.nodeExecutable) : null;
    this.serverRoot = options.serverRoot ? path.resolve(options.serverRoot) : null;
    this.serverEntry = options.serverEntry ? path.resolve(options.serverEntry) : null;
    this.webDistDir = options.webDistDir ? path.resolve(options.webDistDir) : null;
    this.projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : null;
    this.extraEnv = options.extraEnv || {};
    this.resolveCredentials = options.resolveCredentials;
    this.onWatchAttention = options.onWatchAttention;
    this.redactedSecrets = new Set(
      Array.isArray(options.redactedSecrets)
        ? options.redactedSecrets.filter((s) => typeof s === "string" && s.length > 0)
        : [],
    );
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;

    this.sessionToken = options.sessionToken || crypto.randomBytes(24).toString("hex");
    this.status = "idle"; // idle | starting | ready | stopping | stopped | failed
    this.lastError = null;
    this.lastStopResult = null;
    this.localUrl = null;
    this.child = null;
    this.childPid = null;
    this.stderrTail = [];
    this.pendingRequests = new Map();
    this.stopPromise = null;
  }

  addRedactedSecret(secret) {
    if (typeof secret === "string" && secret.trim()) {
      this.redactedSecrets.add(secret.trim());
    }
  }

  redactText(raw) {
    let text = String(raw ?? "").replaceAll(this.sessionToken, "[REDACTED]");
    for (const secret of this.redactedSecrets) {
      text = text.replaceAll(secret, "[REDACTED]");
    }
    return text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
  }

  resolveRuntimePaths() {
    if (this.isPackaged) {
      if (!this.resourcesRoot) {
        return { ok: false, code: "DESKTOP_RESOURCE_MISSING", message: "packaged resourcesRoot is not set" };
      }
      const verified = verifyPackagedResources(this.resourcesRoot);
      if (!verified.ok) return verified;

      const nodeExe = path.join(this.resourcesRoot, "runtime", "node.exe");
      const serverRoot = path.join(this.resourcesRoot, "server");
      const serverEntry = path.join(serverRoot, "apps", "local-server", "main.ts");
      const webDistDir = path.join(this.resourcesRoot, "web-dist");
      for (const [label, target] of [
        ["随包 Node 运行时", nodeExe],
        ["随包服务入口", serverEntry],
        ["前端静态产物", path.join(webDistDir, "index.html")],
      ]) {
        if (!fs.existsSync(target)) {
          return { ok: false, code: "DESKTOP_RESOURCE_MISSING", message: `缺少${label}：${target}` };
        }
      }
      return { ok: true, nodeExe, serverRoot, serverEntry, webDistDir };
    }

    const nodeExe = this.nodeExecutable || process.execPath;
    const serverRoot = this.serverRoot || process.cwd();
    const serverEntry = this.serverEntry || path.join(serverRoot, "apps", "local-server", "main.ts");
    const webDistDir = this.webDistDir || path.join(serverRoot, "dist");
    if (!fs.existsSync(nodeExe)) {
      return { ok: false, code: "DESKTOP_RESOURCE_MISSING", message: `Node 运行时不存在：${nodeExe}` };
    }
    if (!fs.existsSync(serverEntry)) {
      return { ok: false, code: "DESKTOP_RESOURCE_MISSING", message: `服务入口不存在：${serverEntry}` };
    }
    return { ok: true, nodeExe, serverRoot, serverEntry, webDistDir };
  }

  getState() {
    return {
      status: this.status,
      localUrl: this.localUrl,
      childPid: this.childPid,
      lastError: this.lastError,
      lastStopResult: this.lastStopResult,
      stderrTail: this.stderrTail.slice(-15),
    };
  }

  async start() {
    if (this.status === "ready" && this.child && this.localUrl) {
      return { ok: true, localUrl: this.localUrl, sessionToken: this.sessionToken, pid: this.childPid };
    }
    if (this.status === "starting") {
      return { ok: false, code: "DESKTOP_SERVICE_STARTING", message: "本地服务正在启动中" };
    }

    const resolved = this.resolveRuntimePaths();
    if (!resolved.ok) {
      this.status = "failed";
      this.lastError = resolved.message;
      return resolved;
    }

    this.status = "starting";
    this.lastError = null;
    this.lastStopResult = null;
    this.stderrTail = [];

    const childEnv = {
      ...process.env,
      ...this.extraEnv,
      PA_SESSION_TOKEN: this.sessionToken,
      PA_WEB_DIST: resolved.webDistDir,
      PA_BUILD_DIR: resolved.webDistDir,
    };
    // safeStorage becomes available after app.ready. Bootstrap the server on
    // its private IPC channel without handing desktop keys to CLI children.
    let credentials = this.resolveCredentials?.();
    delete childEnv.PA_DESKTOP_CREDENTIAL_IPC;
    if (credentials) {
      childEnv.PA_DESKTOP_CREDENTIAL_IPC = "1";
      for (const secret of credentials.secrets) this.addRedactedSecret(secret);
    }
    if (this.projectRoot) {
      childEnv.PA_PROJECT_ROOT = this.projectRoot;
    } else {
      delete childEnv.PA_PROJECT_ROOT;
    }

    const child = spawn(resolved.nodeExe, [resolved.serverEntry], {
      cwd: resolved.serverRoot,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child = child;
    this.childPid = child.pid ?? null;
    // An exited service may still have buffered IPC as the next one starts.
    const pendingRequests = new Map();
    this.pendingRequests = pendingRequests;

    child.stderr?.on("data", (chunk) => {
      const text = this.redactText(chunk.toString("utf8"));
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) {
          this.stderrTail.push(line);
          if (this.stderrTail.length > 40) this.stderrTail.shift();
        }
      }
    });

    return await new Promise((resolveStart) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveStart(result);
      };

      const timer = setTimeout(() => {
        this.status = "failed";
        this.lastError = `本地服务启动超时（${this.startupTimeoutMs}ms）`;
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish({ ok: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: this.lastError });
      }, this.startupTimeoutMs);

      child.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.requestId && pendingRequests.has(msg.requestId)) {
          const resolver = pendingRequests.get(msg.requestId);
          pendingRequests.delete(msg.requestId);
          resolver(msg);
          return;
        }
        if (this.child !== child) return;
        if (msg.type === "watch-attention") {
          if (this.status === "ready" && msg.protocolVersion === 1 &&
              msg.pid === child.pid && typeof msg.active === "boolean") {
            this.onWatchAttention?.(msg.active);
          }
          return;
        }
        if (msg.type === "request-credentials" && credentials && msg.pid === child.pid && !settled) {
          child.send({ type: "credentials", values: credentials.env }, (err) => {
            if (err) child.kill();
          });
          credentials = null;
          return;
        }
        if (!settled && this.status === "starting" && msg.type === "ready" && msg.protocolVersion === 1 &&
            msg.pid === child.pid && typeof msg.url === "string") {
          if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(msg.url)) {
            this.status = "failed";
            this.lastError = "本地服务返回非法回环地址";
            finish({ ok: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: this.lastError });
            return;
          }
          this.localUrl = msg.url;
          this.status = "ready";
          finish({ ok: true, localUrl: this.localUrl, sessionToken: this.sessionToken, pid: this.childPid });
          return;
        }
      });

      child.on("error", (err) => {
        if (this.child !== child) return;
        this.status = "failed";
        this.lastError = err.message;
        finish({ ok: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: this.lastError });
      });

      child.on("exit", (code, signal) => {
        const wasStopping = this.status === "stopping" || this.status === "stopped";
        if (this.child === child && !wasStopping) {
          this.status = "failed";
          this.lastError = `本地服务异常退出（code=${code ?? "null"}, signal=${signal ?? "null"}）`;
          this.lastStopResult = {
            ok: false,
            status: "failed",
            code: "DESKTOP_SERVICE_EXITED_UNEXPECTEDLY",
            exitCode: code,
            signal,
            shutdownResult: null,
            message: this.lastError,
          };
        }
        if (this.child === child) {
          this.onWatchAttention?.(false);
          this.child = null;
          this.childPid = null;
        }
        if (!settled) {
          finish({ ok: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: this.lastError || "service exited early" });
        }
      });

      // On Windows the OS can report exit before Node dispatches the last
      // IPC message. Only close (or the request deadline) proves no reply.
      child.once("close", (code, signal) => {
        for (const [, resolver] of pendingRequests) {
          resolver({
            ok: false,
            type: "exit-without-reply",
            exitedWithoutReply: true,
            code: "DESKTOP_SHUTDOWN_NO_RESULT",
            exitCode: code,
            signal,
          });
        }
        pendingRequests.clear();
      });
    });
  }

  sendIpcRequest(payload, timeoutMs = 3_000) {
    if (!this.child || !this.child.connected) {
      return Promise.resolve({ ok: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: "service channel closed" });
    }
    const requestId = crypto.randomUUID();
    const pendingRequests = this.pendingRequests;
    return new Promise((resolveReq) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        resolveReq({ ok: false, timedOut: true, code: "DESKTOP_EXIT_BLOCKED", message: `IPC request timed out (${timeoutMs}ms)` });
      }, timeoutMs);
      pendingRequests.set(requestId, (msg) => {
        clearTimeout(timer);
        resolveReq(msg);
      });
      try {
        this.child.send({ ...payload, requestId });
      } catch (err) {
        clearTimeout(timer);
        pendingRequests.delete(requestId);
        resolveReq({ ok: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async queryActivity() {
    if (!this.child || this.status !== "ready") {
      return { busy: false, reasons: [] };
    }
    const res = await this.sendIpcRequest({ type: "status" }, 2_000);
    if (res && res.activity && typeof res.activity.busy === "boolean") {
      return res.activity;
    }
    // A delayed or missing status reply must not silently authorize cancellation.
    return { busy: true, unknown: true, reasons: ["本地服务未能确认任务状态"] };
  }

  async queryWorkspaceBinding() {
    if (!this.child || this.status !== "ready") {
      return { ok: false, bound: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: "本地服务未就绪" };
    }
    const res = await this.sendIpcRequest({ type: "status" }, 2_000);
    if (res && res.type === "status-result" && res.workspace && typeof res.workspace === "object") {
      return {
        ok: true,
        bound: Boolean(res.workspace.bound),
        root: typeof res.workspace.root === "string" ? res.workspace.root : null,
        projectId: typeof res.workspace.projectId === "string" ? res.workspace.projectId : null,
        workspaceMode: typeof res.workspace.workspaceMode === "string" ? res.workspace.workspaceMode : null,
        readOnly: Boolean(res.workspace.readOnly || res.workspace.workspaceMode === "restored-read-only"),
      };
    }
    if (this.localUrl && this.sessionToken) {
      try {
        const resp = await fetch(new URL("/api/state?messages=active&limit=1", this.localUrl), {
          headers: { "x-pa-token": this.sessionToken },
        });
        if (resp.ok) {
          const data = await resp.json();
          const wb = data && typeof data === "object" ? data.workspaceBinding : null;
          if (data && data.bound && wb && typeof wb.root === "string" && typeof wb.projectId === "string") {
            return {
              ok: true,
              bound: true,
              root: wb.root,
              projectId: wb.projectId,
              workspaceMode: wb.workspaceMode ?? null,
              readOnly: wb.workspaceMode === "restored-read-only",
            };
          }
          return { ok: true, bound: false, root: null, projectId: null, workspaceMode: null, readOnly: false };
        }
      } catch {
        // fall through to unavailable
      }
    }
    return { ok: false, bound: false, code: "DESKTOP_SERVICE_UNAVAILABLE", message: "无法读取宿主当前工作区绑定" };
  }

  async stop(options = {}) {
    if (this.stopPromise) return this.stopPromise;
    const child = this.child;
    const force = Boolean(options.force);
    if (!child) {
      if (this.status === "failed" || (this.lastStopResult && this.lastStopResult.ok === false)) {
        this.status = "failed";
        const base =
          this.lastStopResult && this.lastStopResult.ok === false
            ? this.lastStopResult
            : {
                ok: false,
                status: "failed",
                code: "DESKTOP_SHUTDOWN_FAILED",
                exitCode: null,
                signal: null,
                shutdownResult: null,
                message: this.lastError || "本地服务处于失败状态，且进程已不存在，无法确认清理成功。",
              };
        return {
          ...base,
          ok: false,
          status: "failed",
          repeated: true,
          childPresent: false,
          ...(force ? { forced: true, terminated: true } : {}),
        };
      }
      if (this.lastStopResult && this.lastStopResult.ok === true && this.status === "stopped") {
        return {
          ...this.lastStopResult,
          ok: true,
          status: "stopped",
          alreadyStopped: true,
          repeated: true,
        };
      }
      this.status = "stopped";
      const neverStartedResult = {
        ok: true,
        status: "stopped",
        alreadyStopped: true,
        neverStarted: true,
      };
      this.lastStopResult = neverStartedResult;
      return neverStartedResult;
    }
    const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : this.shutdownTimeoutMs;
    const cancelActive = Boolean(options.cancelActive);

    this.status = "stopping";

    const waitForExit = (waitMs) =>
      new Promise((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveExit({ exited: true, code: child.exitCode, signal: child.signalCode });
          return;
        }
        const timer = setTimeout(() => {
          child.removeListener("exit", onExit);
          resolveExit({ exited: false, timedOut: true, code: null, signal: null });
        }, waitMs);
        const onExit = (code, signal) => {
          clearTimeout(timer);
          resolveExit({ exited: true, code, signal });
        };
        child.once("exit", onExit);
      });

    const doStop = async () => {
      const wasConnected = Boolean(child.connected);
      const exitPromise = waitForExit(timeoutMs);
      let ipcPromise = Promise.resolve(null);

      if (wasConnected) {
        ipcPromise = this.sendIpcRequest({ type: "shutdown", cancelActive, timeoutMs }, timeoutMs);
      } else if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }

      const outcome = await exitPromise;
      const ipcRes = outcome.exited ? await ipcPromise : await Promise.race([ipcPromise, Promise.resolve(null)]);
      const hasShutdownResult = Boolean(ipcRes && typeof ipcRes === "object" && ipcRes.type === "shutdown-result");
      const shutdownResult = hasShutdownResult ? ipcRes : null;

      if (outcome.exited) {
        if (this.child === child) {
          this.child = null;
          this.childPid = null;
        }
        const shutdownOk =
          hasShutdownResult &&
          shutdownResult.ok === true &&
          shutdownResult.phase === "stopped" &&
          !shutdownResult.timedOut;
        const cleanExit = outcome.code === 0 && !outcome.signal;

        if (wasConnected && shutdownOk && cleanExit) {
          this.status = "stopped";
          this.lastError = null;
          const okResult = {
            ok: true,
            status: "stopped",
            code: 0,
            exitCode: 0,
            signal: null,
            shutdownResult,
          };
          this.lastStopResult = okResult;
          return okResult;
        }

        let code = "DESKTOP_SHUTDOWN_FAILED";
        let message = "本地服务关闭未确认成功。";
        if (hasShutdownResult && shutdownResult.ok !== true) {
          code = shutdownResult.timedOut ? "DESKTOP_EXIT_BLOCKED" : "DESKTOP_SHUTDOWN_FAILED";
          message = shutdownResult.error || `本地服务清理失败（phase=${shutdownResult.phase || "unknown"}）。`;
        } else if (!wasConnected) {
          code = "DESKTOP_SHUTDOWN_DISCONNECTED";
          message = `本地服务 IPC 通道已断开，无法确认清理结果（code=${outcome.code ?? "null"}, signal=${outcome.signal ?? "null"}）。`;
        } else if (!hasShutdownResult) {
          code = "DESKTOP_SHUTDOWN_NO_RESULT";
          message = `本地服务退出前未返回 shutdown-result，无法确认清理成功（code=${outcome.code ?? "null"}, signal=${outcome.signal ?? "null"}）。`;
        } else if (!cleanExit) {
          code = "DESKTOP_SHUTDOWN_NONZERO_EXIT";
          message = `本地服务非正常退出（code=${outcome.code ?? "null"}, signal=${outcome.signal ?? "null"}）。`;
        }

        this.status = "failed";
        this.lastError = message;
        const failResult = {
          ok: false,
          status: "failed",
          code,
          exitCode: outcome.code,
          signal: outcome.signal,
          shutdownResult,
          message,
        };
        this.lastStopResult = failResult;
        return failResult;
      }

      if (force) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        const forceOutcome = await waitForExit(Math.min(2_000, timeoutMs));
        if (forceOutcome.exited && this.child === child) {
          this.child = null;
          this.childPid = null;
        }
        this.status = "failed";
        this.lastError = forceOutcome.exited
          ? `本地服务关闭超时（${timeoutMs}ms），已强制终止进程，清理结果未确认。`
          : `本地服务关闭超时（${timeoutMs}ms），强制终止后仍未确认进程退出。`;
        const forcedResult = {
          ok: false,
          status: "failed",
          forced: true,
          terminated: forceOutcome.exited,
          timedOut: true,
          code: forceOutcome.exited ? "DESKTOP_SHUTDOWN_FORCED" : "DESKTOP_EXIT_BLOCKED",
          exitCode: forceOutcome.code ?? null,
          signal: forceOutcome.signal ?? null,
          shutdownResult,
          message: this.lastError,
        };
        this.lastStopResult = forcedResult;
        return forcedResult;
      }

      this.status = "failed";
      this.lastError = `本地服务关闭超时（${timeoutMs}ms），仍有受控任务未退出。`;
      const timeoutResult = {
        ok: false,
        status: "failed",
        code: "DESKTOP_EXIT_BLOCKED",
        timedOut: true,
        shutdownResult,
        message: this.lastError,
      };
      this.lastStopResult = timeoutResult;
      return timeoutResult;
    };

    this.stopPromise = doStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }
}

module.exports = {
  DesktopServiceHost,
  verifyPackagedResources,
  sha256File,
};

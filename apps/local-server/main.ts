import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { configureHostBackends, startServer, type WorkspaceHost } from "./http.ts";
import { HostLifecycle } from "./lifecycle.ts";
import { autoDiscoverAndProbeHostBackends } from "./routes/backends.ts";

const token = process.env.PA_SESSION_TOKEN ?? randomUUID();
const configuredRoot = process.env.PA_PROJECT_ROOT;
const host: WorkspaceHost = { store: null };
if (typeof process.send === "function") {
  host.onWatchAttention = active => {
    // Keep the private desktop signal free of project or task information.
    try {
      if (process.connected) process.send?.({ type: "watch-attention", protocolVersion: 1, pid: process.pid, active }, () => {});
    } catch { /* the desktop may have closed */ }
  };
}
if (process.env.PA_DESKTOP_CREDENTIAL_IPC === "1" && typeof process.send === "function") {
  delete process.env.PA_DESKTOP_CREDENTIAL_IPC;
  const values = await new Promise<Record<string, string>>((accept, reject) => {
    process.once("message", (message: unknown) => {
      const data = message as { type?: string; values?: Record<string, string> };
      if (data?.type === "credentials" && data.values) accept(data.values);
      else reject(new Error("桌面凭据初始化失败"));
    });
    process.send!({ type: "request-credentials", pid: process.pid });
  });
  for (const provider of ["OPENAI", "DEEPSEEK"]) {
    const apiKey = values[provider + "_API_KEY"];
    if (!apiKey) continue;
    const baseUrl = values[provider + "_API_BASE_URL"];
    // Do not inherit a conflicting address or fall back to a cleared key.
    const config = { apiKey, baseUrl, env: {} };
    if (provider === "OPENAI") host.openAiApiConfig = config;
    else host.deepSeekApiConfig = config;
  }
}
if (configuredRoot && existsSync(join(resolve(configuredRoot), ".personal-agent"))) {
  host.store = WorkspaceStore.open(configuredRoot);
  configureHostBackends(host);
}
const staticDir = resolve(process.env.PA_WEB_DIST ?? process.env.PA_BUILD_DIR ?? "apps/web/dist");

const running = await startServer(host, { token, staticDir });
const hostLifecycle = new HostLifecycle(host, () => running.close());
host.hostLifecycle = hostLifecycle;

const autoEnableTailscale =
  process.env.PA_AUTO_ENABLE_TAILSCALE !== "0" &&
  (process.env.PA_AUTO_ENABLE_TAILSCALE === "1" || typeof process.send === "function");
if (autoEnableTailscale) {
  void running.autoEnableTailscaleIfPersisted?.();
}

const autoDiscoverEnabled =
  process.env.PA_AUTO_DISCOVER_BACKENDS !== "0" &&
  (process.env.PA_AUTO_DISCOVER_BACKENDS === "1" || typeof process.send === "function");
host.autoDiscoverEnabled = autoDiscoverEnabled;
if (autoDiscoverEnabled) {
  void autoDiscoverAndProbeHostBackends(host, () => {
    running.emitStateChanged("backend-auto-discovery");
  });
}

const readyPayload = {
  url: running.url,
  bound: Boolean(host.store),
  dataPath: host.store?.dataPath ?? null,
  projectId: host.store?.projectId ?? null,
  tokenIssued: Boolean(process.env.PA_SESSION_TOKEN),
};

process.stdout.write(`${JSON.stringify(readyPayload)}\n`);

if (typeof process.send === "function") {
  process.send({
    type: "ready",
    protocolVersion: 1,
    pid: process.pid,
    url: running.url,
    bound: readyPayload.bound,
    projectId: readyPayload.projectId,
  });
}

let exitTriggered = false;
const executeShutdown = async (options?: { timeoutMs?: number; cancelActive?: boolean; requestId?: string }) => {
  if (exitTriggered) return;
  exitTriggered = true;
  const deadline = Date.now() + (options?.timeoutMs ?? 10_000);
  const result = await hostLifecycle.shutdown({
    timeoutMs: options?.timeoutMs,
    cancelActive: options?.cancelActive,
  });
  if (process.connected && typeof process.send === "function" && options?.requestId) {
    // Let the IPC write complete before process.exit truncates pending I/O.
    // The desktop still checks the matching reply and the exit status.
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        process.off("disconnect", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
      process.once("disconnect", finish);
      try {
        process.send!({ type: "shutdown-result", requestId: options.requestId, ...result }, finish);
      } catch {
        finish(); // The parent may already have closed the channel.
      }
    });
  }
  process.exit(result.ok ? 0 : 1);
};

process.on("message", (raw: unknown) => {
  if (!raw || typeof raw !== "object") return;
  const msg = raw as { type?: string; requestId?: string; timeoutMs?: number; cancelActive?: boolean };
  if (msg.type === "status") {
    if (typeof process.send === "function") {
      try {
        process.send({
          type: "status-result",
          requestId: msg.requestId,
          ...hostLifecycle.getState(),
          workspace: host.store
            ? {
                bound: true,
                root: host.store.root,
                projectId: host.store.projectId,
                workspaceMode: host.store.workspaceMode,
                readOnly: host.store.workspaceMode === "restored-read-only",
              }
            : {
                bound: false,
                root: null,
                projectId: null,
                workspaceMode: null,
                readOnly: false,
              },
        });
      } catch {
        // ignore closed channel
      }
    }
    return;
  }
  if (msg.type === "shutdown") {
    void executeShutdown({
      timeoutMs: typeof msg.timeoutMs === "number" ? msg.timeoutMs : 10_000,
      cancelActive: Boolean(msg.cancelActive),
      requestId: typeof msg.requestId === "string" ? msg.requestId : undefined,
    });
  }
});

process.on("disconnect", () => {
  void executeShutdown({ cancelActive: true, timeoutMs: 10_000 });
});

process.on("SIGINT", () => {
  void executeShutdown({ cancelActive: true, timeoutMs: 10_000 });
});

process.on("SIGTERM", () => {
  void executeShutdown({ cancelActive: true, timeoutMs: 10_000 });
});

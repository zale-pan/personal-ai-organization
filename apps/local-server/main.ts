import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { configureHostBackends, startServer, type WorkspaceHost } from "./http.ts";

const token = process.env.PA_SESSION_TOKEN ?? randomUUID();
const configuredRoot = process.env.PA_PROJECT_ROOT;
const host: WorkspaceHost = { store: null };
if (configuredRoot && existsSync(join(resolve(configuredRoot), ".personal-agent"))) {
  host.store = WorkspaceStore.open(configuredRoot);
  configureHostBackends(host);
}
const staticDir = resolve(process.env.PA_WEB_DIST ?? process.env.PA_BUILD_DIR ?? "apps/web/dist");

const running = await startServer(host, { token, staticDir });
process.stdout.write(`${JSON.stringify({
  url: running.url,
  bound: Boolean(host.store),
  dataPath: host.store?.dataPath ?? null,
  projectId: host.store?.projectId ?? null,
  tokenIssued: Boolean(process.env.PA_SESSION_TOKEN),
})}\n`);

const shutdown = async () => {
  await running.close();
  await host.queue?.close();
  await host.codex?.close();
  await host.runner?.close();
  host.store?.close();
};
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });

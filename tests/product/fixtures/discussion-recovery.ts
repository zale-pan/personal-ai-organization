import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, type WorkspaceHost } from "../../../apps/local-server/http.ts";
import { CollaborationStore } from "../../../packages/collaboration/collaboration-store.ts";
import { WorkspaceStore } from "../../../packages/workspace/project-store.ts";
import { createTempTestDir } from "../test-root.ts";

export async function recoveryFixture(options: {
  web?: string; scenario?: string; interrupt?: WorkspaceHost["collaborationOptions"];
} = {}) {
  const base = createTempTestDir("chat-recovery-");
  const root = join(base, "project");
  const trace = join(base, "trace.jsonl");
  const fixture = fileURLToPath(new URL("./codex-app-server.ts", import.meta.url));
  mkdirSync(root);
  const store = WorkspaceStore.initialize(root, "讨论恢复", [
    { id: "impl", name: "小林", kind: "implementation", backend: "codex-app-server", provider: "openai",
      model: "gpt-5.3-codex", effort: "medium" },
    { id: "rev", name: "小夏", kind: "review", backend: "codex-app-server", provider: "openai",
      model: "gpt-5.3-codex", effort: "medium" },
  ]);
  const collab = new CollaborationStore(store);
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false, collaborationOptions: options.interrupt,
    codexConfig: {
      executable: process.execPath, expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex",
      versionArgs: [fixture, "--version", "ready", trace],
      appServerArgs: [fixture, options.scenario ?? "resume-unavailable", trace],
    },
  };
  const token = "synthetic-recovery";
  const server = await startServer(host, { token, staticDir: options.web });
  const close = async () => {
    await server.close();
    await host.orchestrator?.close();
    await host.developmentLoop?.close();
    await host.queue?.close();
    await host.codex?.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  };
  const headers = { "x-pa-token": token, origin: server.url, "content-type": "application/json" };
  const { workspaceBinding } = await (await fetch(server.url + "/api/state", { headers })).json();
  const post = async (path: string, data: object = {}, expected = 200) => {
    const response = await fetch(server.url + "/api/" + path, {
      headers, method: "POST", body: JSON.stringify({ workspaceBinding, ...data }),
    });
    const body = await response.json();
    if (response.status !== expected) throw new Error(path + " " + response.status + " " + JSON.stringify(body));
    return body;
  };
  const send = async (body: string, mentions = ["impl"]): Promise<string> => {
    const saved = await post("messages", { author: "User", roleId: mentions[0], body, mentions, requestId: randomUUID() }, 201);
    if (!saved.dispatch?.discussionId) throw new Error(JSON.stringify(saved.dispatch));
    return saved.dispatch.discussionId;
  };
  const wait = async (id: string) => {
    for (let i = 0; i < 600; i++) {
      const disc = collab.getDiscussion(id);
      if (disc.state !== "prepared" && disc.state !== "running") return disc;
      await new Promise(done => setTimeout(done, 40));
    }
    throw new Error("timed out waiting for " + id);
  };
  const requests = () => readFileSync(trace, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(row => row.method === "turn/start");
  try {
    const config = await post("collaboration/config", { expectedRevision: 0, requestId: "cfg",
      implementationRoleId: "impl", reviewRoleId: "rev", discussionRoleId: null });
    await post("collaboration/members/prepare", { expectedRevision: config.revision, requestId: "prepare" });
  } catch (error) {
    await close();
    throw error;
  }
  return { host, store, collab, server, token, send, post, wait, requests, close };
}

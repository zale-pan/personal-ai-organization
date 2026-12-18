import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { startServer, type WorkspaceHost } from "../../../apps/local-server/http.ts";
import { CollaborationStore } from "../../../packages/collaboration/collaboration-store.ts";
import { WorkspaceStore } from "../../../packages/workspace/project-store.ts";
import { createCandidate } from "../../../packages/workspace/candidates.ts";
import { createTempTestDir } from "../test-root.ts";

export async function watchPlan(t: TestContext, extra: Partial<WorkspaceHost> = {}) {
  const base = createTempTestDir("watch-steps-");
  const root = join(base, "project");
  mkdirSync(root);
  writeFileSync(join(root, "input.txt"), "alpha\n");
  const store = WorkspaceStore.initialize(root, "test", [
    { id: "impl", name: "实施", kind: "implementation", backend: "deepseek-harness", agentConfig: "deepseek-harness" },
    { id: "review", name: "审核", kind: "review", backend: "codex-app-server", agentConfig: "codex-app-server" },
  ]);
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const host: WorkspaceHost = {
    ...extra, store, autoDiscoverEnabled: false,
    codexConfig: { executable: process.execPath, appServerArgs: [fixture, "watch-approved", join(base, "codex.jsonl")],
      versionArgs: [fixture, "--version", "watch-approved"], expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex" },
    dshConfig: { executable: process.execPath, dshArgs: [
      resolve("tests/product/fixtures/dsh-runtime.ts"), "proposal-json", join(base, "dsh.jsonl"),
    ] },
  };
  const token = "watch-local-fixture";
  const server = await startServer(host, { token });
  t.after(async () => {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    await host.dsh?.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const headers = { "x-pa-token": token, origin: server.url, "content-type": "application/json" };
  const { workspaceBinding } = await (await fetch(server.url + "/api/state", { headers })).json();
  const loop = host.developmentLoop!;
  const collab = new CollaborationStore(store);
  collab.setConfig({ requestId: "roles", expectedRevision: 0, implementationRoleId: "impl",
    reviewRoleId: "review", discussionRoleId: null });
  const task = store.createDraftTask("日期分组", "task");
  const round = store.createDraftRound(task.id, "round", "round");
  const candidate = await createCandidate(store, { projectId: store.projectId, taskId: task.id,
    roundId: round.id, inputs: ["input.txt"], exclusions: [], operationId: "candidate" });
  const plan = await collab.createPlan({
    requestId: "plan", taskId: task.id, roundId: round.id, candidateId: candidate.candidateId,
    title: "input.txt " + root, body: "PRIVATE_TASK_BODY",
    paths: [{ path: "input.txt", operation: "modify" }],
    inputs: [{ path: "input.txt", hash: createHash("sha256").update("alpha\n").digest("hex") }],
    acceptance: [{ id: "AC1", assertion: "[独立审查] input.txt contains alpha-verified" }], visibility: [],
  });
  const post = async (path: string, body: object = {}) => {
    const res = await fetch(server.url + path, { method: "POST", headers, body: JSON.stringify({ ...body, workspaceBinding }) });
    assert(res.ok, await res.text());
  };
  await post("/api/providers/codex/check");
  await post("/api/collaboration/plans/" + plan.planId + "/review", {
    requestId: "review", version: plan.version, fingerprint: plan.fingerprint, maxTurns: 1,
  });
  for (let i = 0; i < 300 && collab.getPlan(plan.planId).state === "review_pending"; i++) await wait(50);
  return { base, root, store, host, token, server, headers, workspaceBinding, loop, collab, task, round, candidate, plan, post };
}

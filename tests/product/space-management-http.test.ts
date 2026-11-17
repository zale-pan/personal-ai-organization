import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { RoundSummaryStore } from "../../packages/memory/round-summary.ts";
import type { LifecycleProvider } from "../../packages/memory/space-manager.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

function testRoot(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const root = resolve(configured);
  if (root.toLowerCase() === resolve(process.cwd()).toLowerCase()) {
    throw new Error("refusing to use project root as PA_TEST_ROOT");
  }
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(join(root, "space-http-"));
}

async function reqJson(
  url: string,
  path: string,
  init: { method?: string; token?: string; origin?: string; body?: unknown },
) {
  const headers: Record<string, string> = {};
  if (init.token !== undefined) headers["x-pa-token"] = init.token;
  if (init.origin !== undefined) headers.origin = init.origin;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${url}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  return {
    status: res.status,
    data: JSON.parse(await res.text()) as Record<string, unknown>,
  };
}

test("Space HTTP endpoints enforce auth, origin, strict fields, host lifecycle closure, workspaceBinding, and READ_ONLY_RESTORE", async () => {
  const base = testRoot();
  const projectRoot = join(base, "proj");
  const store = WorkspaceStore.initialize(projectRoot, "HTTP Space Workspace", [
    { name: "Implementation", kind: "implementation" },
  ]);
  fs.mkdirSync(join(projectRoot, ".personal-agent", "runtime", "tmp-http"), { recursive: true });
  fs.writeFileSync(join(projectRoot, ".personal-agent", "runtime", "tmp-http", "blob.txt"), "http-payload", "utf8");
  const task = draftTask(store, "HTTP Task", "t-req");
  const round = draftRound(store, task.id, "HTTP Round", "r-req");
  const sumStore = new RoundSummaryStore(store);
  sumStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "sum-http-1",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "Initial",
      validation: "Pass",
      importantDefects: "None",
      remaining: "Clean",
      limitations: "None",
    },
  });
  const resStore = new ResourceStore(store);
  const resource = resStore.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "reg-http-1",
    kind: "temporary",
    producerId: "tmp-http",
    path: ".personal-agent/runtime/tmp-http",
    consumer: {
      consumerId: "c-http-1",
      taskId: task.id,
      roundId: round.id,
      reason: "scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(resource.resourceId);

  const host: WorkspaceHost = { store };
  const token = "space-http-token";
  const server = await startServer(host, { token });

  try {
    // Unauthorized & bad origin rejected
    const unauth = await reqJson(server.url, "/api/storage/manage", {});
    assert.equal(unauth.status, 403);

    const badOrigin = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: "http://evil.example",
      body: { projectId: store.projectId, operationId: "p0", resourceIds: [resource.resourceId] },
    });
    assert.equal(badOrigin.status, 403);

    // Without lifecycle provider -> 409 CLOSURE_REQUIRED
    const stateBody = (await reqJson(server.url, "/api/state", { token })).data;
    const noProv = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        projectId: store.projectId,
        operationId: "p-no-prov",
        resourceIds: [resource.resourceId],
        workspaceBinding: stateBody.workspaceBinding,
      },
    });
    assert.equal(noProv.status, 409);
    assert.equal(noProv.data.code, "CLOSURE_REQUIRED");

    // Inject trusted host lifecycle provider
    const lifecycle: LifecycleProvider = {
      readRound: ({ projectId, taskId, roundId }) => {
        const cur = sumStore.getSummary(roundId).locator;
        return {
          projectId,
          taskId,
          roundId,
          version: 1,
          verdict: "verified",
          permission: "closed",
          adoption: "applied",
          summary: { version: cur.version, path: cur.path, contentHash: cur.contentHash },
          activeInputs: [],
          unresolvedPins: [],
          releasableConsumerIds: ["c-http-1"],
        };
      },
    };
    host.lifecycle = lifecycle;

    const managed = await reqJson(server.url, "/api/storage/manage", { token });
    assert.equal(managed.status, 200);
    const binding = managed.data.workspaceBinding;
    assert.ok(binding);

    // Reject extra forged authority fields
    const forged = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "p-forged",
        resourceIds: [resource.resourceId],
        closed: true,
      },
    });
    assert.equal(forged.status, 400);

    // Reject wrong workspaceBinding
    const wrongBind = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: { ...(binding as Record<string, unknown>), epoch: 999 },
        projectId: store.projectId,
        operationId: "p-wrong-bind",
        resourceIds: [resource.resourceId],
      },
    });
    assert.equal(wrongBind.status, 409);
    assert.equal(wrongBind.data.code, "WORKSPACE_CHANGED");

    // Valid release -> plan -> execute -> getOperation
    const relRes = await reqJson(server.url, "/api/storage/release", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "rel-http-1",
        resourceId: resource.resourceId,
        consumerId: "c-http-1",
        expectedLifecycleVersion: 1,
      },
    });
    assert.equal(relRes.status, 200);

    const planRes = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "plan-http-1",
        resourceIds: [resource.resourceId],
      },
    });
    assert.equal(planRes.status, 200);
    assert.equal(planRes.data.status, "ready");

    const execRes = await reqJson(server.url, "/api/storage/execute", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "plan-http-1",
        planId: planRes.data.planId,
        expectedPlanHash: planRes.data.planHash,
        confirmed: true,
      },
    });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.data.status, "cleaned");

    const opRes = await reqJson(server.url, "/api/storage/operations/plan-http-1", { token });
    assert.equal(opRes.status, 200);
    assert.equal(opRes.data.status, "cleaned");

    // Restored read-only workspace rejects POST mutations with 403 READ_ONLY_RESTORE
    const bkDir = join(base, "backups");
    fs.mkdirSync(bkDir, { recursive: true });
    const bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-http-ro",
      destinationRoot: bkDir,
      includeProjectPaths: [],
    });
    const roTarget = join(base, "ro-copy");
    restoreBackup({
      operationId: "rst-http-ro",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: roTarget,
    });

    const swRes = await reqJson(server.url, "/api/workspace", {
      method: "POST",
      token,
      origin: server.url,
      body: { path: roTarget },
    });
    assert.equal(swRes.status, 201);

    const roState = (await reqJson(server.url, "/api/state", { token })).data;
    const roPlan = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: roState.workspaceBinding,
        projectId: store.projectId,
        operationId: "ro-plan",
        resourceIds: [resource.resourceId],
      },
    });
    assert.equal(roPlan.status, 403);
    assert.equal(roPlan.data.code, "READ_ONLY_RESTORE");
  } finally {
    await server.close();
    host.store?.close();
  }
});

test("D02-F05: HTTP recovery locators expose expectedPlanHash & recoverable across state/manage/operation endpoints", async () => {
  const base = testRoot();
  const projectRoot = join(base, "proj-locator");
  const store = WorkspaceStore.initialize(projectRoot, "Locator HTTP Workspace", [
    { name: "Implementation", kind: "implementation" },
  ]);
  const task = draftTask(store, "Locator Task", "req-t-loc");
  const round = draftRound(store, task.id, "Round 1", "req-r-loc");
  const sumStore = new RoundSummaryStore(store);
  sumStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "sum-loc-1",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "Initial",
      validation: "Pass",
      importantDefects: "None",
      remaining: "None",
      limitations: "None",
    },
  });
  const targetDir = join(store.dataPath, "runtime", "loc-dir");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(join(targetDir, "a.txt"), "alpha", "utf8");
  fs.writeFileSync(join(targetDir, "b.txt"), "beta", "utf8");
  const resStore = new ResourceStore(store);
  const rec = resStore.register({
    projectId: store.projectId,
    operationId: "reg-loc-1",
    kind: "temporary",
    path: ".personal-agent/runtime/loc-dir",
    producerId: "tmp-loc-1",
    taskId: task.id,
    roundId: round.id,
    consumer: {
      consumerId: "c-loc-1",
      taskId: task.id,
      roundId: round.id,
      reason: "scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(rec.resourceId);

  const host: WorkspaceHost = {
    store,
    lifecycle: {
      readRound: ({ projectId, taskId, roundId }) => {
        const cur = sumStore.getSummary(roundId).locator;
        return {
          projectId,
          taskId,
          roundId,
          version: 1,
          verdict: "verified",
          permission: "closed",
          adoption: "applied",
          summary: { version: cur.version, path: cur.path, contentHash: cur.contentHash },
          activeInputs: [],
          unresolvedPins: [],
          releasableConsumerIds: ["c-loc-1"],
        };
      },
    },
  };
  const token = "loc-http-token-1234";
  const server = await startServer(host, { token });
  try {
    const state1 = (await reqJson(server.url, "/api/state", { token })).data as {
      workspaceBinding: unknown;
    };
    const binding = state1.workspaceBinding;
    const relRes = await reqJson(server.url, "/api/storage/release", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "rel-loc-http",
        resourceId: rec.resourceId,
        consumerId: "c-loc-1",
        expectedLifecycleVersion: 1,
      },
    });
    assert.equal(relRes.status, 200);
    const planRes = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "op-loc-http",
        resourceIds: [rec.resourceId],
      },
    });
    assert.equal(planRes.status, 200);
    const planData = planRes.data as { planId: string; planHash: string };

    const origUnlink = fs.unlinkSync.bind(fs);
    let hit = false;
    (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((p: fs.PathLike) => {
      if (String(p).includes(".cleanup-quarantine") && !hit) {
        hit = true;
        const err = new Error("EBUSY: busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origUnlink(p);
    }) as typeof fs.unlinkSync;
    try {
      const execBlocked = await reqJson(server.url, "/api/storage/execute", {
        method: "POST",
        token,
        origin: server.url,
        body: {
          workspaceBinding: binding,
          projectId: store.projectId,
          operationId: "op-loc-http",
          planId: planData.planId,
          expectedPlanHash: planData.planHash,
          confirmed: true,
        },
      });
      assert.equal(execBlocked.status, 200);
      assert.equal((execBlocked.data as { remaining: unknown[] }).remaining.length, 1);
    } finally {
      (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = origUnlink;
    }

    const afterState = (await reqJson(server.url, "/api/state", { token })).data as {
      spaceOperations: Array<{ expectedPlanHash: string; recoverable: boolean }>;
    };
    assert.equal(afterState.spaceOperations[0].expectedPlanHash, planData.planHash);
    assert.equal(afterState.spaceOperations[0].recoverable, true);
    const manageRes = (await reqJson(server.url, "/api/storage/manage", { token })).data as {
      operations: Array<{ expectedPlanHash: string; recoverable: boolean }>;
    };
    assert.equal(manageRes.operations[0].expectedPlanHash, planData.planHash);
    assert.equal(manageRes.operations[0].recoverable, true);
    const opGetRes = (await reqJson(server.url, "/api/storage/operations/op-loc-http", { token })).data as {
      operationId: string;
      planId: string;
      expectedPlanHash: string;
      recoverable: boolean;
    };
    assert.equal(opGetRes.expectedPlanHash, planData.planHash);
    assert.equal(opGetRes.recoverable, true);

    const wrongRecover = await reqJson(server.url, "/api/storage/recover", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: "op-loc-http",
        planId: planData.planId,
        expectedPlanHash: "0".repeat(64),
        confirmed: true,
      },
    });
    assert.equal(wrongRecover.status, 409);

    const okRecover = await reqJson(server.url, "/api/storage/recover", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId: store.projectId,
        operationId: opGetRes.operationId,
        planId: opGetRes.planId,
        expectedPlanHash: opGetRes.expectedPlanHash,
        confirmed: true,
      },
    });
    assert.equal(okRecover.status, 200);
    assert.equal((okRecover.data as { status: string }).status, "cleaned");

    const doneOp = (await reqJson(server.url, "/api/storage/operations/op-loc-http", { token })).data as {
      expectedPlanHash: string;
      recoverable: boolean;
    };
    assert.equal(doneOp.recoverable, false);
    assert.equal(doneOp.expectedPlanHash, planData.planHash);
  } finally {
    await server.close();
    host.store?.close();
  }
});

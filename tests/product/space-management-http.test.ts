import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { RoundSummaryStore } from "../../packages/memory/round-summary.ts";
import { SpaceManager, type LifecycleProvider } from "../../packages/memory/space-manager.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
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

test("P4-T02 round-004 LC-F02: production HTTP resolves logical round -> development round summary across reopen, cleans candidate, and rejects multi-match/cross-task/forged/tampered mappings", async () => {
  const base = testRoot();
  const projectRoot = join(base, "proj-lcf02");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(join(projectRoot, "sentinel.txt"), "user-sentinel-v1\n", "utf8");
  const store = WorkspaceStore.initialize(projectRoot, "LC-F02 Space Workspace", [
    { name: "Implementation", kind: "implementation" },
    { name: "Review", kind: "review" },
  ]);

  const task = draftTask(store, "LC-F02 Task", "req-t-lcf02");
  const logicalRound = draftRound(store, task.id, "Logical Round 1", "req-r-lcf02");
  const otherTask = draftTask(store, "Other Task", "req-t-lcf02-other");
  const draftOnlyRound = draftRound(store, task.id, "Ordinary Draft Round", "req-r-lcf02-draft");

  // Materialize a candidate bound to the LOGICAL round_id (as production freeze/candidate creation does)
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: logicalRound.id,
    operationId: "cand-lcf02-1",
    inputs: ["sentinel.txt"],
    exclusions: [],
  });
  const resStore = new ResourceStore(store);
  const candRes = resStore.list().find((r) => r.kind === "candidate" && r.producerId === cand.candidateId);
  assert.ok(candRes);
  assert.equal(candRes.roundId, logicalRound.id);

  // Start initial production HTTP server (NO test-injected host.lifecycle) to ensure development_rounds table
  // and close the development round through real production HTTP
  const devRoundId = "dev-round-lcf02-unique-1";
  const nowTs = new Date().toISOString();
  const initToken = "lcf02-init-token";
  const initHost: WorkspaceHost = { store };
  const initServer = await startServer(initHost, { token: initToken });
  try {
    const initState = (await reqJson(initServer.url, "/api/state", { token: initToken })).data;
    const initBinding = initState.workspaceBinding;
    store.db
      .prepare(
        "INSERT INTO collaboration_plans (" +
          "plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, " +
          "title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, " +
          "state, fingerprint, created_at, updated_at" +
          ") VALUES (?, 1, ?, 1, ?, ?, ?, ?, 'LC-F02 Plan', 'body', '[\"sentinel.txt\"]', '[]', '[\"ok\"]', '{}', '[]', 'approved', ?, ?, ?)",
      )
      .run("plan-lcf02-1", store.projectId, "req-plan-lcf02-1", task.id, logicalRound.id, cand.candidateId, "fp-lcf02-1", nowTs, nowTs);
    store.db
      .prepare(
        "INSERT INTO development_rounds (" +
          "id, project_id, parent_round_id, plan_id, plan_version, plan_fingerprint, " +
          "task_id, round_id, candidate_id, revision, state, write_permission, request_id, " +
          "manifest_hash, manifest_json, commands_json, checks_json, conflicts_json, created_at, updated_at" +
          ") VALUES (?, ?, NULL, ?, 1, ?, ?, ?, ?, 4, 'applied', 0, ?, ?, ?, '[]', '[]', '[]', ?, ?)",
      )
      .run(
        devRoundId,
        store.projectId,
        "plan-lcf02-1",
        "fp-lcf02-1",
        task.id,
        logicalRound.id,
        cand.candidateId,
        "req-dev-lcf02-1",
        "a".repeat(64),
        JSON.stringify({ paths: ["sentinel.txt"], criteria: ["ok"] }),
        nowTs,
        nowTs,
      );

    // Close the development round via real production HTTP (writes summary under devRoundId & releases own consumers)
    const closeRes = await reqJson(initServer.url, `/api/development/rounds/${devRoundId}/close`, {
      method: "POST",
      token: initToken,
      origin: initServer.url,
      body: {
        workspaceBinding: initBinding,
        requestId: "close-dev-lcf02-1",
        expectedRevision: 4,
        manifestHash: "a".repeat(64),
        confirmed: true,
      },
    });
    assert.equal(closeRes.status, 200, JSON.stringify(closeRes.data));
    const closedClosure = closeRes.data.closure as { status: string; stage: string };
    assert.equal(closedClosure.status, "complete");
    assert.equal(closedClosure.stage, "complete");
  } finally {
    await initServer.close();
  }

  // Also register a resource under ordinary draft round (must remain rejected with CLOSURE_REQUIRED)
  fs.mkdirSync(join(store.dataPath, "runtime", "draft-tmp-lcf02"), { recursive: true });
  fs.writeFileSync(join(store.dataPath, "runtime", "draft-tmp-lcf02", "d.txt"), "draft", "utf8");
  const draftRes = resStore.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: draftOnlyRound.id,
    operationId: "reg-draft-lcf02",
    kind: "temporary",
    producerId: "draft-tmp-lcf02",
    path: ".personal-agent/runtime/draft-tmp-lcf02",
    consumer: {
      consumerId: "c-draft-lcf02",
      taskId: task.id,
      roundId: draftOnlyRound.id,
      reason: "draft",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(draftRes.resourceId);

  const projectId = store.projectId;
  // Close store and REOPEN the same isolated project with NO test-injected host.lifecycle
  store.close();

  const reopenedStore = WorkspaceStore.open(projectRoot);
  const host: WorkspaceHost = { store: reopenedStore };
  const token = "lcf02-prod-http-token";
  const server = await startServer(host, { token });

  try {
    const stateData = (await reqJson(server.url, "/api/state", { token })).data;
    const binding = stateData.workspaceBinding;
    assert.ok(binding);

    // 1) Positive production HTTP path: plan -> ready (NOT CLOSURE_REQUIRED), summaryBindings uses devRoundId
    const planRes = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId,
        operationId: "plan-lcf02-prod-1",
        resourceIds: [candRes.resourceId],
      },
    });
    assert.equal(planRes.status, 200, JSON.stringify(planRes.data));
    assert.equal(planRes.data.status, "ready");
    const bindings = planRes.data.summaryBindings as Array<{ roundId: string; baseVersion: number }>;
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].roundId, devRoundId);

    // 2) Execute cleanup on isolated sample -> cleaned, candidate removed, summary updated under devRoundId, sentinel intact
    const execRes = await reqJson(server.url, "/api/storage/execute", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId,
        operationId: "plan-lcf02-prod-1",
        planId: planRes.data.planId,
        expectedPlanHash: planRes.data.planHash,
        confirmed: true,
      },
    });
    assert.equal(execRes.status, 200, JSON.stringify(execRes.data));
    assert.equal(execRes.data.status, "cleaned");
    assert.equal(fs.existsSync(cand.sourcePath), false);
    assert.equal(fs.readFileSync(join(projectRoot, "sentinel.txt"), "utf8"), "user-sentinel-v1\n");

    const updatedSum = new RoundSummaryStore(reopenedStore).getSummary(devRoundId);
    assert.equal(updatedSum.locator.version, bindings[0].baseVersion + 1);
    assert.ok(updatedSum.markdown.includes("[space-cleanup]"));
    assert.ok(updatedSum.markdown.includes("plan-lcf02-prod-1"));

    // 3) Negative: ordinary draft round must still be rejected with 409 CLOSURE_REQUIRED
    const draftPlan = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId,
        operationId: "plan-lcf02-draft-reject",
        resourceIds: [draftRes.resourceId],
      },
    });
    assert.equal(draftPlan.status, 409);
    assert.equal(draftPlan.data.code, "CLOSURE_REQUIRED");

    // 4) Negative: forged/cross-task summary.roundId mapping rejected with IDENTITY_MISMATCH in SpaceManager.plan & release
    fs.mkdirSync(join(reopenedStore.dataPath, "runtime", "forged-tmp-lcf02"), { recursive: true });
    fs.writeFileSync(join(reopenedStore.dataPath, "runtime", "forged-tmp-lcf02", "f.txt"), "forged", "utf8");
    const otherResStore = new ResourceStore(reopenedStore);
    const otherTaskRound = draftRound(reopenedStore, otherTask.id, "Other Task Round", "req-r-other-task");
    const otherTaskRes = otherResStore.register({
      projectId,
      taskId: otherTask.id,
      roundId: otherTaskRound.id,
      operationId: "reg-other-task-lcf02",
      kind: "temporary",
      producerId: "forged-tmp-lcf02",
      path: ".personal-agent/runtime/forged-tmp-lcf02",
      consumer: {
        consumerId: "c-forged-1",
        taskId: otherTask.id,
        roundId: otherTaskRound.id,
        reason: "test",
        releaseCondition: "closed",
        nextTrigger: "cleanup",
      },
    });
    otherResStore.markMaterialized(otherTaskRes.resourceId);

    const forgedSpaceMgr = new SpaceManager(reopenedStore, {
      lifecycle: {
        readRound: ({ projectId: pid, taskId: tid, roundId: rid }) => ({
          projectId: pid,
          taskId: tid,
          roundId: rid,
          version: 1,
          verdict: "verified",
          permission: "closed",
          adoption: "applied",
          summary: {
            roundId: devRoundId, // Forged cross-task mapping to task's devRoundId!
            version: updatedSum.locator.version,
            path: updatedSum.locator.path,
            contentHash: updatedSum.locator.contentHash,
          },
          activeInputs: [],
          unresolvedPins: [],
          releasableConsumerIds: ["c-forged-1"],
        }),
      },
    });
    await assert.rejects(
      () =>
        forgedSpaceMgr.release({
          projectId,
          operationId: "rel-forged-lcf02",
          resourceId: otherTaskRes.resourceId,
          consumerId: "c-forged-1",
          expectedLifecycleVersion: 1,
        }),
      (err: { code?: string }) => err.code === "IDENTITY_MISMATCH",
    );
    await assert.rejects(
      () =>
        forgedSpaceMgr.plan({
          projectId,
          operationId: "plan-forged-lcf02",
          resourceIds: [otherTaskRes.resourceId],
        }),
      (err: { code?: string }) => err.code === "IDENTITY_MISMATCH",
    );

    // 5) Negative: ambiguous multi-match (2 development_rounds sharing the same logical round_id) rejected
    fs.mkdirSync(join(reopenedStore.dataPath, "runtime", "multi-tmp-lcf02"), { recursive: true });
    fs.writeFileSync(join(reopenedStore.dataPath, "runtime", "multi-tmp-lcf02", "m.txt"), "multi", "utf8");
    const multiLogical = draftRound(reopenedStore, task.id, "Multi Logical Round", "req-r-multi-lcf02");
    const multiRes = otherResStore.register({
      projectId,
      taskId: task.id,
      roundId: multiLogical.id,
      operationId: "reg-multi-lcf02",
      kind: "temporary",
      producerId: "multi-tmp-lcf02",
      path: ".personal-agent/runtime/multi-tmp-lcf02",
      consumer: {
        consumerId: "c-multi-lcf02",
        taskId: task.id,
        roundId: multiLogical.id,
        reason: "multi",
        releaseCondition: "closed",
        nextTrigger: "cleanup",
      },
    });
    otherResStore.markMaterialized(multiRes.resourceId);
    reopenedStore.db
      .prepare(
        "INSERT INTO collaboration_plans (" +
          "plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, " +
          "title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, " +
          "state, fingerprint, created_at, updated_at" +
          ") VALUES (?, 1, ?, 1, ?, ?, ?, ?, 'Multi Plan', 'body', '[\"sentinel.txt\"]', '[]', '[\"ok\"]', '{}', '[]', 'approved', ?, ?, ?)",
      )
      .run("plan-multi", projectId, "req-plan-multi", task.id, multiLogical.id, "cand-dev-multi-1", "fp-multi", nowTs, nowTs);
    for (const devId of ["dev-multi-1", "dev-multi-2"]) {
      reopenedStore.db
        .prepare(
          "INSERT INTO development_rounds (" +
            "id, project_id, parent_round_id, plan_id, plan_version, plan_fingerprint, " +
            "task_id, round_id, candidate_id, revision, state, write_permission, request_id, " +
            "manifest_hash, manifest_json, commands_json, checks_json, conflicts_json, created_at, updated_at" +
            ") VALUES (?, ?, NULL, ?, 1, ?, ?, ?, ?, 1, 'applied', 0, ?, ?, ?, '[]', '[]', '[]', ?, ?)",
        )
        .run(
          devId,
          projectId,
          "plan-multi",
          "fp-multi",
          task.id,
          multiLogical.id,
          `cand-${devId}`,
          `req-${devId}`,
          "b".repeat(64),
          JSON.stringify({ paths: ["sentinel.txt"], criteria: ["ok"] }),
          nowTs,
          nowTs,
        );
    }
    const multiPlan = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId,
        operationId: "plan-multi-reject",
        resourceIds: [multiRes.resourceId],
      },
    });
    assert.equal(multiPlan.status, 409);
    assert.equal(multiPlan.data.code, "CLOSURE_REQUIRED");

    // 6) Negative: tampered summary on disk is rejected by production HTTP /api/storage/plan
    fs.mkdirSync(join(reopenedStore.dataPath, "runtime", "tamper-tmp-lcf02"), { recursive: true });
    fs.writeFileSync(join(reopenedStore.dataPath, "runtime", "tamper-tmp-lcf02", "t.txt"), "tamper", "utf8");
    const tamperRes = otherResStore.register({
      projectId,
      taskId: task.id,
      roundId: logicalRound.id,
      operationId: "reg-tamper-lcf02",
      kind: "temporary",
      producerId: "tamper-tmp-lcf02",
      path: ".personal-agent/runtime/tamper-tmp-lcf02",
      consumer: {
        consumerId: "c-tamper-lcf02",
        taskId: task.id,
        roundId: logicalRound.id,
        reason: "tamper",
        releaseCondition: "closed",
        nextTrigger: "cleanup",
      },
    });
    otherResStore.markMaterialized(tamperRes.resourceId);
    otherResStore.release({
      projectId,
      resourceId: tamperRes.resourceId,
      operationId: "rel-tamper-lcf02",
      consumerId: "c-tamper-lcf02",
    });

    const sumAbs = join(projectRoot, updatedSum.locator.path);
    fs.appendFileSync(sumAbs, "\nTAMPERED\n", "utf8");
    const tamperPlan = await reqJson(server.url, "/api/storage/plan", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding,
        projectId,
        operationId: "plan-tamper-reject",
        resourceIds: [tamperRes.resourceId],
      },
    });
    assert.equal(tamperPlan.status, 409);
    assert.ok(
      tamperPlan.data.code === "TAMPERED" || tamperPlan.data.code === "IDENTITY_MISMATCH",
      `unexpected code: ${JSON.stringify(tamperPlan.data)}`,
    );
  } finally {
    await server.close();
    reopenedStore.close();
  }
});

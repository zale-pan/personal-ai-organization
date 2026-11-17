import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { RoundSummaryStore } from "../../packages/memory/round-summary.ts";
import { inspectStorage } from "../../packages/memory/storage-preview.ts";
import {
  SpaceManager,
  SpaceManagerError,
  type LifecycleProvider,
  type RoundLifecycleSnapshot,
} from "../../packages/memory/space-manager.ts";
import { createBackup, verifyBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { createCandidate, compareCandidate, getCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { acquireWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";
import { RunStore } from "../../packages/execution/run-store.ts";

function testRoot(prefix = "space-prod-"): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const root = resolve(configured);
  if (root.toLowerCase() === resolve(process.cwd()).toLowerCase()) {
    throw new Error("refusing to use project root as PA_TEST_ROOT");
  }
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(join(root, prefix));
}

function setupClosedWorkspace() {
  const base = testRoot();
  const projectRoot = join(base, "proj");
  fs.mkdirSync(join(projectRoot, "src"), { recursive: true });
  fs.writeFileSync(join(projectRoot, "src", "app.ts"), "export const v = 1;\n", "utf8");
  const store = WorkspaceStore.initialize(projectRoot, "Space Test Workspace", [
    { name: "Implementation", kind: "implementation" },
  ]);
  const task = draftTask(store, "Space Task", "req-task-1");
  const round = draftRound(store, task.id, "Round 1", "req-round-1");
  const summaryStore = new RoundSummaryStore(store);
  const sum = summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "sum-op-1",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "Initial round changes",
      validation: "npm test passed",
      importantDefects: "Known defect #1",
      remaining: "Cleanup workspace artifacts",
      limitations: "Synthetic fixture limit",
    },
  });
  return { base, projectRoot, store, task, round, summaryStore, sum };
}

test("SpaceManager handles nested temporary bytes, release gating, execute cleanup, summary update, backup/restore, and clean DB", async () => {
  const { base, projectRoot, store, task, round, summaryStore, sum } = setupClosedWorkspace();
  const resStore = new ResourceStore(store);

  const parentDir = join(projectRoot, ".personal-agent", "runtime", "eligible");
  const childDir = join(parentDir, "nested");
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(join(parentDir, "top.bin"), "1234567890", "utf8"); // 10 bytes
  fs.writeFileSync(join(childDir, "inner.bin"), "12345", "utf8"); // 5 bytes

  const parentRes = resStore.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "reg-parent",
    kind: "temporary",
    producerId: "tmp-parent",
    path: ".personal-agent/runtime/eligible",
    consumer: {
      consumerId: "c-parent",
      taskId: task.id,
      roundId: round.id,
      reason: "parent scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  const childRes = resStore.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "reg-child",
    kind: "temporary",
    producerId: "tmp-child",
    path: ".personal-agent/runtime/eligible/nested",
    consumer: {
      consumerId: "c-child",
      taskId: task.id,
      roundId: round.id,
      reason: "nested scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });

  const snap = inspectStorage(store);
  assert.equal(snap.totals.registeredPathBytes, 15);

  const lifecycle: LifecycleProvider = {
    readRound: ({ projectId, taskId, roundId }) => {
      const cur = summaryStore.getSummary(roundId).locator;
      return {
        projectId,
        taskId,
        roundId,
        version: 2,
        verdict: "verified",
        permission: "closed",
        adoption: "applied",
        summary: {
          version: cur.version,
          path: cur.path,
          contentHash: cur.contentHash,
        },
        activeInputs: [],
        unresolvedPins: [],
        releasableConsumerIds: ["c-parent", "c-child"],
      };
    },
  };

  const manager = new SpaceManager(store, { lifecycle });

  await assert.rejects(
    () =>
      manager.release({
        projectId: store.projectId,
        operationId: "rel-stale",
        resourceId: parentRes.resourceId,
        consumerId: "c-parent",
        expectedLifecycleVersion: 1,
      }),
    (err: unknown) => err instanceof SpaceManagerError && err.code === "STALE_VERSION",
  );

  const blockedPlan = await manager.plan({
    projectId: store.projectId,
    operationId: "plan-blocked-1",
    resourceIds: [parentRes.resourceId],
  });
  assert.equal(blockedPlan.status, "blocked");
  assert.ok(blockedPlan.blocked[0].reasons.includes("CONSUMERS_ACTIVE"));

  await manager.release({
    projectId: store.projectId,
    operationId: "rel-parent",
    resourceId: parentRes.resourceId,
    consumerId: "c-parent",
    expectedLifecycleVersion: 2,
  });
  await manager.release({
    projectId: store.projectId,
    operationId: "rel-child",
    resourceId: childRes.resourceId,
    consumerId: "c-child",
    expectedLifecycleVersion: 2,
  });

  const readyPlan = await manager.plan({
    projectId: store.projectId,
    operationId: "plan-ready-1",
    resourceIds: [childRes.resourceId, parentRes.resourceId],
  });
  assert.equal(readyPlan.status, "ready");
  assert.equal(readyPlan.cost.logicalReclaimableBytes, 15);

  const execRes = await manager.execute({
    projectId: store.projectId,
    operationId: readyPlan.operationId,
    planId: readyPlan.planId,
    expectedPlanHash: readyPlan.planHash,
    confirmed: true,
  });
  assert.equal(execRes.status, "cleaned");
  assert.equal(execRes.cleanedResourceIds.length, 2);
  assert.equal(execRes.cost.logicalDeletedBytes, 15);
  assert.equal(fs.existsSync(parentDir), false);

  const updatedSum = summaryStore.getSummary(round.id);
  assert.equal(updatedSum.locator.version, sum.locator.version + 1);
  assert.match(updatedSum.markdown, /\[space-cleanup\]/);
  assert.match(updatedSum.markdown, /Known defect #1/);
  assert.match(updatedSum.markdown, /Synthetic fixture limit/);

  const postInspected = await manager.inspect();
  assert.equal(postInspected.entries.every((e) => e.presence === "cleaned"), true);
  assert.equal(
    postInspected.operations.some((o) => o.operationId === "plan-ready-1" && o.status === "cleaned"),
    true,
  );

  // Check SP12 cleanliness: completed plan/pending removed; result minimal
  const cleanupRows = store.db
    .prepare("SELECT key, result FROM requests WHERE key LIKE '__pa_internal__:cleanup:%'")
    .all() as Array<{ key: string; result: string }>;
  assert.equal(cleanupRows.some((r) => r.key.includes(":pending:")), false);
  assert.equal(cleanupRows.some((r) => r.key === `__pa_internal__:cleanup:plan:${readyPlan.planId}`), false);
  assert.equal(cleanupRows.some((r) => r.key.includes(":result:")), true);

  // Backup + verify + restore should succeed cleanly with cleaned resources
  const bkDest = join(base, "backups");
  fs.mkdirSync(bkDest, { recursive: true });
  const backup = await createBackup(store, {
    projectId: store.projectId,
    operationId: "bk-after-clean",
    destinationRoot: bkDest,
    includeProjectPaths: ["src/app.ts"],
  });
  const verified = verifyBackup({
    backupPath: backup.backupPath,
    expectedProjectId: store.projectId,
    expectedManifestHash: backup.manifestHash,
  });
  assert.equal(verified.verified, true);
  const restored = restoreBackup({
    operationId: "rst-after-clean",
    backupPath: backup.backupPath,
    expectedProjectId: store.projectId,
    expectedManifestHash: backup.manifestHash,
    targetRoot: join(base, "restored-proj"),
  });
  assert.equal(restored.mode, "restored-read-only");

  store.close();
});

test("SpaceManager recovers interrupted cleanup, handles summary CAS re-sync, blocks concurrent retain, and keeps cleaned candidates/runs readable", async () => {
  const { projectRoot, store, task, round, summaryStore } = setupClosedWorkspace();

  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "cand-op-1",
    inputs: ["src"],
    exclusions: [],
  });
  const lease = await acquireWriteLease(store, {
    candidateId: cand.candidateId,
    ownerId: "owner-1",
    operationId: "lease-op-1",
  });
  await releaseWriteLease(store, lease);

  const runs = new RunStore(store);
  const run = runs.create({
    taskId: task.id,
    roundId: round.id,
    backend: "local-diagnostic",
    requestId: "run-req-1",
  });
  const runDir = join(store.dataPath, "runs", run.id);
  fs.writeFileSync(join(runDir, "command.json"), JSON.stringify({ runId: run.id }), "utf8");
  fs.writeFileSync(join(runDir, "result.json"), JSON.stringify({ runId: run.id, state: "succeeded" }), "utf8");
  fs.writeFileSync(join(runDir, "stdout.bin"), "hello-run", "utf8");
  runs.finish(run.id, "succeeded", 0, "ok", 9, 0, false, "0".repeat(64), null);

  const resStore = new ResourceStore(store);
  const candRes = resStore.list().find((r) => r.producerId === cand.candidateId)!;
  const runRes = resStore.list().find((r) => r.producerId === run.id)!;

  let externalSummaryVersion = 1;
  const lifecycle: LifecycleProvider = {
    readRound: ({ projectId, taskId, roundId }): RoundLifecycleSnapshot => {
      const cur = summaryStore.getSummary(roundId).locator;
      return {
        projectId,
        taskId,
        roundId,
        version: 1,
        verdict: "failed",
        permission: "closed",
        adoption: "discarded",
        summary: { version: cur.version, path: cur.path, contentHash: cur.contentHash },
        activeInputs: [],
        unresolvedPins: [],
        releasableConsumerIds: [`candidate:${cand.candidateId}`, `run:${run.id}`],
      };
    },
  };

  const mgr = new SpaceManager(store, { lifecycle });
  await mgr.release({
    projectId: store.projectId,
    operationId: "rel-cand",
    resourceId: candRes.resourceId,
    consumerId: `candidate:${cand.candidateId}`,
    expectedLifecycleVersion: 1,
  });
  await mgr.release({
    projectId: store.projectId,
    operationId: "rel-run",
    resourceId: runRes.resourceId,
    consumerId: `run:${run.id}`,
    expectedLifecycleVersion: 1,
  });

  const plan = await mgr.plan({
    projectId: store.projectId,
    operationId: "plan-cr-1",
    resourceIds: [candRes.resourceId, runRes.resourceId],
  });
  assert.equal(plan.status, "ready");

  const pausedMgr = new SpaceManager(store, {
    lifecycle,
    onStage: async (stage) => {
      if (stage === "target_quarantined") {
        // While quarantined lock is held, concurrent recover & ResourceStore.retain must fail
        await assert.rejects(
          () =>
            mgr.recover({
              projectId: store.projectId,
              operationId: "plan-cr-1",
              planId: plan.planId,
              expectedPlanHash: plan.planHash,
              confirmed: true,
            }),
          (err: unknown) => err instanceof SpaceManagerError && err.code === "RESOURCE_BUSY",
        );
        assert.throws(
          () =>
            resStore.retain({
              projectId: store.projectId,
              resourceId: candRes.resourceId,
              operationId: "retain-blocked",
              consumer: {
                consumerId: "late-consumer",
                taskId: task.id,
                roundId: round.id,
                reason: "late",
                releaseCondition: "none",
                nextTrigger: "never",
              },
            }),
          (err: unknown) => (err as { code?: string })?.code === "RESOURCE_BUSY",
        );
        throw new Error("simulated crash at target_quarantined");
      }
    },
  });

  await assert.rejects(
    () =>
      pausedMgr.execute({
        projectId: store.projectId,
        operationId: "plan-cr-1",
        planId: plan.planId,
        expectedPlanHash: plan.planHash,
        confirmed: true,
      }),
    /simulated crash/,
  );

  // Simulate crash recovery paused right after target_removed & external summary CAS bump
  const bumpMgr = new SpaceManager(store, {
    lifecycle,
    onStage: async (stage) => {
      if (stage === "result_persisted" && externalSummaryVersion === 1) {
        const cur = summaryStore.getSummary(round.id);
        summaryStore.writeSummary({
          projectId: store.projectId,
          taskId: task.id,
          roundId: round.id,
          operationId: "ext-sum-bump",
          expectedVersion: cur.locator.version,
          summary: {
            result: "verified",
            changes: "External update at v2",
            validation: "v2 validation",
            importantDefects: "Known defect #1\nv2 defect",
            remaining: "v2 remaining",
            limitations: "Synthetic fixture limit",
          },
        });
        externalSummaryVersion = 2;
      }
    },
  });

  await assert.rejects(
    () =>
      bumpMgr.recover({
        projectId: store.projectId,
        operationId: "plan-cr-1",
        planId: plan.planId,
        expectedPlanHash: plan.planHash,
        confirmed: true,
      }),
    (err: unknown) => err instanceof SpaceManagerError && err.code === "STALE_VERSION",
  );

  // Second recover re-binds on v2 and completes cleanly
  const rec = await mgr.recover({
    projectId: store.projectId,
    operationId: "plan-cr-1",
    planId: plan.planId,
    expectedPlanHash: plan.planHash,
    confirmed: true,
  });
  assert.equal(rec.status, "cleaned");
  assert.equal(rec.summaryBindings[0].version, 3);
  assert.match(summaryStore.getSummary(round.id).markdown, /External update at v2/);

  // Cleaned candidate & run remain readable with note and no recreated directories
  const gotCand = await getCandidate(store, cand.candidateId);
  assert.equal(gotCand.materialsCleaned, true);
  assert.equal(gotCand.cleanupNote, "原运行材料已清理");
  assert.equal(fs.existsSync(join(store.dataPath, "workspaces", cand.candidateId)), false);
  await assert.rejects(() => compareCandidate(store, cand.candidateId), /原运行材料已清理/);

  const gotRun = runs.get(run.id);
  assert.equal(gotRun.materialsCleaned, true);
  assert.equal(gotRun.cleanupNote, "原运行材料已清理");
  assert.equal(runs.log(run.id, "stdout", 0).cleanupNote, "原运行材料已清理");
  assert.equal(fs.existsSync(runDir), false);

  store.close();
});

test("D02-F01/D02-F02: recover rechecks live authority, allows legal reentry, and rejects claimed/quarantined tampering", async () => {
  // 1. D02-F01: authority revoked / missing / active pin / new consumer / held lease block recover across claimed & quarantined; restores on legal reentry
  {
    const { base: _base, store, task, round, sum, summaryStore, projectRoot } = setupClosedWorkspace();
    const resStore = new ResourceStore(store);
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "cand-f01-1",
      inputs: ["src"],
      exclusions: [],
    });
    const candRes = resStore.list().find((r) => r.producerId === cand.candidateId)!;
    let currentPermission: "closed" | "active" | "unknown" = "closed";
    let missingSnapshot = false;
    let unresolvedPins: Array<{ resourceId?: string; path?: string; reason: string; nextTrigger: string }> = [];
    const dynamicLifecycle: LifecycleProvider = {
      readRound: async ({ projectId, taskId, roundId }) => {
        if (missingSnapshot) return null;
        return {
          projectId,
          taskId,
          roundId,
          version: 1,
          verdict: "verified",
          permission: currentPermission,
          adoption: "applied",
          summary: {
            version: sum.locator.version,
            path: sum.locator.path,
            contentHash: sum.locator.contentHash,
          },
          activeInputs: [],
          unresolvedPins,
          releasableConsumerIds: candRes.consumers.map((c) => c.consumerId),
        };
      },
    };

    const mgr = new SpaceManager(store, { lifecycle: dynamicLifecycle });
    await mgr.release({
      projectId: store.projectId,
      operationId: "rel-f01-1",
      resourceId: candRes.resourceId,
      consumerId: candRes.consumers[0].consumerId,
      expectedLifecycleVersion: 1,
    });
    const plan = await mgr.plan({
      projectId: store.projectId,
      operationId: "op-f01-1",
      resourceIds: [candRes.resourceId],
    });
    assert.equal(plan.status, "ready");

    // Interrupt at claim_persisted
    const crashClaim = new SpaceManager(store, {
      lifecycle: dynamicLifecycle,
      onStage: async (stage) => {
        if (stage === "claim_persisted") throw new Error("pause claim_persisted");
      },
    });
    await assert.rejects(
      () =>
        crashClaim.execute({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      /pause claim_persisted/,
    );

    const targetAbs = join(projectRoot, candRes.path);
    // Permission -> active blocks recover & preserves files
    currentPermission = "active";
    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "CLOSURE_REQUIRED",
    );
    assert.equal(fs.existsSync(targetAbs), true);

    // Permission -> unknown & missing lifecycle both block
    currentPermission = "unknown";
    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "CLOSURE_REQUIRED",
    );
    missingSnapshot = true;
    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "CLOSURE_REQUIRED",
    );
    missingSnapshot = false;
    currentPermission = "closed";

    // Unresolved pin added after claim blocks & then clears
    unresolvedPins = [{ resourceId: candRes.resourceId, path: candRes.path, reason: "pin", nextTrigger: "clear" }];
    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "PLAN_STALE",
    );
    unresolvedPins = [];

    // Pause again at target_quarantined, test active permission + held lease block, then allow legal recovery
    const crashQuarantine = new SpaceManager(store, {
      lifecycle: dynamicLifecycle,
      onStage: async (stage) => {
        if (stage === "target_quarantined") throw new Error("pause target_quarantined");
      },
    });
    await assert.rejects(
      () =>
        crashQuarantine.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      /pause target_quarantined/,
    );

    // Now permission flips active while in quarantined stage -> must reject without deleting quarantine contents
    currentPermission = "active";
    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "CLOSURE_REQUIRED",
    );

    // Held write lease while quarantined (e.g. pre-existing or external lease row) -> blocks
    currentPermission = "closed";
    const leaseProjKey = `__pa_internal__:lease_project:${store.projectId}`;
    const leaseIdKey = "__pa_internal__:lease_id:lease-f01";
    store.db
      .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, 'internal', ?)")
      .run(leaseProjKey, JSON.stringify({ lastGeneration: 1, heldLeaseId: "lease-f01" }));
    store.db
      .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, 'internal', ?)")
      .run(
        leaseIdKey,
        JSON.stringify({
          leaseId: "lease-f01",
          projectId: store.projectId,
          candidateId: cand.candidateId,
          ownerId: "lease-holder",
          operationId: "lease-op-f01",
          generation: 1,
          state: "held",
          ownerPid: process.pid,
          acquiredAt: new Date().toISOString(),
          releasedAt: null,
        }),
      );
    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "PLAN_STALE",
    );
    store.db.prepare("DELETE FROM requests WHERE key IN (?, ?)").run(leaseProjKey, leaseIdKey);

    // Legal conditions restored -> explicit recover completes cleanly
    const finished = await mgr.recover({
      projectId: store.projectId,
      operationId: plan.operationId,
      planId: plan.planId,
      expectedPlanHash: plan.planHash,
      confirmed: true,
    });
    assert.equal(finished.status, "cleaned");
    assert.equal(fs.existsSync(targetAbs), false);
    assert.match(summaryStore.getSummary(round.id).markdown, /\[space-cleanup\]/);

    // Completed historical result replay must not delete a newly created file at the same path
    fs.mkdirSync(targetAbs, { recursive: true });
    fs.writeFileSync(join(targetAbs, "new-unrelated.txt"), "keep me", "utf8");
    const replay = await mgr.recover({
      projectId: store.projectId,
      operationId: plan.operationId,
      planId: plan.planId,
      expectedPlanHash: plan.planHash,
      confirmed: true,
    });
    assert.equal(replay.status, "cleaned");
    assert.equal(fs.existsSync(join(targetAbs, "new-unrelated.txt")), true);
    store.close();
  }

  // 2. D02-F02: new file / replacement / missing at claimed & quarantined, plus foreign entry in quarantine dir
  for (const mode of ["claimed_new_file", "claimed_replace", "claimed_missing", "quarantined_new_file", "quarantined_foreign_entry", "quarantined_missing"] as const) {
    const { store, task, round, sum, projectRoot } = setupClosedWorkspace();
    const resStore = new ResourceStore(store);
    const rtRel = `.personal-agent/runtime/f02-${mode}`;
    const rtAbs = join(projectRoot, rtRel);
    fs.mkdirSync(rtAbs, { recursive: true });
    fs.writeFileSync(join(rtAbs, "orig.txt"), "orig", "utf8");
    const reg = resStore.register({
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: `ret-${mode}`,
      kind: "temporary",
      producerId: `f02-${mode}`,
      path: rtRel,
      consumer: {
        consumerId: `c-${mode}`,
        taskId: task.id,
        roundId: round.id,
        reason: "temp",
        releaseCondition: "closed",
        nextTrigger: "clean",
      },
    });
    const lifecycle: LifecycleProvider = {
      readRound: async ({ projectId, taskId, roundId }) => ({
        projectId,
        taskId,
        roundId,
        version: 1,
        verdict: "verified",
        permission: "closed",
        adoption: "not_applicable",
        summary: {
          version: sum.locator.version,
          path: sum.locator.path,
          contentHash: sum.locator.contentHash,
        },
        activeInputs: [],
        unresolvedPins: [],
        releasableConsumerIds: [`c-${mode}`],
      }),
    };
    const mgr = new SpaceManager(store, { lifecycle });
    await mgr.release({
      projectId: store.projectId,
      operationId: `rel-${mode}`,
      resourceId: reg.resourceId,
      consumerId: `c-${mode}`,
      expectedLifecycleVersion: 1,
    });
    const plan = await mgr.plan({
      projectId: store.projectId,
      operationId: `op-${mode}`,
      resourceIds: [reg.resourceId],
    });
    const pauseStage = mode.startsWith("claimed_") ? "claim_persisted" : "target_quarantined";
    const pauser = new SpaceManager(store, {
      lifecycle,
      onStage: async (stage) => {
        if (stage === pauseStage) throw new Error(`pause-${pauseStage}`);
      },
    });
    await assert.rejects(
      () =>
        pauser.execute({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      new RegExp(`pause-${pauseStage}`),
    );

    const pendingRow = store.db
      .prepare("SELECT result FROM requests WHERE key = ?")
      .get(`__pa_internal__:cleanup:pending:${plan.operationId}`) as { result: string };
    const pendingObj = JSON.parse(pendingRow.result) as {
      quarantineRootRel: string;
      targets: Array<{ quarantineRel: string }>;
    };
    const qOpAbs = join(store.dataPath, pendingObj.quarantineRootRel);
    const qTargetAbs = join(store.dataPath, pendingObj.targets[0].quarantineRel);
    let foreignFileAbs = "";

    if (mode === "claimed_new_file") {
      fs.writeFileSync(join(rtAbs, "unapproved.txt"), "new", "utf8");
    } else if (mode === "claimed_replace") {
      fs.rmSync(rtAbs, { recursive: true, force: true });
      fs.mkdirSync(rtAbs, { recursive: true });
      fs.writeFileSync(join(rtAbs, "orig.txt"), "replacement", "utf8");
    } else if (mode === "claimed_missing") {
      fs.rmSync(rtAbs, { recursive: true, force: true });
    } else if (mode === "quarantined_new_file") {
      fs.writeFileSync(join(qTargetAbs, "unapproved.txt"), "new-q", "utf8");
    } else if (mode === "quarantined_foreign_entry") {
      foreignFileAbs = join(qOpAbs, "foreign-unrelated.txt");
      fs.writeFileSync(foreignFileAbs, "keep-foreign", "utf8");
    } else if (mode === "quarantined_missing") {
      fs.rmSync(qTargetAbs, { recursive: true, force: true });
    }

    await assert.rejects(
      () =>
        mgr.recover({
          projectId: store.projectId,
          operationId: plan.operationId,
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          confirmed: true,
        }),
      (err: unknown) =>
        err instanceof SpaceManagerError &&
        (err.code === "PLAN_STALE" || err.code === "IDENTITY_MISMATCH"),
    );

    if (mode === "claimed_new_file" || mode === "claimed_replace") {
      assert.equal(fs.existsSync(rtAbs), true);
    }
    if (mode === "quarantined_new_file") {
      assert.equal(fs.existsSync(join(qTargetAbs, "unapproved.txt")), true);
    }
    if (mode === "quarantined_foreign_entry") {
      assert.equal(fs.existsSync(foreignFileAbs), true);
      assert.equal(fs.existsSync(qTargetAbs), true);
    }
    store.close();
  }
});

test("D02-F02 & D02-F05: partial quarantine deletion resumes cleanly while rejecting unproven missing or added entries", async () => {
  const { store, task, round, summaryStore } = setupClosedWorkspace();
  const resStore = new ResourceStore(store);
  const targetDir = join(store.dataPath, "runtime", "multi-partial");
  fs.mkdirSync(join(targetDir, "nested"), { recursive: true });
  fs.writeFileSync(join(targetDir, "first.log"), "first", "utf8");
  fs.writeFileSync(join(targetDir, "nested", "second.log"), "second", "utf8");

  const rec = resStore.register({
    projectId: store.projectId,
    operationId: "reg-f02-1",
    kind: "temporary",
    path: ".personal-agent/runtime/multi-partial",
    producerId: "tmp-f02-1",
    taskId: task.id,
    roundId: round.id,
    consumer: {
      consumerId: "c-f02-1",
      taskId: task.id,
      roundId: round.id,
      reason: "scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(rec.resourceId);

  const lifecycle: LifecycleProvider = {
    readRound: ({ projectId, taskId, roundId }) => {
      const cur = summaryStore.getSummary(roundId).locator;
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
        releasableConsumerIds: ["c-f02-1", "c-f02-2"],
      };
    },
  };

  const mgr = new SpaceManager(store, { lifecycle });
  await mgr.release({
    projectId: store.projectId,
    operationId: "rel-f02-1",
    resourceId: rec.resourceId,
    consumerId: "c-f02-1",
    expectedLifecycleVersion: 1,
  });
  const plan = await mgr.plan({
    projectId: store.projectId,
    operationId: "op-f02-partial",
    resourceIds: [rec.resourceId],
  });
  assert.equal(plan.status, "ready");

  const origUnlink = fs.unlinkSync.bind(fs);
  let unlinkedCount = 0;
  let injectedEbusy = false;
  (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((p: fs.PathLike) => {
    if (String(p).includes(".cleanup-quarantine")) {
      if (unlinkedCount >= 1 && !injectedEbusy) {
        injectedEbusy = true;
        const err = new Error("EBUSY: resource busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      unlinkedCount += 1;
    }
    return origUnlink(p);
  }) as typeof fs.unlinkSync;

  try {
    const partialRes = await mgr.execute({
      projectId: store.projectId,
      operationId: plan.operationId,
      planId: plan.planId,
      expectedPlanHash: plan.planHash,
      confirmed: true,
    });
    assert.equal(partialRes.remaining.length, 1);
    assert.equal(partialRes.remaining[0].code, "RESOURCE_BUSY");
  } finally {
    (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = origUnlink;
  }

  assert.equal(injectedEbusy, true);
  assert.equal(unlinkedCount, 1);

  const opBeforeRecover = mgr.getOperation(plan.operationId);
  assert.equal(opBeforeRecover.recoverable, true);
  assert.equal(opBeforeRecover.expectedPlanHash, plan.planHash);

  const recovered = await mgr.recover({
    projectId: store.projectId,
    operationId: plan.operationId,
    planId: plan.planId,
    expectedPlanHash: plan.planHash,
    confirmed: true,
  });
  assert.equal(recovered.status, "cleaned");
  assert.equal(recovered.remaining.length, 0);
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(mgr.getOperation(plan.operationId).recoverable, false);

  // Also ensure unproven manual file unlink at target_quarantined (no deletionProgress) is rejected as IDENTITY_MISMATCH
  const targetUnproven = join(store.dataPath, "runtime", "unproven");
  fs.mkdirSync(targetUnproven, { recursive: true });
  fs.writeFileSync(join(targetUnproven, "log.txt"), "log", "utf8");
  fs.writeFileSync(join(targetUnproven, "keep.txt"), "keep", "utf8");
  const rec2 = resStore.register({
    projectId: store.projectId,
    operationId: "reg-f02-2",
    kind: "temporary",
    path: ".personal-agent/runtime/unproven",
    producerId: "tmp-f02-2",
    taskId: task.id,
    roundId: round.id,
    consumer: {
      consumerId: "c-f02-2",
      taskId: task.id,
      roundId: round.id,
      reason: "scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(rec2.resourceId);
  await mgr.release({
    projectId: store.projectId,
    operationId: "rel-f02-2",
    resourceId: rec2.resourceId,
    consumerId: "c-f02-2",
    expectedLifecycleVersion: 1,
  });
  const plan2 = await mgr.plan({
    projectId: store.projectId,
    operationId: "op-f02-unproven",
    resourceIds: [rec2.resourceId],
  });
  const pauser2 = new SpaceManager(store, {
    lifecycle,
    onStage(stage) {
      if (stage === "target_quarantined") {
        throw new Error("pause-after-quarantine");
      }
    },
  });
  await assert.rejects(
    () =>
      pauser2.execute({
        projectId: store.projectId,
        operationId: plan2.operationId,
        planId: plan2.planId,
        expectedPlanHash: plan2.planHash,
        confirmed: true,
      }),
    /pause-after-quarantine/,
  );
  const pendingRow2 = store.db
    .prepare("SELECT result FROM requests WHERE key = ?")
    .get(`__pa_internal__:cleanup:pending:${plan2.operationId}`) as { result: string };
  const qTarget2 = join(
    store.dataPath,
    (JSON.parse(pendingRow2.result) as { targets: Array<{ quarantineRel: string }> }).targets[0].quarantineRel,
  );
  fs.unlinkSync(join(qTarget2, "log.txt"));
  await assert.rejects(
    () =>
      mgr.recover({
        projectId: store.projectId,
        operationId: plan2.operationId,
        planId: plan2.planId,
        expectedPlanHash: plan2.planHash,
        confirmed: true,
      }),
    (err: unknown) => err instanceof SpaceManagerError && err.code === "IDENTITY_MISMATCH",
  );
  store.close();
});

test("D02-F02: committed root deletion progress recovers to cleaned while preserving authority checks and rejecting incomplete or reappeared states", async () => {
  const { projectRoot, store, task, round, summaryStore } = setupClosedWorkspace();
  const resStore = new ResourceStore(store);
  const targetDir = join(store.dataPath, "runtime", "root-committed");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(join(targetDir, "item.log"), "root-committed-payload", "utf8");

  const rec = resStore.register({
    projectId: store.projectId,
    operationId: "reg-f02-root-commit",
    kind: "temporary",
    path: ".personal-agent/runtime/root-committed",
    producerId: "tmp-f02-root-commit",
    taskId: task.id,
    roundId: round.id,
    consumer: {
      consumerId: "c-f02-root-commit",
      taskId: task.id,
      roundId: round.id,
      reason: "scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(rec.resourceId);

  let closedPermission: "closed" | "active" = "closed";
  const makeLifecycle = (s: WorkspaceStore): LifecycleProvider => {
    const sStore = new RoundSummaryStore(s);
    return {
      readRound: ({ projectId, taskId, roundId }) => {
        const cur = sStore.getSummary(roundId).locator;
        return {
          projectId,
          taskId,
          roundId,
          version: 1,
          verdict: "verified",
          permission: closedPermission,
          adoption: "applied",
          summary: { version: cur.version, path: cur.path, contentHash: cur.contentHash },
          activeInputs: [],
          unresolvedPins: [],
          releasableConsumerIds: ["c-f02-root-commit"],
        };
      },
    };
  };

  const mgr = new SpaceManager(store, { lifecycle: makeLifecycle(store) });
  await mgr.release({
    projectId: store.projectId,
    operationId: "rel-f02-root-commit",
    resourceId: rec.resourceId,
    consumerId: "c-f02-root-commit",
    expectedLifecycleVersion: 1,
  });
  const plan = await mgr.plan({
    projectId: store.projectId,
    operationId: "op-f02-root-commit",
    resourceIds: [rec.resourceId],
  });
  assert.equal(plan.status, "ready");

  let armed = false;
  const rawExec = store.db.exec.bind(store.db);
  store.db.exec = ((sql: string) => {
    const out = rawExec(sql);
    if (armed && sql.includes("COMMIT")) {
      throw new Error("SIMULATED_CRASH_AFTER_ROOT_PROGRESS_COMMIT");
    }
    return out;
  }) as typeof store.db.exec;
  const rawPrepare = store.db.prepare.bind(store.db);
  store.db.prepare = ((sql: string) => {
    const stmt = rawPrepare(sql);
    if (sql.includes("INSERT INTO requests")) {
      const origRun = stmt.run.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.run>;
      stmt.run = ((...args: unknown[]) => {
        const res = origRun(...args);
        for (const arg of args) {
          if (typeof arg !== "string" || !arg.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(arg) as {
              targets?: Array<{
                stage?: string;
                deletionProgress?: { active?: boolean; intentRel?: string | null; deletedRels?: string[] };
              }>;
            };
            const t0 = parsed.targets?.[0];
            if (
              t0?.stage === "quarantined" &&
              t0.deletionProgress?.active === true &&
              t0.deletionProgress.intentRel === null &&
              Array.isArray(t0.deletionProgress.deletedRels) &&
              t0.deletionProgress.deletedRels.includes(".")
            ) {
              armed = true;
            }
          } catch {
            // ignore non-pending JSON payloads
          }
        }
        return res;
      }) as typeof stmt.run;
    }
    return stmt;
  }) as typeof store.db.prepare;

  const cleanReq = {
    projectId: store.projectId,
    operationId: plan.operationId,
    planId: plan.planId,
    expectedPlanHash: plan.planHash,
    confirmed: true as const,
  };
  await assert.rejects(() => mgr.execute(cleanReq), /SIMULATED_CRASH_AFTER_ROOT_PROGRESS_COMMIT/);
  assert.equal(armed, true);
  store.close();

  const store2 = WorkspaceStore.open(projectRoot);
  const mgr2 = new SpaceManager(store2, { lifecycle: makeLifecycle(store2) });

  // Authority checks still gate recovery before bookkeeping finishes
  closedPermission = "active";
  await assert.rejects(
    () => mgr2.recover(cleanReq),
    (err: unknown) => err instanceof SpaceManagerError && err.code === "CLOSURE_REQUIRED",
  );

  // Legal reentry completes bookkeeping cleanly without requiring the deleted root dir
  closedPermission = "closed";
  const recovered = await mgr2.recover(cleanReq);
  assert.equal(recovered.status, "cleaned");
  assert.deepEqual(recovered.cleanedResourceIds, [rec.resourceId]);
  assert.equal(fs.existsSync(targetDir), false);

  const summary2 = new RoundSummaryStore(store2).getSummary(round.id);
  assert.match(summary2.markdown, new RegExp(plan.planHash));
  assert.match(summary2.markdown, /Known defect #1/);

  // Idempotent replay & next draft creation remain intact
  const replay = await mgr2.recover(cleanReq);
  assert.equal(replay.status, "cleaned");
  const nextRound = draftRound(store2, task.id, "Round After Committed Root Recovery", "req-round-after-f02");
  assert.ok(nextRound.id);
  store2.close();

  // Verify incomplete, missing-root-rel, child-intent-missing-root, and reappeared-root states fail closed
  const cases = [
    "incomplete_children_with_dot",
    "missing_dot_after_children",
    "non_root_intent_missing_root",
    "reappeared_root_after_dot_deleted",
  ] as const;

  for (const mode of cases) {
    const sub = setupClosedWorkspace();
    const sRes = new ResourceStore(sub.store);
    const subDir = join(sub.store.dataPath, "runtime", `f02-case-${mode}`);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(join(subDir, "file.log"), "payload", "utf8");
    const subRec = sRes.register({
      projectId: sub.store.projectId,
      operationId: `reg-${mode}`,
      kind: "temporary",
      path: `.personal-agent/runtime/f02-case-${mode}`,
      producerId: `prod-${mode}`,
      taskId: sub.task.id,
      roundId: sub.round.id,
      consumer: {
        consumerId: `c-${mode}`,
        taskId: sub.task.id,
        roundId: sub.round.id,
        reason: "scratch",
        releaseCondition: "closed",
        nextTrigger: "cleanup",
      },
    });
    sRes.markMaterialized(subRec.resourceId);
    const subLife: LifecycleProvider = {
      readRound: ({ projectId, taskId, roundId }) => {
        const cur = sub.summaryStore.getSummary(roundId).locator;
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
          releasableConsumerIds: [`c-${mode}`],
        };
      },
    };
    const sMgr = new SpaceManager(sub.store, { lifecycle: subLife });
    await sMgr.release({
      projectId: sub.store.projectId,
      operationId: `rel-${mode}`,
      resourceId: subRec.resourceId,
      consumerId: `c-${mode}`,
      expectedLifecycleVersion: 1,
    });
    const sPlan = await sMgr.plan({
      projectId: sub.store.projectId,
      operationId: `op-${mode}`,
      resourceIds: [subRec.resourceId],
    });
    const pauser = new SpaceManager(sub.store, {
      lifecycle: subLife,
      onStage: (stage) => {
        if (stage === "target_quarantined") throw new Error("pause-q");
      },
    });
    await assert.rejects(
      () =>
        pauser.execute({
          projectId: sub.store.projectId,
          operationId: sPlan.operationId,
          planId: sPlan.planId,
          expectedPlanHash: sPlan.planHash,
          confirmed: true,
        }),
      /pause-q/,
    );

    const key = `__pa_internal__:cleanup:pending:${sPlan.operationId}`;
    const pRow = sub.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(key) as { result: string };
    const pObj = JSON.parse(pRow.result) as {
      targets: Array<{
        quarantineRel: string;
        deletionProgress: { active: boolean; intentRel: string | null; deletedRels: string[] };
      }>;
    };
    const qAbs = join(sub.store.dataPath, pObj.targets[0].quarantineRel);
    fs.rmSync(qAbs, { recursive: true, force: true });

    if (mode === "incomplete_children_with_dot") {
      pObj.targets[0].deletionProgress = { active: true, intentRel: null, deletedRels: ["."] };
    } else if (mode === "missing_dot_after_children") {
      pObj.targets[0].deletionProgress = { active: true, intentRel: null, deletedRels: ["file.log"] };
    } else if (mode === "non_root_intent_missing_root") {
      pObj.targets[0].deletionProgress = { active: true, intentRel: "file.log", deletedRels: [] };
    } else if (mode === "reappeared_root_after_dot_deleted") {
      pObj.targets[0].deletionProgress = { active: true, intentRel: null, deletedRels: ["file.log", "."] };
      fs.mkdirSync(qAbs, { recursive: true });
      fs.writeFileSync(join(qAbs, "reappeared.txt"), "keep", "utf8");
    }

    sub.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(JSON.stringify(pObj), key);

    await assert.rejects(
      () =>
        sMgr.recover({
          projectId: sub.store.projectId,
          operationId: sPlan.operationId,
          planId: sPlan.planId,
          expectedPlanHash: sPlan.planHash,
          confirmed: true,
        }),
      (err: unknown) => err instanceof SpaceManagerError && err.code === "IDENTITY_MISMATCH",
    );

    if (mode === "reappeared_root_after_dot_deleted") {
      assert.equal(fs.existsSync(join(qAbs, "reappeared.txt")), true);
    }
    sub.store.close();
  }
});

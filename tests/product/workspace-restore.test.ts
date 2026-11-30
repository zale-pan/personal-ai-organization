import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { compareCandidate, createCandidate, getCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { acquireWriteLease, readWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { RoundSummaryStore } from "../../packages/memory/round-summary.ts";
import { SpaceManager } from "../../packages/memory/space-manager.ts";
import { inspectStorage } from "../../packages/memory/storage-preview.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import {
  recoverRestore,
  restoreBackup,
  WorkspaceRestoreError,
} from "../../packages/memory/workspace-restore.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { LocalRunner } from "../../packages/execution/local-runner.ts";
import { createCodexBackend } from "../../packages/execution/codex-backend.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../../packages/execution/codex-protocol.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";

function testRoot(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const root = resolve(configured);
  if (root.toLowerCase() === resolve(process.cwd()).toLowerCase()) {
    throw new Error("refusing to use the project as a test root");
  }
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(join(root, "restore-unit-"));
}

test("backup then restore to new target works standalone, rebinds identities, and enforces read-only", async () => {
  const base = testRoot();
  const srcRoot = join(base, "source");
  const destRoot = join(base, "backups");
  const restoreTarget = join(base, "restored-copy");
  fs.mkdirSync(join(srcRoot, "docs"), { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(srcRoot, "docs", "readme.txt"), "hello-restore-doc\n", "utf8");

  const store = WorkspaceStore.initialize(srcRoot, "Restore Source", [
    { name: "Implementation", kind: "implementation" },
    { name: "Review", kind: "review" },
  ]);
  const roleId = store.listRoles()[0].id;
  const attachmentBytes = new TextEncoder().encode("attachment-payload-bytes");
  const msg = store.sendMessage({
    roleId,
    author: "user",
    body: `literal root reference stays verbatim: ${srcRoot}`,
    attachments: [{ name: "note.txt", mime: "text/plain", bytes: attachmentBytes }],
    requestId: "msg-1",
  });
  const task = store.createDraftTask("Backup Restore Draft", "task-1");
  const round = store.createDraftRound(task.id, "round-001", "round-1");
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "cand-op-1",
    inputs: ["docs/readme.txt"],
    exclusions: [],
  });
  const lease = await acquireWriteLease(store, {
    candidateId: cand.candidateId,
    ownerId: "owner-1",
    operationId: "lease-op-1",
  });
  await releaseWriteLease(store, lease);

  const summaryRes = new RoundSummaryStore(store).writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "sum-op-1",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "added docs/readme.txt",
      validation: "checked",
      importantDefects: "none",
      remaining: "none",
      limitations: "none",
    },
  });
  assert.equal(summaryRes.locator.version, 1);

  const runs = new RunStore(store);
  const failedRun = runs.create({ taskId: task.id, roundId: round.id, backend: "local-diagnostic", requestId: "run-f" });
  const runner = new LocalRunner(store, runs);
  const started = runner.start(failedRun);
  runner.cancel(started.id);
  await runner.close();

  const unkRun = runs.create({ taskId: task.id, roundId: round.id, backend: "local-diagnostic", requestId: "run-unk" });
  runs.claim(unkRun.id);
  runs.update(unkRun.id, { state: "interrupted_unknown", endReason: "simulated prior crash" });

  const backup = await createBackup(store, {
    projectId: store.projectId,
    operationId: "bk-op-1",
    destinationRoot: destRoot,
    includeProjectPaths: ["docs/readme.txt"],
  });
  const projectId = store.projectId;
  store.close();

  // Delete source completely to confirm standalone restore uses only backup
  fs.rmSync(srcRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  try {
    const stages: string[] = [];
    const costs: unknown[] = [];
    const result = restoreBackup(
      {
        operationId: "rst-op-1",
        backupPath: backup.backupPath,
        expectedProjectId: projectId,
        expectedManifestHash: backup.manifestHash,
        targetRoot: restoreTarget,
      },
      {
        onStage: (stage) => stages.push(stage),
        onCost: (receipt) => costs.push(receipt),
      },
    );

    assert.equal(result.status, "complete");
    assert.equal(result.mode, "restored-read-only");
    assert.equal(result.projectId, projectId);
    assert.equal(result.backupId, backup.backupId);
    assert.equal(result.manifestHash, backup.manifestHash);
    assert.equal(result.backupManifestHash, backup.manifestHash);
    assert.equal(result.targetRoot, resolve(restoreTarget));
    assert.equal(result.receiptPath, join(resolve(restoreTarget), ".personal-agent", "restore.json"));
    assert.deepEqual(stages, ["payload_copied", "state_rebound", "published"]);
    assert.equal(costs.length, 1);
    const firstCost = costs[0] as { copiedBytes: number; historicalScans: number; wholeObjectStoreScans: number };
    assert.equal(firstCost.historicalScans, 0);
    assert.equal(firstCost.wholeObjectStoreScans, 0);
    assert.ok(firstCost.copiedBytes > 0);
    assert.ok(result.rebound.resourcesRebound >= 2);
    assert.equal(result.rebound.candidatesVerified, 1);

    // Idempotent replay returns strictly equal result
    const replayCosts: Array<{ copiedBytes: number }> = [];
    const replay = restoreBackup(
      {
        operationId: "rst-op-1",
        backupPath: backup.backupPath,
        expectedProjectId: projectId,
        expectedManifestHash: backup.manifestHash,
        targetRoot: restoreTarget,
      },
      { onCost: (c) => replayCosts.push(c) },
    );
    assert.deepEqual(replay, result);
    assert.equal(replayCosts[0]?.copiedBytes, 0);

    // Same targetRoot with different operationId -> REQUEST_CONFLICT
    assert.throws(
      () =>
        restoreBackup({
          operationId: "rst-op-other",
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot: restoreTarget,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "REQUEST_CONFLICT",
    );

    const restored = WorkspaceStore.open(restoreTarget);
    assert.equal(restored.workspaceMode, "restored-read-only");
    assert.equal(restored.restoreId, result.restoreId);
    assert.equal(restored.info().workspaceMode, "restored-read-only");
    assert.equal(restored.listMessages()[0].body, msg.body);
    assert.deepEqual(Buffer.from(restored.readAttachment(msg.attachments[0].sha256)), Buffer.from(attachmentBytes));
    assert.equal(fs.readFileSync(join(restoreTarget, "docs", "readme.txt"), "utf8"), "hello-restore-doc\n");

    const loadedCand = await getCandidate(restored, cand.candidateId);
    assert.equal(loadedCand.candidateId, cand.candidateId);
    const diff = await compareCandidate(restored, cand.candidateId);
    assert.deepEqual(diff.sourceChanges, []);
    assert.deepEqual(diff.candidateChanges, []);

    assert.equal(await readWriteLease(restored), null);

    const summary = new RoundSummaryStore(restored).getSummary(round.id);
    assert.equal(summary.locator.version, 1);

    const storageSnap = inspectStorage(restored);
    assert.ok(storageSnap.entries.length >= 2);
    for (const entry of storageSnap.entries) {
      assert.equal(entry.presence, "present");
      assert.equal(entry.canDelete, false);
    }

    const restoredRuns = new RunStore(restored);
    assert.equal(restoredRuns.unresolvedUnknowns().length, 1);

    const restoredResources = new ResourceStore(restored);
    const firstRes = restoredResources.list()[0];
    const restoredRunner = new LocalRunner(restored, restoredRuns);

    // Assert every write call fails with READ_ONLY_RESTORE
    const writeAttempts: Array<() => unknown> = [
      () => restored.addRole({ name: "Extra", kind: "review" }),
      () => restored.sendMessage({ roleId, author: "user", body: "blocked" }),
      () => restored.createDraftTask("Blocked task"),
      () => restored.createDraftRound(task.id, "Blocked round"),
      () =>
        createCandidate(restored, {
          projectId,
          taskId: task.id,
          roundId: round.id,
          operationId: "cand-blocked",
          inputs: ["docs/readme.txt"],
          exclusions: [],
        }),
      () =>
        acquireWriteLease(restored, {
          candidateId: cand.candidateId,
          ownerId: "o2",
          operationId: "l-blocked",
        }),
      () => releaseWriteLease(restored, lease),
      () =>
        restoredResources.retain({
          projectId,
          resourceId: firstRes.resourceId,
          operationId: "ret-blocked",
          consumer: {
            consumerId: "c-blocked",
            taskId: task.id,
            roundId: round.id,
            reason: "r",
            releaseCondition: "c",
            nextTrigger: "t",
          },
        }),
      () =>
        restoredResources.release({
          projectId,
          resourceId: firstRes.resourceId,
          operationId: "rel-blocked",
          consumerId: firstRes.consumers[0].consumerId,
        }),
      () => restoredResources.markMaterialized(firstRes.resourceId),
      () =>
        new RoundSummaryStore(restored).writeSummary({
          projectId,
          taskId: task.id,
          roundId: round.id,
          operationId: "sum-blocked",
          expectedVersion: 1,
          summary: {
            result: "verified",
            changes: "x",
            validation: "x",
            importantDefects: "none",
            remaining: "none",
            limitations: "none",
          },
        }),
      () =>
        restoredRuns.create({
          taskId: task.id,
          roundId: round.id,
          backend: "local-diagnostic",
          requestId: "run-blocked",
        }),
      () => restoredRuns.claim(failedRun.id),
      () => restoredRuns.update(failedRun.id, { endReason: "blocked" }),
      () => restoredRuns.finish(failedRun.id, "cancelled", null, "blocked", 0, 0, false, null, null),
      () => restoredRuns.recoverInterrupted(),
      () => restoredRunner.start(failedRun),
      () => restoredRunner.cancel(failedRun.id),
    ];

    for (const attempt of writeAttempts) {
      let caught: unknown;
      try {
        await attempt();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught && (caught as { code?: string }).code === "READ_ONLY_RESTORE", `expected READ_ONLY_RESTORE, got ${String(caught)}`);
    }

    restored.close();

    // Tampered restore receipt / missing restore.json must fail open
    const restoreJsonPath = join(restoreTarget, ".personal-agent", "restore.json");
    const origReceipt = fs.readFileSync(restoreJsonPath, "utf8");
    const parsedReceipt = JSON.parse(origReceipt) as Record<string, unknown>;
    parsedReceipt.restoreId = "forged-restore-id";
    fs.writeFileSync(restoreJsonPath, JSON.stringify(parsedReceipt), "utf8");
    assert.throws(() => WorkspaceStore.open(restoreTarget), /identity mismatch|disagree/i);

    fs.rmSync(restoreJsonPath);
    assert.throws(() => WorkspaceStore.open(restoreTarget), /disagree|restore/i);
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("explicit recoverRestore resumes interrupted restores across all 3 stages", async () => {
  const base = testRoot();
  const srcRoot = join(base, "source");
  const destRoot = join(base, "backups");
  fs.mkdirSync(join(srcRoot, "src"), { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(srcRoot, "src", "app.ts"), "export const v = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(srcRoot, "Recoverable");
  const backup = await createBackup(store, {
    projectId: store.projectId,
    operationId: "bk-rec-1",
    destinationRoot: destRoot,
    includeProjectPaths: ["src/app.ts"],
  });
  const projectId = store.projectId;
  store.close();

  try {
    for (const stage of ["payload_copied", "state_rebound", "published"] as const) {
      const targetRoot = join(base, `target-${stage}`);
      const opId = `rst-crash-${stage}`;
      assert.throws(
        () =>
          restoreBackup(
            {
              operationId: opId,
              backupPath: backup.backupPath,
              expectedProjectId: projectId,
              expectedManifestHash: backup.manifestHash,
              targetRoot,
            },
            {
              onStage: (s) => {
                if (s === stage) throw new Error(`simulated crash at ${stage}`);
              },
            },
          ),
        /simulated crash/,
      );

      assert.throws(
        () =>
          restoreBackup({
            operationId: opId,
            backupPath: backup.backupPath,
            expectedProjectId: projectId,
            expectedManifestHash: backup.manifestHash,
            targetRoot,
          }),
        (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "RECOVERY_REQUIRED",
      );

      assert.throws(
        () =>
          recoverRestore({
            operationId: `wrong-${stage}`,
            backupPath: backup.backupPath,
            expectedProjectId: projectId,
            expectedManifestHash: backup.manifestHash,
            targetRoot,
          }),
        (err: unknown) =>
          err instanceof WorkspaceRestoreError &&
          (stage === "published" ? err.code === "REQUEST_CONFLICT" : err.code === "NOT_FOUND"),
      );

      const recovered = recoverRestore({
        operationId: opId,
        backupPath: backup.backupPath,
        expectedProjectId: projectId,
        expectedManifestHash: backup.manifestHash,
        targetRoot,
      });
      assert.equal(recovered.status, "complete");
      assert.equal(recovered.mode, "restored-read-only");
      const reopened = WorkspaceStore.open(targetRoot);
      assert.equal(reopened.workspaceMode, "restored-read-only");
      assert.equal(fs.readFileSync(join(targetRoot, "src", "app.ts"), "utf8"), "export const v = 1;\n");
      reopened.close();
    }
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

function pendingFileFor(parentDir: string, operationId: string): string {
  const key = createHash("sha256").update(`restore:${operationId}`, "utf8").digest("hex").slice(0, 16);
  return join(parentDir, `.pa-restore-${key}.pending.json`);
}

function stageDirFor(parentDir: string, operationId: string): string {
  const key = createHash("sha256").update(`restore:${operationId}`, "utf8").digest("hex").slice(0, 16);
  return join(parentDir, `.pa-restore-${key}.stage`);
}

test("post-rebound and post-published content or database tampering is rejected cleanly without mutating pending state", async () => {
  const base = testRoot();
  const srcRoot = join(base, "source");
  const destRoot = join(base, "backups");
  fs.mkdirSync(join(srcRoot, "src"), { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(srcRoot, "src", "index.ts"), "export const n = 42;\n", "utf8");

  const store = WorkspaceStore.initialize(srcRoot, "Tamper Check", [{ name: "Dev", kind: "implementation" }]);
  const projectId = store.projectId;
  const roleId = store.listRoles()[0].id;
  store.sendMessage({
    roleId,
    author: "user",
    body: "immutable-backup-msg",
    attachments: [],
    requestId: "tamper-msg-1",
  });

  const backup = await createBackup(store, {
    projectId,
    operationId: "tamper-bk-1",
    destinationRoot: destRoot,
    includeProjectPaths: ["src/index.ts"],
  });
  store.close();

  try {
    // 1. Extra/mutated payload file at state_rebound must fail IDENTITY_MISMATCH and keep pending untouched
    const targetReboundPayload = join(base, "target-rebound-payload");
    const opPayload = "op-rebound-payload";
    assert.throws(
      () =>
        restoreBackup(
          {
            operationId: opPayload,
            backupPath: backup.backupPath,
            expectedProjectId: projectId,
            expectedManifestHash: backup.manifestHash,
            targetRoot: targetReboundPayload,
          },
          { onStage: (s) => { if (s === "state_rebound") throw new Error("halt-rebound-payload"); } },
        ),
      /halt-rebound-payload/,
    );
    const pendingReboundPath = pendingFileFor(base, opPayload);
    const stageReboundPath = stageDirFor(base, opPayload);
    const pendingBeforePayload = fs.readFileSync(pendingReboundPath, "utf8");
    fs.writeFileSync(join(stageReboundPath, "src", "extra.txt"), "rogue-file\n", "utf8");
    assert.throws(
      () =>
        recoverRestore({
          operationId: opPayload,
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot: targetReboundPayload,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "IDENTITY_MISMATCH",
    );
    assert.equal(fs.readFileSync(pendingReboundPath, "utf8"), pendingBeforePayload);

    // 2. Semantic SQLite row mutation at published must fail IDENTITY_MISMATCH and keep pending untouched
    const targetPublishedDb = join(base, "target-published-db");
    const opDb = "op-published-db";
    assert.throws(
      () =>
        restoreBackup(
          {
            operationId: opDb,
            backupPath: backup.backupPath,
            expectedProjectId: projectId,
            expectedManifestHash: backup.manifestHash,
            targetRoot: targetPublishedDb,
          },
          { onStage: (s) => { if (s === "published") throw new Error("halt-published-db"); } },
        ),
      /halt-published-db/,
    );
    const pendingDbPath = pendingFileFor(base, opDb);
    const pendingBeforeDb = fs.readFileSync(pendingDbPath, "utf8");
    const pubDb = new DatabaseSync(join(targetPublishedDb, ".personal-agent", "state.sqlite"));
    pubDb.exec("UPDATE messages SET body = 'forged-body'");
    pubDb.close();
    assert.throws(
      () =>
        recoverRestore({
          operationId: opDb,
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot: targetPublishedDb,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "IDENTITY_MISMATCH",
    );
    assert.equal(fs.readFileSync(pendingDbPath, "utf8"), pendingBeforeDb);
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("cross-process live restore owner blocks takeover with RESOURCE_BUSY until owner exits", async () => {
  const base = testRoot();
  const srcRoot = join(base, "source");
  const destRoot = join(base, "backups");
  const targetRoot = join(base, "restored-live-lock");
  fs.mkdirSync(join(srcRoot, "src"), { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(srcRoot, "src", "file.txt"), "lock-test\n", "utf8");

  const store = WorkspaceStore.initialize(srcRoot, "Live Lock", [{ name: "Dev", kind: "implementation" }]);
  const projectId = store.projectId;

  const backup = await createBackup(store, {
    projectId,
    operationId: "lock-bk-1",
    destinationRoot: destRoot,
    includeProjectPaths: ["src/file.txt"],
  });
  store.close();

  const opId = "op-cross-proc-lock";
  const readyFile = join(base, "owner-ready.txt");
  const releaseFile = join(base, "owner-release.txt");
  const restoreModUrl = pathToFileURL(resolve("packages/memory/workspace-restore.ts")).href;
  const childFile = join(base, "child-owner.ts");
  fs.writeFileSync(
    childFile,
    `import fs from "node:fs";
import { restoreBackup } from ${JSON.stringify(restoreModUrl)};
const sab = new Int32Array(new SharedArrayBuffer(4));
try {
  restoreBackup(
    {
      operationId: ${JSON.stringify(opId)},
      backupPath: ${JSON.stringify(backup.backupPath)},
      expectedProjectId: ${JSON.stringify(projectId)},
      expectedManifestHash: ${JSON.stringify(backup.manifestHash)},
      targetRoot: ${JSON.stringify(targetRoot)},
    },
    {
      onStage: (s) => {
        if (s === "state_rebound") {
          fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid), "utf8");
          const deadline = Date.now() + 10000;
          while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
            Atomics.wait(sab, 0, 0, 25);
          }
          throw new Error("simulated-owner-exit");
        }
      },
    },
  );
} catch {
  process.exit(1);
}
`,
    "utf8",
  );
  const child = spawn(process.execPath, [childFile], {
    cwd: process.cwd(),
    stdio: "ignore",
  });

  try {
    const waitStart = Date.now();
    while (!fs.existsSync(readyFile) && Date.now() - waitStart < 10_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fs.existsSync(readyFile), "child owner did not reach state_rebound");
    const pendingPath = pendingFileFor(base, opId);
    const pendingBefore = fs.readFileSync(pendingPath, "utf8");

    assert.throws(
      () =>
        recoverRestore({
          operationId: opId,
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "RESOURCE_BUSY",
    );
    assert.throws(
      () =>
        restoreBackup({
          operationId: opId,
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "RESOURCE_BUSY",
    );
    assert.equal(fs.readFileSync(pendingPath, "utf8"), pendingBefore);

    fs.writeFileSync(releaseFile, "go", "utf8");
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) return resolveExit();
      child.once("exit", () => resolveExit());
    });

    const recovered = recoverRestore({
      operationId: opId,
      backupPath: backup.backupPath,
      expectedProjectId: projectId,
      expectedManifestHash: backup.manifestHash,
      targetRoot,
    });
    assert.equal(recovered.status, "complete");
    assert.equal(fs.existsSync(pendingPath), false);
    assert.equal(fs.readFileSync(join(targetRoot, "src", "file.txt"), "utf8"), "lock-test\n");
  } finally {
    try { fs.writeFileSync(releaseFile, "go", "utf8"); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("competing recoverRestore claimants cannot overwrite live claim or leave lock after recovery", async () => {
  const base = testRoot();
  const srcRoot = join(base, "source");
  const destRoot = join(base, "backups");
  const targetRoot = join(base, "restored-compete");
  fs.mkdirSync(join(srcRoot, "src"), { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(srcRoot, "src", "main.ts"), "export const ok = true;\n", "utf8");

  const store = WorkspaceStore.initialize(srcRoot, "Compete Claim", [{ name: "Dev", kind: "implementation" }]);
  const projectId = store.projectId;
  const backup = await createBackup(store, {
    projectId,
    operationId: "compete-bk-1",
    destinationRoot: destRoot,
    includeProjectPaths: ["src/main.ts"],
  });
  store.close();

  const opId = "op-compete-claim";
  const pendingPath = pendingFileFor(base, opId);
  const key = createHash("sha256").update(`restore:${opId}`, "utf8").digest("hex").slice(0, 16);
  const lockPath = join(base, `.pa-restore-${key}.claim.sqlite`);
  const restoreModUrl = pathToFileURL(resolve("packages/memory/workspace-restore.ts")).href;
  const initWorkerFile = join(base, "init-worker.mjs");
  fs.writeFileSync(
    initWorkerFile,
    `import { restoreBackup } from ${JSON.stringify(restoreModUrl)};
try {
  restoreBackup(
    {
      operationId: ${JSON.stringify(opId)},
      backupPath: ${JSON.stringify(backup.backupPath)},
      expectedProjectId: ${JSON.stringify(projectId)},
      expectedManifestHash: ${JSON.stringify(backup.manifestHash)},
      targetRoot: ${JSON.stringify(targetRoot)},
    },
    { onStage: (s) => { if (s === "payload_copied") throw new Error("halt-payload"); } },
  );
} catch {
  process.exit(1);
}
`,
    "utf8",
  );
  const initRes = spawnSync(process.execPath, [initWorkerFile], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(initRes.status, 1);

  const readyFile = join(base, "claim-a-ready.txt");
  const releaseFile = join(base, "claim-a-release.txt");
  const workerAFile = join(base, "claim-worker-a.mjs");
  fs.writeFileSync(
    workerAFile,
    `import fs from "node:fs";
const sab = new Int32Array(new SharedArrayBuffer(4));
const origRename = fs.renameSync;
let first = true;
fs.renameSync = function(from, to) {
  if (first && String(to).endsWith(".pending.json")) {
    first = false;
    fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid), "utf8");
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
      Atomics.wait(sab, 0, 0, 25);
    }
  }
  return origRename.call(fs, from, to);
};
const { recoverRestore } = await import(${JSON.stringify(restoreModUrl)});
const res = recoverRestore({
  operationId: ${JSON.stringify(opId)},
  backupPath: ${JSON.stringify(backup.backupPath)},
  expectedProjectId: ${JSON.stringify(projectId)},
  expectedManifestHash: ${JSON.stringify(backup.manifestHash)},
  targetRoot: ${JSON.stringify(targetRoot)},
});
fs.writeFileSync(${JSON.stringify(join(base, "claim-a-done.json"))}, JSON.stringify(res), "utf8");
`,
    "utf8",
  );

  let workerErr = "";
  const workerA = spawn(process.execPath, [workerAFile], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
  workerA.stderr.on("data", (chunk: Buffer) => { workerErr += chunk.toString("utf8"); });
  try {
    const start = Date.now();
    while (!fs.existsSync(readyFile) && workerA.exitCode === null && Date.now() - start < 10_000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(readyFile), `worker A did not reach delayed pending replace (exit=${String(workerA.exitCode)}): ${workerErr}`);
    const pendingSnapshot = fs.readFileSync(pendingPath, "utf8");

    // Competing recoverRestore & restoreBackup must fail RESOURCE_BUSY without altering pending
    assert.throws(
      () =>
        recoverRestore({
          operationId: opId,
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "RESOURCE_BUSY",
    );
    assert.throws(
      () =>
        restoreBackup({
          operationId: opId,
          backupPath: backup.backupPath,
          expectedProjectId: projectId,
          expectedManifestHash: backup.manifestHash,
          targetRoot,
        }),
      (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "RESOURCE_BUSY",
    );
    assert.equal(fs.readFileSync(pendingPath, "utf8"), pendingSnapshot);

    fs.writeFileSync(releaseFile, "go", "utf8");
    const exitCode = await new Promise<number | null>((resolveExit) => {
      if (workerA.exitCode !== null) return resolveExit(workerA.exitCode);
      workerA.once("exit", (code) => resolveExit(code));
    });
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(pendingPath), false);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.readFileSync(join(targetRoot, "src", "main.ts"), "utf8"), "export const ok = true;\n");

    // Verify crashed claimer (process.exit while holding BEGIN EXCLUSIVE) releases kernel lock
    // automatically and concurrent survivors still maintain mutual exclusion across chained exits.
    const targetChained = join(base, "restored-chained-crash");
    const opChained = "op-chained-crash-recover";
    const chainedPendingPath = pendingFileFor(base, opChained);
    const chainedKey = createHash("sha256").update(`restore:${opChained}`, "utf8").digest("hex").slice(0, 16);
    const chainedLockPath = join(base, `.pa-restore-${chainedKey}.claim.sqlite`);

    const initChainedFile = join(base, "init-chained-worker.mjs");
    fs.writeFileSync(
      initChainedFile,
      `import { restoreBackup } from ${JSON.stringify(restoreModUrl)};
try {
  restoreBackup(
    {
      operationId: ${JSON.stringify(opChained)},
      backupPath: ${JSON.stringify(backup.backupPath)},
      expectedProjectId: ${JSON.stringify(projectId)},
      expectedManifestHash: ${JSON.stringify(backup.manifestHash)},
      targetRoot: ${JSON.stringify(targetChained)},
    },
    { onStage: (s) => { if (s === "payload_copied") throw new Error("halt-payload-chained"); } },
  );
} catch {
  process.exit(1);
}
`,
      "utf8",
    );
    const initChainedRes = spawnSync(process.execPath, [initChainedFile], { cwd: process.cwd(), encoding: "utf8" });
    assert.equal(initChainedRes.status, 1);

    const crashWorkerFile = join(base, "crash-claim-worker.mjs");
    fs.writeFileSync(
      crashWorkerFile,
      `import fs from "node:fs";
const origRename = fs.renameSync;
let armed = true;
fs.renameSync = function(from, to) {
  if (armed && String(to).endsWith(".pending.json")) {
    armed = false;
    process.exit(73);
  }
  return origRename.call(fs, from, to);
};
const { recoverRestore } = await import(${JSON.stringify(restoreModUrl)});
recoverRestore({
  operationId: ${JSON.stringify(opChained)},
  backupPath: ${JSON.stringify(backup.backupPath)},
  expectedProjectId: ${JSON.stringify(projectId)},
  expectedManifestHash: ${JSON.stringify(backup.manifestHash)},
  targetRoot: ${JSON.stringify(targetChained)},
});
`,
      "utf8",
    );
    const crashRes = spawnSync(process.execPath, [crashWorkerFile], { cwd: process.cwd(), encoding: "utf8" });
    assert.equal(crashRes.status, 73);
    assert.equal(fs.existsSync(chainedPendingPath), true);
    assert.equal(fs.existsSync(chainedLockPath), true);

    // Second worker rebounds state while delayed at published pending replace; concurrent caller must fail RESOURCE_BUSY
    const cReadyFile = join(base, "chained-b-ready.txt");
    const cReleaseFile = join(base, "chained-b-release.txt");
    const chainedWinnerFile = join(base, "chained-worker-b.mjs");
    fs.writeFileSync(
      chainedWinnerFile,
      `import fs from "node:fs";
const { recoverRestore } = await import(${JSON.stringify(restoreModUrl)});
recoverRestore(
  {
    operationId: ${JSON.stringify(opChained)},
    backupPath: ${JSON.stringify(backup.backupPath)},
    expectedProjectId: ${JSON.stringify(projectId)},
    expectedManifestHash: ${JSON.stringify(backup.manifestHash)},
    targetRoot: ${JSON.stringify(targetChained)},
  },
  {
    onStage: (s) => {
      if (s === "state_rebound") {
        fs.writeFileSync(${JSON.stringify(cReadyFile)}, String(process.pid), "utf8");
        const sab = new Int32Array(new SharedArrayBuffer(4));
        const end = Date.now() + 10000;
        while (!fs.existsSync(${JSON.stringify(cReleaseFile)}) && Date.now() < end) {
          Atomics.wait(sab, 0, 0, 25);
        }
        process.exit(74);
      }
    },
  },
);
`,
      "utf8",
    );
    const workerB = spawn(process.execPath, [chainedWinnerFile], { cwd: process.cwd(), stdio: "ignore" });
    try {
      const waitB = Date.now();
      while (!fs.existsSync(cReadyFile) && workerB.exitCode === null && Date.now() - waitB < 10_000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(fs.existsSync(cReadyFile), "worker B did not reach state_rebound");
      const snapChained = fs.readFileSync(chainedPendingPath, "utf8");
      assert.throws(
        () =>
          recoverRestore({
            operationId: opChained,
            backupPath: backup.backupPath,
            expectedProjectId: projectId,
            expectedManifestHash: backup.manifestHash,
            targetRoot: targetChained,
          }),
        (err: unknown) => err instanceof WorkspaceRestoreError && err.code === "RESOURCE_BUSY",
      );
      assert.equal(fs.readFileSync(chainedPendingPath, "utf8"), snapChained);
      fs.writeFileSync(cReleaseFile, "go", "utf8");
      const exitB = await new Promise<number | null>((resolveExit) => {
        if (workerB.exitCode !== null) return resolveExit(workerB.exitCode);
        workerB.once("exit", (code) => resolveExit(code));
      });
      assert.equal(exitB, 74);
    } finally {
      try { fs.writeFileSync(cReleaseFile, "go", "utf8"); } catch { /* ignore */ }
      try { workerB.kill(); } catch { /* ignore */ }
    }

    const recoveredChained = recoverRestore({
      operationId: opChained,
      backupPath: backup.backupPath,
      expectedProjectId: projectId,
      expectedManifestHash: backup.manifestHash,
      targetRoot: targetChained,
    });
    assert.equal(recoveredChained.status, "complete");
    assert.equal(fs.existsSync(chainedLockPath), false);
    assert.equal(fs.existsSync(chainedPendingPath), false);
    assert.equal(fs.readFileSync(join(targetChained, "src", "main.ts"), "utf8"), "export const ok = true;\n");
  } finally {
    try { fs.writeFileSync(releaseFile, "go", "utf8"); } catch { /* ignore */ }
    try { workerA.kill(); } catch { /* ignore */ }
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("D02-F04: restoreBackup rejects tampered cleanup result binding before touching target directory", async () => {
  const base = fs.mkdtempSync(join(testRoot(), "rst-f04-"));
  const projRoot = join(base, "proj");
  const bkRoot = join(base, "backups");
  fs.mkdirSync(join(projRoot, "src"), { recursive: true });
  fs.mkdirSync(bkRoot, { recursive: true });
  fs.writeFileSync(join(projRoot, "src", "main.ts"), "export const v = 2;\n", "utf8");
  const store = WorkspaceStore.initialize(projRoot, "Restore Cleanup Bind", [
    { name: "Impl", kind: "implementation" },
  ]);
  try {
    const task = draftTask(store, "Rst Cleanup", "req-rst-t1");
    const round = draftRound(store, task.id, "Round 1", "req-rst-r1");
    const summaryStore = new RoundSummaryStore(store);
    summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "sum-rst-1",
      expectedVersion: 0,
      summary: {
        result: "verified",
        changes: "Init",
        validation: "Pass",
        importantDefects: "None",
        remaining: "None",
        limitations: "None",
      },
    });
    const outDir = join(store.dataPath, "runtime", "to-clean");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(join(outDir, "tmp.log"), "bye", "utf8");
    const resStore = new ResourceStore(store);
    const rec = resStore.register({
      projectId: store.projectId,
      operationId: "reg-rst-1",
      kind: "temporary",
      path: ".personal-agent/runtime/to-clean",
      producerId: "tmp-rst-1",
      taskId: task.id,
      roundId: round.id,
      consumer: {
        consumerId: "c-rst-1",
        taskId: task.id,
        roundId: round.id,
        reason: "scratch",
        releaseCondition: "closed",
        nextTrigger: "cleanup",
      },
    });
    resStore.markMaterialized(rec.resourceId);
    const mgr = new SpaceManager(store, {
      lifecycle: {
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
            releasableConsumerIds: ["c-rst-1"],
          };
        },
      },
    });
    await mgr.release({
      projectId: store.projectId,
      operationId: "rel-rst-1",
      resourceId: rec.resourceId,
      consumerId: "c-rst-1",
      expectedLifecycleVersion: 1,
    });
    const plan = await mgr.plan({
      projectId: store.projectId,
      operationId: "cln-rst-1",
      resourceIds: [rec.resourceId],
    });
    await mgr.execute({
      projectId: store.projectId,
      operationId: plan.operationId,
      planId: plan.planId,
      expectedPlanHash: plan.planHash,
      confirmed: true,
    });
    const bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-rst-clean",
      destinationRoot: bkRoot,
      includeProjectPaths: ["src"],
    });

    const okTarget = join(base, "restored-ok");
    const restoredOk = restoreBackup({
      operationId: "rst-clean-ok",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: okTarget,
    });
    assert.equal(restoredOk.status, "complete");
    assert.equal(fs.existsSync(join(okTarget, "outputs", "to-clean")), false);

    // Mutate cleanup result inside backup sqlite and ensure restoreBackup rejects before creating target
    const bkDb = new DatabaseSync(join(bk.backupPath, "state.sqlite"));
    const key = `__pa_internal__:cleanup:result:${plan.operationId}`;
    const row = bkDb.prepare("SELECT result FROM requests WHERE key = ?").get(key) as { result: string };
    const tampered = { ...JSON.parse(row.result), planHash: "a".repeat(64) };
    bkDb.prepare("UPDATE requests SET result = ? WHERE key = ?").run(JSON.stringify(tampered), key);
    bkDb.close();

    const rejectedTarget = join(base, "restored-must-not-exist");
    assert.throws(
      () =>
        restoreBackup({
          operationId: "rst-clean-bad",
          backupPath: bk.backupPath,
          expectedProjectId: store.projectId,
          expectedManifestHash: bk.manifestHash,
          targetRoot: rejectedTarget,
        }),
      (err: unknown) =>
        err instanceof Error && "code" in err && (err as { code: string }).code === "IDENTITY_MISMATCH",
    );
    assert.equal(fs.existsSync(rejectedTarget), false);
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("restored queue-enabled workspace stays strictly read-only and blocks RunQueue mutations", async () => {
  const base = testRoot();
  const wsDir = join(base, "ws");
  const bkRoot = join(base, "backups");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(bkRoot, { recursive: true });
  const store = WorkspaceStore.initialize(wsDir, "Restore Queue");
  const task = draftTask(store, "Rst Queue Task");
  const round = draftRound(store, task.id, "round-001");
  const queue = new RunQueue(store);
  try {
    const job = queue.submit({
      taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", backendVersion: "1", requestId: "rst-q-1",
    });
    const bk = await createBackup(store, {
      projectId: store.projectId, operationId: "bk-rst-q", destinationRoot: bkRoot, includeProjectPaths: [],
    });
    const target = join(base, "restored-q");
    restoreBackup({
      operationId: "rst-q-1",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: target,
    });
    const roStore = WorkspaceStore.open(target);
    const roQueue = new RunQueue(roStore);
    try {
      assert.equal(roStore.workspaceMode, "restored-read-only");
      assert.equal(roQueue.list()[0].id, job.id);
      assert.throws(
        () => roQueue.submit({
          taskId: task.id, roundId: round.id,
          backend: "local-diagnostic", backendVersion: "1", requestId: "rst-q-2",
        }),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: unknown }).code === "READ_ONLY_RESTORE",
      );
      await assert.rejects(
        () => roQueue.startNext(),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: unknown }).code === "READ_ONLY_RESTORE",
      );
      await assert.rejects(
        () => roQueue.cancel(job.id),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: unknown }).code === "READ_ONLY_RESTORE",
      );
    } finally {
      await roQueue.close();
      roStore.close();
    }
  } finally {
    await queue.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("rejects restore when snapshot contains acknowledged interrupted_unknown with unknown_live_cleared = 0", async () => {
  const base = testRoot();
  const wsDir = join(base, "ws");
  const bkRoot = join(base, "backups");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(bkRoot, { recursive: true });
  const store = WorkspaceStore.initialize(wsDir, "Restore Unknown Uncleared");
  const task = draftTask(store, "Rst Unknown Task");
  const round = draftRound(store, task.id, "round-001");
  const queue = new RunQueue(store);
  try {
    const job = queue.submit({
      taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", backendVersion: "1", requestId: "rst-u-1",
    });
    const bk = await createBackup(store, {
      projectId: store.projectId, operationId: "bk-rst-u", destinationRoot: bkRoot, includeProjectPaths: [],
    });

    const bkDb = new DatabaseSync(join(bk.backupPath, "state.sqlite"));
    bkDb.prepare(
      "UPDATE run_queue_jobs SET state = 'interrupted_unknown', unknown_live_cleared = 0, acknowledged_request_id = 'ack-u-1' WHERE id = ?",
    ).run(job.id);
    bkDb.close();

    const dbBytes = fs.readFileSync(join(bk.backupPath, "state.sqlite"));
    const manifestPath = join(bk.backupPath, "manifest.json");
    const manifestDoc = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      database: { bytes: number; sha256: string };
    };
    manifestDoc.database.bytes = dbBytes.length;
    manifestDoc.database.sha256 = createHash("sha256").update(dbBytes).digest("hex");
    const updatedManifestBytes = Buffer.from(JSON.stringify(manifestDoc, null, 2), "utf8");
    fs.writeFileSync(manifestPath, updatedManifestBytes);
    const updatedManifestHash = createHash("sha256").update(updatedManifestBytes).digest("hex");

    const target = join(base, "restored-must-fail");
    assert.throws(
      () =>
        restoreBackup({
          operationId: "rst-u-reject",
          backupPath: bk.backupPath,
          expectedProjectId: store.projectId,
          expectedManifestHash: updatedManifestHash,
          targetRoot: target,
        }),
      (err: unknown) => err instanceof Error && "code" in err && (err as { code: string }).code === "RESOURCE_BUSY",
    );
    assert.equal(fs.existsSync(target), false);
  } finally {
    await queue.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("restores agent_* extension data read-only and rejects incomplete agent schema", async () => {
  const base = testRoot();
  const wsDir = join(base, "ws");
  const bkDest = join(base, "backups");
  const rstTarget = join(base, "restored");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(bkDest, { recursive: true });
  fs.writeFileSync(join(wsDir, "app.txt"), "restore-agent\n", "utf8");

  const store = WorkspaceStore.initialize(wsDir, "Restore Agent Extensions", [
    { name: "Dev", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
  ]);
  const role = store.listRoles().find((r) => r.agentConfig === CODEX_BACKEND_ID)!;
  const task = draftTask(store, "Restore Agent Task");
  const round = draftRound(store, task.id, "round-001");
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["app.txt"],
    exclusions: [],
    operationId: "rst-agent-cand-1",
  });
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const codex = createCodexBackend(store, {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "gpt-5.3-codex",
    appServerArgs: [fixture, "ready"],
    versionArgs: [fixture, "--version", "ready"],
    requestTimeoutMs: 5_000,
    turnTimeoutMs: 15_000,
  });
  const queue = new RunQueue(store, { backends: [codex] });
  const provider = new ProviderStore(store);

  try {
    const { request: ar } = await provider.createAgentRequest({
      requestId: "rst-ar-1",
      taskId: task.id,
      roundId: round.id,
      roleId: role.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "Persist before backup/restore",
      model: "gpt-5.3-codex",
    });
    const job = queue.submit({
      taskId: task.id,
      roundId: round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "rst-qj-1",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    for (let i = 0; i < 120 && queue.get(job.id).state !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(queue.get(job.id).state, "succeeded");

    const bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "rst-agent-bk-1",
      destinationRoot: bkDest,
      includeProjectPaths: ["app.txt"],
    });
    restoreBackup({
      operationId: "rst-agent-op-1",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: rstTarget,
    });

    const reopened = WorkspaceStore.open(rstTarget);
    try {
      assert.equal(reopened.workspaceMode, "restored-read-only");
      const roProvider = new ProviderStore(reopened);
      assert.equal(roProvider.listSessions().length, 1);
      assert.equal(roProvider.listAgentRequests().length, 1);
      assert.equal(reopened.listMessages().length, 1);
      assert.ok(reopened.listMessages()[0].source?.turnId);
    } finally {
      reopened.close();
    }

    // Dropping one of the 4 agent_* tables in restored copy must fail open cleanly
    const dbPath = join(rstTarget, ".personal-agent", "state.sqlite");
    const tamperDb = new DatabaseSync(dbPath);
    tamperDb.exec("DROP TABLE agent_approvals");
    tamperDb.close();
    assert.throws(
      () => WorkspaceStore.open(rstTarget),
      /incomplete agent provider extension tables/,
    );
  } finally {
    await queue.close();
    await codex.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("restores P3 collaboration state read-only and rejects incomplete collaboration tables", async () => {
  const { CollaborationStore } = await import("../../packages/collaboration/collaboration-store.ts");
  const { CollaborationError } = await import("../../packages/collaboration/contracts.ts");
  const { createKnowledge, confirmKnowledge, listKnowledge } = await import("../../packages/memory/context.ts");
  const base = testRoot();
  const projectRoot = join(base, "proj");
  const bkDest = join(base, "backups");
  const rstTarget = join(base, "restored");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(bkDest, { recursive: true });
  fs.writeFileSync(join(projectRoot, "app.ts"), "export const v = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(projectRoot, "Collab Restore", [
    { name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const roles = store.listRoles();
  const impl = roles.find((r) => r.kind === "implementation")!;
  const review = roles.find((r) => r.kind === "review")!;
  const collab = new CollaborationStore(store);

  try {
    collab.setConfig({
      expectedRevision: 0,
      requestId: "rst-cfg-1",
      implementationRoleId: impl.id,
      reviewRoleId: review.id,
      discussionRoleId: null,
    });
    const task = store.createDraftTask("P3 rst task", "rst-t-1");
    const round = store.createDraftRound(task.id, "round-1", "rst-r-1");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["app.ts"],
      exclusions: [],
      operationId: "rst-cand-1",
    });
    const msg = store.sendMessage({
      roleId: impl.id,
      author: "user",
      body: "Plan message",
      mentions: [impl.id],
      requestId: "rst-msg-1",
    });
    const appHash = createHash("sha256").update("export const v = 1;\n", "utf8").digest("hex");
    await collab.createPlan({
      requestId: "rst-plan-1",
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      title: "Restored Plan",
      body: "Body",
      paths: [{ path: "app.ts", operation: "modify" }],
      inputs: [{ path: "app.ts", hash: appHash }],
      acceptance: [{ id: "A1", assertion: "Done" }],
    });
    const kn = createKnowledge(store, {
      text: "Restored knowledge",
      sourceRefs: [{ kind: "message", id: msg.id, version: 1 }],
      requestId: "rst-kn-1",
    });
    confirmKnowledge(store, kn.id, { expectedVersion: 1, requestId: "rst-kn-c1" });

    const bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "rst-collab-bk-1",
      destinationRoot: bkDest,
      includeProjectPaths: ["app.ts"],
    });
    restoreBackup({
      operationId: "rst-collab-op-1",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: rstTarget,
    });

    const reopened = WorkspaceStore.open(rstTarget);
    try {
      assert.equal(reopened.workspaceMode, "restored-read-only");
      const roCollab = new CollaborationStore(reopened);
      assert.equal(roCollab.getConfig().implementationRoleId, impl.id);
      assert.equal(roCollab.listPlans().length, 1);
      assert.equal(listKnowledge(reopened).length, 1);
      assert.throws(
        () => roCollab.setConfig({
          expectedRevision: 1,
          requestId: "ro-fail",
          implementationRoleId: impl.id,
          reviewRoleId: review.id,
        }),
        (err: unknown) => err instanceof CollaborationError && err.code === "read_only",
      );
    } finally {
      reopened.close();
    }

    const dbPath = join(rstTarget, ".personal-agent", "state.sqlite");
    const tamperDb = new DatabaseSync(dbPath);
    tamperDb.exec("DROP TABLE collaboration_plans");
    tamperDb.close();
    assert.throws(
      () => WorkspaceStore.open(rstTarget),
      /incomplete collaboration extension tables/,
    );
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P2-T02-R01: restored read-only DB without messages.mentions maps mentions to [] without modifying DB, while current format preserves mentions", async () => {
  const base = testRoot();
  try {
    // 1) Legacy source without messages.mentions
    const legacySrc = join(base, "legacy-src");
    const legacyBackups = join(base, "legacy-backups");
    const legacyRestore = join(base, "legacy-restore");
    fs.mkdirSync(legacySrc, { recursive: true });
    fs.mkdirSync(legacyBackups, { recursive: true });

    const initStore = WorkspaceStore.initialize(legacySrc, "Legacy Restore Source", [
      { name: "Implementation", kind: "implementation" },
    ]);
    let legacyBk: Awaited<ReturnType<typeof createBackup>>;
    const legacyProjectId = initStore.projectId;
    const roleId = initStore.listRoles()[0].id;
    let msg: ReturnType<WorkspaceStore["sendMessage"]>;
    try {
      msg = initStore.sendMessage({
        roleId,
        author: "user",
        body: "legacy message without mentions column",
        attachments: [{ name: "legacy.txt", mime: "text/plain", bytes: new TextEncoder().encode("legacy-bytes") }],
        requestId: "legacy-msg-1",
      });

      const srcDb = new DatabaseSync(join(legacySrc, ".personal-agent", "state.sqlite"));
      try {
        srcDb.exec(`
          PRAGMA foreign_keys = OFF;
          CREATE TABLE messages_legacy (
            id TEXT PRIMARY KEY,
            role_id TEXT NOT NULL,
            author TEXT NOT NULL,
            body TEXT NOT NULL,
            audience TEXT NOT NULL DEFAULT '',
            request_id TEXT,
            agent_session_id TEXT,
            agent_turn_id TEXT,
            agent_item_id TEXT,
            agent_attempt INTEGER,
            created_at TEXT NOT NULL
          );
          INSERT INTO messages_legacy (id, role_id, author, body, audience, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at)
          SELECT id, role_id, author, body, audience, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at FROM messages;
          DROP TABLE messages;
          ALTER TABLE messages_legacy RENAME TO messages;
          PRAGMA foreign_keys = ON;
        `);
      } finally {
        srcDb.close();
      }

      legacyBk = await createBackup(initStore, {
        projectId: legacyProjectId,
        operationId: "bk-legacy-1",
        destinationRoot: legacyBackups,
        includeProjectPaths: [],
      });
    } finally {
      initStore.close();
    }

    restoreBackup({
      operationId: "rst-legacy-1",
      backupPath: legacyBk.backupPath,
      expectedProjectId: legacyProjectId,
      expectedManifestHash: legacyBk.manifestHash,
      targetRoot: legacyRestore,
    });

    const restoredDbPath = join(legacyRestore, ".personal-agent", "state.sqlite");
    for (const checkDbPath of [join(legacyBk.backupPath, "state.sqlite"), restoredDbPath]) {
      const checkDb = new DatabaseSync(checkDbPath, { readOnly: true });
      try {
        const cols = checkDb.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
        const colNames = cols.map((c) => c.name);
        for (const reqCol of ["id", "role_id", "author", "body", "audience", "created_at"]) {
          assert.ok(colNames.includes(reqCol), `missing required column ${reqCol} in ${checkDbPath}`);
        }
        assert.equal(colNames.includes("mentions"), false, `mentions column must be absent in ${checkDbPath}`);
      } finally {
        checkDb.close();
      }
    }
    const dbShaBefore = createHash("sha256").update(fs.readFileSync(restoredDbPath)).digest("hex");

    const ro1 = WorkspaceStore.open(legacyRestore);
    try {
      assert.equal(ro1.workspaceMode, "restored-read-only");
      const single = ro1.getMessage(msg.id);
      assert.deepEqual(single.mentions, []);
      assert.equal(single.body, "legacy message without mentions column");
      assert.equal(single.attachments.length, 1);
      assert.equal(single.attachments[0].name, "legacy.txt");

      const listAll = ro1.listMessages();
      assert.equal(listAll.length, 1);
      assert.deepEqual(listAll[0].mentions, []);
      assert.equal(listAll[0].id, msg.id);

      const listScoped = ro1.listMessages(roleId);
      assert.equal(listScoped.length, 1);
      assert.deepEqual(listScoped[0].mentions, []);

      assert.throws(() => ro1.sendMessage({ roleId, author: "user", body: "blocked", requestId: "ro-w-1" }));
    } finally {
      ro1.close();
    }

    const ro2 = WorkspaceStore.open(legacyRestore);
    try {
      assert.deepEqual(ro2.getMessage(msg.id).mentions, []);
      assert.equal(ro2.listMessages().length, 1);
    } finally {
      ro2.close();
    }

    const dbShaAfter = createHash("sha256").update(fs.readFileSync(restoredDbPath)).digest("hex");
    assert.equal(dbShaAfter, dbShaBefore);

    // 2) Current format control with non-empty mentions
    const currSrc = join(base, "curr-src");
    const currBackups = join(base, "curr-backups");
    const currRestore = join(base, "curr-restore");
    fs.mkdirSync(currSrc, { recursive: true });
    fs.mkdirSync(currBackups, { recursive: true });

    const currStore = WorkspaceStore.initialize(currSrc, "Current Restore Source", [
      { name: "Implementation", kind: "implementation" },
      { name: "Review", kind: "review" },
    ]);
    const currRoles = currStore.listRoles();
    const currRoleId = currRoles[0].id;
    const currReviewRoleId = currRoles[1].id;
    const currMsg = currStore.sendMessage({
      roleId: currRoleId,
      author: "user",
      body: "current message with mentions",
      mentions: [currRoleId, currReviewRoleId],
      requestId: "curr-msg-1",
    });
    const currBk = await createBackup(currStore, {
      projectId: currStore.projectId,
      operationId: "bk-curr-1",
      destinationRoot: currBackups,
      includeProjectPaths: [],
    });
    currStore.close();

    restoreBackup({
      operationId: "rst-curr-1",
      backupPath: currBk.backupPath,
      expectedProjectId: currStore.projectId,
      expectedManifestHash: currBk.manifestHash,
      targetRoot: currRestore,
    });

    const currRo = WorkspaceStore.open(currRestore);
    try {
      assert.deepEqual(currRo.getMessage(currMsg.id).mentions, [currRoleId, currReviewRoleId]);
      assert.deepEqual(currRo.listMessages()[0].mentions, [currRoleId, currReviewRoleId]);
    } finally {
      currRo.close();
    }
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

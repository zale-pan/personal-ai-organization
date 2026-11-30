import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { LocalRunner } from "../../packages/execution/local-runner.ts";
import { createCodexBackend } from "../../packages/execution/codex-backend.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../../packages/execution/codex-protocol.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { postMessage } from "../../packages/memory/messages.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { RoundSummaryStore } from "../../packages/memory/round-summary.ts";
import { SpaceManager } from "../../packages/memory/space-manager.ts";
import {
  createBackup,
  recoverBackup,
  verifyBackup,
  WorkspaceBackupError,
  type BackupCostReceipt,
  type BackupStage,
} from "../../packages/memory/workspace-backup.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { acquireWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";

function getTestBase(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const base = resolve(configured);
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(join(getTestBase(), prefix));
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, relPrefix: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, "");
  return out;
}

function assertCode(err: unknown, expected: string): boolean {
  assert.ok(err instanceof WorkspaceBackupError, `expected WorkspaceBackupError, got ${String(err)}`);
  assert.equal(err.code, expected);
  return true;
}

async function waitForRunTerminal(runs: RunStore, id: string, timeout = 5000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const state = runs.get(id).state;
    if (["succeeded", "failed", "cancelled", "timed_out", "interrupted_unknown"].includes(state)) {
      return state;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`run '${id}' did not finish within ${timeout}ms`);
}

async function setupRichWorkspace(prefix = "backup-ws-") {
  const root = makeTempDir(prefix);
  const destRoot = makeTempDir("backup-dest-");

  fs.mkdirSync(join(root, "src", "nested"), { recursive: true });
  fs.mkdirSync(join(root, "docs"), { recursive: true });
  fs.mkdirSync(join(root, "artifacts", "history"), { recursive: true });
  fs.mkdirSync(join(root, "task_interactions", "P1-T02"), { recursive: true });
  fs.mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(join(root, ".git"), { recursive: true });

  const sharedBytes = "export const shared = 'identical-payload';\n";
  fs.writeFileSync(join(root, "src", "main.ts"), sharedBytes);
  fs.writeFileSync(join(root, "src", "nested", "dup.ts"), sharedBytes);
  fs.writeFileSync(join(root, "docs", "guide.md"), "# Guide\nSelected documentation.\n");
  fs.writeFileSync(join(root, "unselected.txt"), "not included in backup\n");
  fs.writeFileSync(join(root, ".env"), "SECRET=do-not-backup\n");
  fs.writeFileSync(join(root, "artifacts", "old.txt"), "do-not-scan-artifacts");
  fs.writeFileSync(join(root, "task_interactions", "old.yaml"), "status: old");
  fs.writeFileSync(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  fs.writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");

  const store = WorkspaceStore.initialize(root, "Backup Product Test", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Steward", kind: "review" },
  ]);
  const task = draftTask(store, "Backup target task", "task-init");
  const round = draftRound(store, task.id, "round-001", "round-init");
  const msg = postMessage(store, {
    roleId: "review",
    author: "Steward",
    body: "seed message with attachment",
    audience: ["impl", "review"],
    requestId: "msg-seed",
    attachments: [{ name: "spec.txt", mime: "text/plain", bytes: Buffer.from("attachment-bytes") }],
  });

  const runs = new RunStore(store);
  const runner = new LocalRunner(store, runs);
  const finishedRun = runs.create({
    taskId: task.id,
    roundId: round.id,
    backend: "local-diagnostic",
    requestId: "run-seed-done",
  });
  runner.start(finishedRun);
  assert.equal(await waitForRunTerminal(runs, finishedRun.id), "succeeded");
  await runner.close();

  const summaries = new RoundSummaryStore(store);
  summaries.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "sum-seed",
    expectedVersion: 0,
    summary: {
      result: "failed",
      changes: "added workspace-backup module",
      validation: "types & tests",
      importantDefects: "none remaining",
      remaining: "backup verification",
      limitations: "synthetic fixture",
    },
  });

  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "cand-seed",
    inputs: ["src"],
    exclusions: [],
  });

  const resources = new ResourceStore(store);
  const resDir = join(root, ".personal-agent", "runtime", "retained-sample");
  fs.mkdirSync(resDir, { recursive: true });
  fs.writeFileSync(join(resDir, "state.json"), JSON.stringify({ ok: true }));
  const retained = resources.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "res-seed",
    kind: "temporary",
    producerId: "test-host",
    path: ".personal-agent/runtime/retained-sample",
    consumer: {
      consumerId: "consumer-seed",
      taskId: task.id,
      roundId: round.id,
      reason: "needed for verify",
      releaseCondition: "backup complete",
      nextTrigger: "cleanup preview",
    },
  });

  return {
    root,
    destRoot,
    store,
    task,
    round,
    msg,
    finishedRun,
    cand,
    retained,
    cleanup() {
      try {
        store.close();
      } catch {
        /* ignore */
      }
      for (const dir of [root, destRoot]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
        } catch {
          /* scratch cleanup */
        }
      }
    },
  };
}

function spawnBackupCrashChild(
  root: string,
  req: {
    projectId: string;
    operationId: string;
    destinationRoot: string;
    includeProjectPaths: string[];
  },
  stage: BackupStage,
) {
  const storeUrl = pathToFileURL(resolve("packages/workspace/project-store.ts")).href;
  const backupUrl = pathToFileURL(resolve("packages/memory/workspace-backup.ts")).href;
  const script = `
    const { WorkspaceStore } = await import(${JSON.stringify(storeUrl)});
    const { createBackup } = await import(${JSON.stringify(backupUrl)});
    const store = WorkspaceStore.open(${JSON.stringify(root)});
    try {
      await createBackup(store, ${JSON.stringify(req)}, {
        onStage(st) {
          if (st === ${JSON.stringify(stage)}) {
            process.exit(73);
          }
        },
      });
    } finally {
      store.close();
    }
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: process.env,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
}

test("BK01/BK03/BK04: createBackup deduplicates selected files, includes current internal state only, and verifyBackup is synchronous & portable", async () => {
  const fx = await setupRichWorkspace("backup-rich-");
  const portableDir = makeTempDir("backup-portable-");
  const extraTemp = makeTempDir("backup-extra-");
  try {
    const schemaBefore = fx.store.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
      .all();
    const versionBefore = fx.store.db.prepare("PRAGMA user_version").get();

    // Also drop an unreferenced corrupt object file under .personal-agent/objects/<sha> to prove backup doesn't scan whole object store
    const orphanObjDir = join(fx.root, ".personal-agent", "objects", "ff");
    fs.mkdirSync(orphanObjDir, { recursive: true });
    fs.writeFileSync(join(orphanObjDir, "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"), "orphan");

    const res = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk-op-1",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["docs", "src"],
    });

    assert.equal(res.status, "complete");
    assert.equal(res.projectId, fx.store.projectId);
    assert.equal(res.coverage, "selected-current-state");
    assert.ok(fs.existsSync(res.backupPath));
    assert.ok(fs.existsSync(res.manifestPath));
    assert.equal(sha256File(res.manifestPath), res.manifestHash);

    // Schema unchanged
    assert.deepEqual(
      fx.store.db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
      schemaBefore,
    );
    assert.deepEqual(fx.store.db.prepare("PRAGMA user_version").get(), versionBefore);

    // Verify deduplication: src/main.ts and src/nested/dup.ts share one object blob
    const manifest = JSON.parse(fs.readFileSync(res.manifestPath, "utf8")) as {
      formatVersion: number;
      includeProjectPaths: string[];
      files: Array<{ path: string; sha256: string; blob: string; bytes: number }>;
      counts: { logicalFiles: number; uniqueBlobs: number; payloadBytes: number };
      excluded: string[];
      cost: { historicalScans: number; wholeObjectStoreScans: number };
      database: { path: string; sha256: string; userVersion: number };
      metadata: { path: string; sha256: string };
    };
    assert.equal(manifest.formatVersion, 1);
    assert.deepEqual(manifest.includeProjectPaths, ["docs", "src"]);
    assert.equal(manifest.cost.historicalScans, 0);
    assert.equal(manifest.cost.wholeObjectStoreScans, 0);
    assert.equal(manifest.database.path, "state.sqlite");
    assert.equal(manifest.metadata.path, "metadata.json");

    const attSha = createHash("sha256").update(Buffer.from("attachment-bytes")).digest("hex");
    const filePaths = manifest.files.map((f) => f.path);
    assert.ok(filePaths.includes("src/main.ts"));
    assert.ok(filePaths.includes("src/nested/dup.ts"));
    assert.ok(filePaths.includes("docs/guide.md"));
    assert.ok(filePaths.includes(`.personal-agent/objects/${attSha}`));
    assert.ok(filePaths.some((p) => p.startsWith(`.personal-agent/workspaces/${fx.cand.candidateId}/`)));
    assert.ok(filePaths.includes(`.personal-agent/summaries/${fx.round.id}.md`));
    assert.ok(filePaths.some((p) => p.startsWith(`.personal-agent/runs/${fx.finishedRun.id}/`)));
    assert.ok(filePaths.includes(".personal-agent/runtime/retained-sample/state.json"));
    assert.ok(!filePaths.some((p) => p.includes("unselected.txt")));
    assert.ok(!filePaths.some((p) => p.includes("artifacts/")));
    assert.ok(!filePaths.some((p) => p.includes("task_interactions/")));
    assert.ok(!filePaths.some((p) => p.includes("node_modules/")));
    assert.ok(!filePaths.some((p) => p.includes(".git/")));
    assert.ok(!filePaths.some((p) => p.includes(".env")));
    assert.ok(!filePaths.some((p) => p.includes("ffffffffffff")));

    const mainEntry = manifest.files.find((f) => f.path === "src/main.ts")!;
    const dupEntry = manifest.files.find((f) => f.path === "src/nested/dup.ts")!;
    assert.equal(mainEntry.sha256, dupEntry.sha256);
    assert.equal(mainEntry.blob, dupEntry.blob);
    assert.ok(res.counts.uniqueBlobs < res.counts.logicalFiles);

    // No WAL sidecars on snapshot sqlite
    assert.ok(!fs.existsSync(join(res.backupPath, "state.sqlite-wal")));
    assert.ok(!fs.existsSync(join(res.backupPath, "state.sqlite-shm")));

    // Synchronous read-only verifyBackup
    const verifyRes = verifyBackup({
      backupPath: res.backupPath,
      expectedProjectId: fx.store.projectId,
      expectedManifestHash: res.manifestHash,
    });
    assert.equal((verifyRes as unknown as { then?: unknown }).then, undefined);
    assert.equal(verifyRes.verified, true);
    assert.equal(verifyRes.manifestHash, res.manifestHash);

    // Portable verification after deleting/moving away from source workspace
    const copiedBackup = join(portableDir, "moved-backup");
    fs.cpSync(res.backupPath, copiedBackup, { recursive: true });
    const portableVerified = verifyBackup({
      backupPath: copiedBackup,
      expectedProjectId: fx.store.projectId,
      expectedManifestHash: res.manifestHash,
    });
    assert.equal(portableVerified.verified, true);
    assert.equal(portableVerified.backupPath, resolve(copiedBackup));

    // Idempotent repeat with unordered-same-set normalized paths ("src", "docs")
    const replay = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk-op-1",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src", "docs"],
    });
    assert.equal(replay.manifestHash, res.manifestHash);
    assert.equal(replay.backupPath, res.backupPath);

    // Empty includeProjectPaths is allowed (SQLite + internal state only)
    const emptyIncludeRes = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk-op-empty",
      destinationRoot: extraTemp,
      includeProjectPaths: [],
    });
    const emptyManifest = JSON.parse(fs.readFileSync(emptyIncludeRes.manifestPath, "utf8")) as {
      files: Array<{ path: string }>;
    };
    assert.ok(emptyManifest.files.every((f) => f.path.startsWith(".personal-agent/")));
    assert.equal(
      verifyBackup({
        backupPath: emptyIncludeRes.backupPath,
        expectedProjectId: fx.store.projectId,
        expectedManifestHash: emptyIncludeRes.manifestHash,
      }).verified,
      true,
    );
  } finally {
    fx.cleanup();
    fs.rmSync(portableDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    fs.rmSync(extraTemp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("BK01: input validation, conflict detection, forbidden segments, containment, and symlink escape", async () => {
  const fx = await setupRichWorkspace("backup-val-");
  const outsideDir = makeTempDir("backup-outside-");
  try {
    fs.writeFileSync(join(outsideDir, "secret.txt"), "escape");

    // projectId mismatch
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: "wrong-project-id",
          operationId: "bk-val-1",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );

    // bad IDs / missing destination / inside source
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bad id with spaces",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "INVALID_INPUT"),
    );

    fs.mkdirSync(join(fx.root, "sub-dest"), { recursive: true });
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-inside",
          destinationRoot: join(fx.root, "sub-dest"),
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "PATH_UNSAFE"),
    );

    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-missing-dest",
          destinationRoot: join(fx.destRoot, "nonexistent-dest"),
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "NOT_FOUND"),
    );

    // Wildcards & forbidden paths
    for (const badPath of ["src/*.ts", ".git", ".env", "node_modules", "artifacts", "task_interactions", ".personal-agent", "../outside"]) {
      await assert.rejects(
        () =>
          createBackup(fx.store, {
            projectId: fx.store.projectId,
            operationId: "bk-bad-path",
            destinationRoot: fx.destRoot,
            includeProjectPaths: [badPath],
          }),
        (err) => err instanceof WorkspaceBackupError && (err.code === "INVALID_INPUT" || err.code === "PATH_UNSAFE"),
      );
    }

    // Missing selected path
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-missing-path",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["does-not-exist"],
        }),
      (err) => assertCode(err, "NOT_FOUND"),
    );

    // Symlink / junction escape inside selected tree
    let linkCreated = false;
    try {
      fs.symlinkSync(outsideDir, join(fx.root, "src", "escape-link"), "junction");
      linkCreated = true;
    } catch {
      /* skip symlink creation if OS denies without privilege */
    }
    if (linkCreated) {
      await assert.rejects(
        () =>
          createBackup(fx.store, {
            projectId: fx.store.projectId,
            operationId: "bk-symlink",
            destinationRoot: fx.destRoot,
            includeProjectPaths: ["src"],
          }),
        (err) => assertCode(err, "PATH_UNSAFE"),
      );
      fs.rmSync(join(fx.root, "src", "escape-link"), { recursive: true, force: true });
    }

    // Completed op conflict with different request parameters
    await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk-conflict",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    });
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-conflict",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["docs"],
        }),
      (err) => assertCode(err, "REQUEST_CONFLICT"),
    );

    // Exceed MAX_INCLUDE_PATHS (>64) -> INVALID_INPUT
    const tooMany = Array.from({ length: 65 }, (_, i) => `src/f-${i}.ts`);
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-limit-paths",
          destinationRoot: fx.destRoot,
          includeProjectPaths: tooMany,
        }),
      (err) => assertCode(err, "INVALID_INPUT"),
    );

    // Selected single payload > 16 MiB -> LIMIT_EXCEEDED
    fs.writeFileSync(join(fx.root, "src", "huge.bin"), "");
    fs.truncateSync(join(fx.root, "src", "huge.bin"), 16 * 1024 * 1024 + 1);
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-limit-file",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "LIMIT_EXCEEDED"),
    );
  } finally {
    fx.cleanup();
    fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("BK02: WAL uncheckpointed writes + concurrent post-snapshot chat message succeed, while non-message or source drift fails closed", async () => {
  const fx = await setupRichWorkspace("backup-wal-");
  try {
    // Write WAL message right before backup without checkpointing
    postMessage(fx.store, {
      roleId: "impl",
      author: "Antigravity",
      body: "uncheckpointed wal write",
      audience: ["review"],
      requestId: "msg-wal-before",
    });

    // Post a new chat message DURING db_snapshot -> post-snapshot message drift is allowed
    const bkRes = await createBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: "bk-wal-chat",
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      {
        onStage(stage) {
          if (stage === "db_snapshot") {
            postMessage(fx.store, {
              roleId: "impl",
              author: "Antigravity",
              body: "concurrent post-snapshot chat",
              audience: ["review"],
              requestId: "msg-post-snapshot",
              attachments: [{ name: "late.txt", mime: "text/plain", bytes: Buffer.from("late") }],
            });
          }
        },
      },
    );

    const snapDb = new DatabaseSync(join(bkRes.backupPath, "state.sqlite"), { readOnly: true });
    try {
      const preSnap = snapDb.prepare("SELECT request_id FROM messages WHERE request_id = ?").get("msg-wal-before");
      const postSnap = snapDb.prepare("SELECT request_id FROM messages WHERE request_id = ?").get("msg-post-snapshot");
      assert.ok(preSnap);
      assert.equal(postSnap, undefined);
    } finally {
      snapDb.close();
    }

    // Selected source mutation during backup fails closed
    await assert.rejects(
      () =>
        createBackup(
          fx.store,
          {
            projectId: fx.store.projectId,
            operationId: "bk-source-drift",
            destinationRoot: fx.destRoot,
            includeProjectPaths: ["src"],
          },
          {
            onStage(stage) {
              if (stage === "payload_copied") {
                fs.writeFileSync(join(fx.root, "src", "main.ts"), "mutated mid backup!\n");
              }
            },
          },
        ),
      (err) => err instanceof WorkspaceBackupError && (err.code === "RESOURCE_BUSY" || err.code === "IDENTITY_MISMATCH"),
    );

    // Retrying same operationId with left-behind pending requires explicit recovery, and recoverBackup rejects source drift
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-source-drift",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "RECOVERY_REQUIRED"),
    );
    await assert.rejects(
      () =>
        recoverBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-source-drift",
          destinationRoot: fx.destRoot,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
  } finally {
    fx.cleanup();
  }
});

test("BK05: quiescence checks block backup on active run, live write lease, pending summary, or non-ready candidate", async () => {
  const fx = await setupRichWorkspace("backup-quiescent-");
  try {
    // 1) Active run blocks
    const runs = new RunStore(fx.store);
    const activeRun = runs.create({
      taskId: fx.task.id,
      roundId: fx.round.id,
      backend: "local-diagnostic",
      requestId: "run-active",
    });
    runs.update(activeRun.id, { state: "running", startedAt: new Date().toISOString() });
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-q-run",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "RESOURCE_BUSY"),
    );
    fs.writeFileSync(join(fx.store.dataPath, "runs", activeRun.id, "command.json"), JSON.stringify({ runId: activeRun.id }));
    fs.writeFileSync(join(fx.store.dataPath, "runs", activeRun.id, "result.json"), JSON.stringify({ state: "succeeded" }));
    runs.finish(activeRun.id, "succeeded", 0, "done", 0, 0, false, null, null);

    // 2) Active write lease blocks
    const lease = await acquireWriteLease(fx.store, {
      candidateId: fx.cand.candidateId,
      ownerId: "lease-holder",
      operationId: "lease-op-1",
    });
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-q-lease",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "RESOURCE_BUSY"),
    );
    releaseWriteLease(fx.store, {
      projectId: fx.store.projectId,
      candidateId: fx.cand.candidateId,
      leaseId: lease.leaseId,
      ownerId: "lease-holder",
      generation: lease.generation,
    });

    // 3) Pending round-summary blocks
    fx.store.db
      .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
      .run(
        `__pa_internal__:summary:pending:${fx.round.id}`,
        "0".repeat(64),
        JSON.stringify({ projectId: fx.store.projectId, roundId: fx.round.id, stage: "pending" }),
      );
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-q-pending-sum",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "RECOVERY_REQUIRED"),
    );
    fx.store.db
      .prepare("DELETE FROM requests WHERE key = ?")
      .run(`__pa_internal__:summary:pending:${fx.round.id}`);

    // 4) Corrupt / missing candidate metadata fails closed
    const candMetaPath = join(fx.root, ".personal-agent", "workspaces", fx.cand.candidateId, "metadata.json");
    const origCandMeta = fs.readFileSync(candMetaPath, "utf8");
    fs.writeFileSync(candMetaPath, "{broken");
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-q-bad-cand",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    fs.writeFileSync(candMetaPath, origCandMeta);

    // 5) Corrupt DB-declared current resource path on disk fails closed
    fs.rmSync(join(fx.root, ".personal-agent", "runtime", "retained-sample", "state.json"));
    fs.rmSync(join(fx.root, ".personal-agent", "runtime", "retained-sample"), { recursive: true, force: true });
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-q-missing-res",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
  } finally {
    fx.cleanup();
  }
});

test("BK04: verifyBackup rejects tampering, duplicate JSON keys, path escapes, unknown internal prefixes, and limits", async () => {
  const fx = await setupRichWorkspace("backup-verify-neg-");
  try {
    const res = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk-verify-base",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    });

    // Wrong projectId & wrong manifestHash
    assert.throws(
      () =>
        verifyBackup({
          backupPath: res.backupPath,
          expectedProjectId: "other-proj",
          expectedManifestHash: res.manifestHash,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    assert.throws(
      () =>
        verifyBackup({
          backupPath: res.backupPath,
          expectedProjectId: fx.store.projectId,
          expectedManifestHash: "a".repeat(64),
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );

    // Work on copies so original stays valid
    const tamperDuplicateKey = makeTempDir("bk-tamper-dup-");
    fs.cpSync(res.backupPath, tamperDuplicateKey, { recursive: true });
    const rawManifest = fs.readFileSync(join(tamperDuplicateKey, "manifest.json"), "utf8");
    const dupJson = rawManifest.replace('"formatVersion": 1', '"formatVersion": 1, "formatVersion": 2');
    const dupHash = createHash("sha256").update(dupJson).digest("hex");
    fs.writeFileSync(join(tamperDuplicateKey, "manifest.json"), dupJson);
    assert.throws(
      () =>
        verifyBackup({
          backupPath: tamperDuplicateKey,
          expectedProjectId: fx.store.projectId,
          expectedManifestHash: dupHash,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    fs.rmSync(tamperDuplicateKey, { recursive: true, force: true });

    // Unknown internal prefix in DB -> UNSUPPORTED (rejected fail-closed)
    fx.store.db
      .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
      .run("__pa_internal__:future_feature:1", "0".repeat(64), JSON.stringify({ ok: true }));
    await assert.rejects(
      () =>
        createBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk-unknown-internal",
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        }),
      (err) => assertCode(err, "UNSUPPORTED"),
    );
    fx.store.db.prepare("DELETE FROM requests WHERE key = ?").run("__pa_internal__:future_feature:1");

    const mObj = JSON.parse(rawManifest) as {
      formatVersion: number;
      files: Array<{ path: string; sha256: string; blob: string; bytes: number }>;
    };

    // Blob corruption detected read-only
    const tamperBlob = makeTempDir("bk-tamper-blob-");
    fs.cpSync(res.backupPath, tamperBlob, { recursive: true });
    const firstFile = mObj.files[0]!;
    fs.writeFileSync(join(tamperBlob, ...firstFile.blob.split("/")), "corrupted-bytes");
    assert.throws(
      () =>
        verifyBackup({
          backupPath: tamperBlob,
          expectedProjectId: fx.store.projectId,
          expectedManifestHash: res.manifestHash,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    fs.rmSync(tamperBlob, { recursive: true, force: true });

    // Unsupported formatVersion -> UNSUPPORTED
    const tamperVer = makeTempDir("bk-tamper-ver-");
    fs.cpSync(res.backupPath, tamperVer, { recursive: true });
    const verJson = JSON.stringify({ ...mObj, formatVersion: 99 });
    const verHash = createHash("sha256").update(verJson).digest("hex");
    fs.writeFileSync(join(tamperVer, "manifest.json"), verJson);
    assert.throws(
      () =>
        verifyBackup({
          backupPath: tamperVer,
          expectedProjectId: fx.store.projectId,
          expectedManifestHash: verHash,
        }),
      (err) => assertCode(err, "UNSUPPORTED"),
    );
    fs.rmSync(tamperVer, { recursive: true, force: true });

    // Verify source backup untouched
    assert.equal(
      verifyBackup({
        backupPath: res.backupPath,
        expectedProjectId: fx.store.projectId,
        expectedManifestHash: res.manifestHash,
      }).verified,
      true,
    );
  } finally {
    fx.cleanup();
  }
});

test("BK06/BK07: real child exit(73) across all 4 stage boundaries, explicit recoverBackup, and live-owner RESOURCE_BUSY", async () => {
  for (const stage of ["db_snapshot", "payload_copied", "manifest_written", "published"] as const) {
    const fx = await setupRichWorkspace(`backup-crash-${stage}-`);
    try {
      const req = {
        projectId: fx.store.projectId,
        operationId: `bk-crash-${stage}`,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src", "docs"],
      };
      const crash = spawnBackupCrashChild(fx.root, req, stage);
      assert.equal(crash.status, 73, `child at ${stage} should exit(73), stderr=${crash.stderr}`);

      if (stage === "published") {
        // Crash right after publish before pending unlink -> createBackup requires explicit recovery, then replay matches
        await assert.rejects(() => createBackup(fx.store, req), (err) => assertCode(err, "RECOVERY_REQUIRED"));
        const rec = await recoverBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: req.operationId,
          destinationRoot: fx.destRoot,
        });
        assert.equal(rec.status, "complete");
        const replayed = await createBackup(fx.store, req);
        assert.equal(replayed.status, "complete");
        assert.equal(replayed.manifestHash, rec.manifestHash);
      } else {
        // Pre-publish crash -> retrying same operation via createBackup must block with RECOVERY_REQUIRED
        await assert.rejects(
          () =>
            createBackup(fx.store, req),
          (err) => assertCode(err, "RECOVERY_REQUIRED"),
        );

        // recoverBackup with wrong operationId -> NOT_FOUND
        await assert.rejects(
          () =>
            recoverBackup(fx.store, {
              projectId: fx.store.projectId,
              operationId: "wrong-op",
              destinationRoot: fx.destRoot,
            }),
          (err) => assertCode(err, "NOT_FOUND"),
        );

        // Correct recoverBackup finishes cleanly and resulting backup passes verifyBackup
        const recovered = await recoverBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: req.operationId,
          destinationRoot: fx.destRoot,
        });
        assert.equal(recovered.status, "complete");
        assert.equal(
          verifyBackup({
            backupPath: recovered.backupPath,
            expectedProjectId: fx.store.projectId,
            expectedManifestHash: recovered.manifestHash,
          }).verified,
          true,
        );

        // Next unrelated backup now succeeds
        const nextDest = makeTempDir("bk-next-dest-");
        try {
          const nextRes = await createBackup(fx.store, {
            projectId: fx.store.projectId,
            operationId: `bk-after-${stage}`,
            destinationRoot: nextDest,
            includeProjectPaths: ["src"],
          });
          assert.equal(nextRes.status, "complete");
        } finally {
          fs.rmSync(nextDest, { recursive: true, force: true });
        }
      }
    } finally {
      fx.cleanup();
    }
  }

  // Live owner holding backup pending lock -> concurrent createBackup fails with RESOURCE_BUSY
  const fxBusy = await setupRichWorkspace("backup-live-owner-");
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    windowsHide: true,
    stdio: "ignore",
  });
  try {
    const busyReq = {
      projectId: fxBusy.store.projectId,
      operationId: "bk-live-op",
      destinationRoot: fxBusy.destRoot,
      includeProjectPaths: ["src"],
    };
    const crash = spawnBackupCrashChild(fxBusy.root, busyReq, "db_snapshot");
    assert.equal(crash.status, 73);
    const pendingFiles = fs.readdirSync(fxBusy.destRoot).filter((n) => n.endsWith(".pending.json"));
    assert.equal(pendingFiles.length, 1);
    const realPendingPath = join(fxBusy.destRoot, pendingFiles[0]!);
    const pendingObj = JSON.parse(fs.readFileSync(realPendingPath, "utf8")) as Record<string, unknown>;
    pendingObj.ownerPid = sleeper.pid;
    fs.writeFileSync(realPendingPath, JSON.stringify(pendingObj, null, 2));

    await assert.rejects(
      () => createBackup(fxBusy.store, busyReq),
      (err) => assertCode(err, "RESOURCE_BUSY"),
    );

    // Tampered unknown stage in pending.json also fails closed cleanly on recoverBackup
    try {
      sleeper.kill();
    } catch {
      /* ignore */
    }
    pendingObj.ownerPid = 99999999;
    pendingObj.stage = "future_unknown_stage";
    fs.writeFileSync(realPendingPath, JSON.stringify(pendingObj, null, 2));
    await assert.rejects(
      () =>
        recoverBackup(fxBusy.store, {
          projectId: fxBusy.store.projectId,
          operationId: "bk-live-op",
          destinationRoot: fxBusy.destRoot,
        }),
      (err) => err instanceof WorkspaceBackupError && (err.code === "UNSUPPORTED" || err.code === "IDENTITY_MISMATCH"),
    );
  } finally {
    try {
      sleeper.kill();
    } catch {
      /* ignore */
    }
    fxBusy.cleanup();
  }
});

test("BK08: verifyBackup enforces file-size limit on oversized manifest", async () => {
  const fx = await setupRichWorkspace("backup-limit-");
  const badBackupDir = makeTempDir("bk-oversized-manifest-");
  try {
    const valid = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk-limit-seed",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    });
    fs.cpSync(valid.backupPath, badBackupDir, { recursive: true });
    // Overwrite manifest > 1 MiB to trigger LIMIT_EXCEEDED cleanly without huge disk churn
    const pad = "a".repeat(1024 * 1024 + 64);
    fs.writeFileSync(join(badBackupDir, "manifest.json"), JSON.stringify({ pad }));
    assert.throws(
      () =>
        verifyBackup({
          backupPath: badBackupDir,
          expectedProjectId: fx.store.projectId,
          expectedManifestHash: "b".repeat(64),
        }),
      (err) => assertCode(err, "LIMIT_EXCEEDED"),
    );
  } finally {
    fx.cleanup();
    fs.rmSync(badBackupDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("BK09 (S03A-F01): required Run references enforced on capture & verifyBackup while preserving interrupted_unknown and null/empty streams", async () => {
  // 1. Missing command.json, result.json, stdout.bin, stderr.bin rejected on createBackup
  for (const name of ["command.json", "result.json", "stdout.bin", "stderr.bin"]) {
    const safeTag = name.replace(".", "-");
    const fx = await setupRichWorkspace(`bk09-src-${safeTag}-`);
    try {
      const targetFile = join(fx.root, ".personal-agent", "runs", fx.finishedRun.id, name);
      const heldFile = join(fx.root, `${name}.held`);
      fs.renameSync(targetFile, heldFile);
      await assert.rejects(
        () =>
          createBackup(fx.store, {
            projectId: fx.store.projectId,
            operationId: `bk09-missing-${safeTag}`,
            destinationRoot: fx.destRoot,
            includeProjectPaths: ["src"],
          }),
        (err) => assertCode(err, "IDENTITY_MISMATCH"),
      );
      const backupId = createHash("sha256").update(Buffer.from(`${fx.store.projectId}\0bk09-missing-${safeTag}`)).digest("hex");
      assert.equal(fs.existsSync(join(fx.destRoot, `backup-${backupId}`)), false);
    } finally {
      fx.cleanup();
    }
  }

  // 2. Stripping required Run file from manifest + updating counts + removing blob rejected read-only in verifyBackup
  const fxVerify = await setupRichWorkspace("bk09-verify-");
  try {
    const res = await createBackup(fxVerify.store, {
      projectId: fxVerify.store.projectId,
      operationId: "bk09-verify-op",
      destinationRoot: fxVerify.destRoot,
      includeProjectPaths: ["src"],
    });
    const m = JSON.parse(fs.readFileSync(res.manifestPath, "utf8")) as {
      files: Array<{ path: string; bytes: number; sha256: string; blob: string }>;
      counts: { logicalFiles: number; uniqueBlobs: number; payloadBytes: number };
    };
    const dropPath = `.personal-agent/runs/${fxVerify.finishedRun.id}/result.json`;
    const dropped = m.files.find((f) => f.path === dropPath);
    assert.ok(dropped);
    m.files = m.files.filter((f) => f.path !== dropPath);
    const digests = new Set(m.files.map((f) => f.sha256));
    if (!digests.has(dropped.sha256)) {
      fs.unlinkSync(join(res.backupPath, ...dropped.blob.split("/")));
    }
    m.counts = {
      logicalFiles: m.files.length,
      uniqueBlobs: digests.size,
      payloadBytes: Array.from(digests).reduce((acc, d) => acc + fs.statSync(join(res.backupPath, "objects", d)).size, 0),
    };
    const tampered = `${JSON.stringify(m, null, 2)}\n`;
    const tamperedHash = createHash("sha256").update(tampered).digest("hex");
    fs.writeFileSync(res.manifestPath, tampered);
    const beforeFiles = listFilesRecursive(res.backupPath);
    assert.throws(
      () =>
        verifyBackup({
          backupPath: res.backupPath,
          expectedProjectId: fxVerify.store.projectId,
          expectedManifestHash: tamperedHash,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    assert.deepEqual(listFilesRecursive(res.backupPath), beforeFiles);
  } finally {
    fxVerify.cleanup();
  }

  // 3. interrupted_unknown run without result/streams still backs up and verifies cleanly
  const fxUnknown = await setupRichWorkspace("bk09-unknown-");
  try {
    const runs = new RunStore(fxUnknown.store);
    const unk = runs.create({
      taskId: fxUnknown.task.id,
      roundId: fxUnknown.round.id,
      backend: "local-diagnostic",
      requestId: "bk09-unk-run",
    });
    runs.update(unk.id, { state: "interrupted_unknown", endReason: "simulated crash" });
    const okRes = await createBackup(fxUnknown.store, {
      projectId: fxUnknown.store.projectId,
      operationId: "bk09-unknown-ok",
      destinationRoot: fxUnknown.destRoot,
      includeProjectPaths: ["src"],
    });
    assert.equal(
      verifyBackup({
        backupPath: okRes.backupPath,
        expectedProjectId: fxUnknown.store.projectId,
        expectedManifestHash: okRes.manifestHash,
      }).verified,
      true,
    );
  } finally {
    fxUnknown.cleanup();
  }
});

test("BK10 (S03A-F02): caller-rehashed manifest cannot bypass path safety or DB/include selection origin", async () => {
  const fx = await setupRichWorkspace("bk10-sel-");
  const extraTempDirs: string[] = [];
  try {
    const valid = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk10-base",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    });

    // Moving completed backup elsewhere keeps verifyBackup working
    const movedDir = join(makeTempDir("bk10-moved-"), "moved-backup");
    extraTempDirs.push(join(movedDir, ".."));
    fs.cpSync(valid.backupPath, movedDir, { recursive: true });
    assert.equal(
      verifyBackup({
        backupPath: movedDir,
        expectedProjectId: fx.store.projectId,
        expectedManifestHash: valid.manifestHash,
      }).verified,
      true,
    );

    const cases: Array<{ kind: "file" | "dir"; badPath: string }> = [
      { kind: "file", badPath: "C:outside.txt" },
      { kind: "file", badPath: "src/main.ts:ads" },
      { kind: "file", badPath: "src/../outside.txt" },
      { kind: "file", badPath: "src\\outside.txt" },
      { kind: "file", badPath: ".git/HEAD" },
      { kind: "file", badPath: "unselected/main.ts" },
      { kind: "dir", badPath: "C:outside" },
      { kind: "dir", badPath: "src/../outside" },
      { kind: "dir", badPath: ".env" },
      { kind: "dir", badPath: "unselected/empty" },
    ];
    for (const c of cases) {
      const copyDir = makeTempDir("bk10-bad-");
      extraTempDirs.push(copyDir);
      fs.cpSync(valid.backupPath, copyDir, { recursive: true });
      const m = JSON.parse(fs.readFileSync(join(copyDir, "manifest.json"), "utf8")) as {
        files: Array<{ path: string; bytes: number; sha256: string; blob: string }>;
        directories: string[];
      };
      if (c.kind === "file") {
        const entry = m.files.find((f) => f.path === "src/main.ts");
        assert.ok(entry);
        entry.path = c.badPath;
        m.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      } else {
        m.directories = Array.from(new Set([...m.directories.filter((d) => d !== "src/nested"), c.badPath])).sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
      }
      const mText = JSON.stringify(m);
      const mHash = createHash("sha256").update(mText).digest("hex");
      fs.writeFileSync(join(copyDir, "manifest.json"), mText);
      const before = listFilesRecursive(copyDir);
      assert.throws(
        () =>
          verifyBackup({
            backupPath: copyDir,
            expectedProjectId: fx.store.projectId,
            expectedManifestHash: mHash,
          }),
        (err) => err instanceof WorkspaceBackupError && (err.code === "PATH_UNSAFE" || err.code === "IDENTITY_MISMATCH"),
      );
      assert.deepEqual(listFilesRecursive(copyDir), before);
    }
  } finally {
    fx.cleanup();
    for (const d of extraTempDirs) {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }
});

test("BK11 (S03A-F03): identical-byte stage replacement and missing-identity legacy pending rejected with IDENTITY_MISMATCH", async () => {
  const fx = await setupRichWorkspace("bk11-id-");
  try {
    const req = {
      projectId: fx.store.projectId,
      operationId: "bk11-op",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    };
    const crash = spawnBackupCrashChild(fx.root, req, "db_snapshot");
    assert.equal(crash.status, 73, crash.stdout + crash.stderr);

    const backupId = createHash("sha256").update(Buffer.from(`${fx.store.projectId}\0bk11-op`)).digest("hex");
    const stageDir = join(fx.destRoot, `.backup-${backupId}.stage`);
    const heldDir = `${stageDir}.held`;
    const finalDir = join(fx.destRoot, `backup-${backupId}`);
    const pendingFile = join(fx.destRoot, `.backup-${backupId}.pending.json`);

    // Swap stage dir with identical-byte copy (different inode/birthtime)
    fs.renameSync(stageDir, heldDir);
    fs.cpSync(heldDir, stageDir, { recursive: true });
    const heldBefore = listFilesRecursive(heldDir);
    const stageBefore = listFilesRecursive(stageDir);

    await assert.rejects(
      () =>
        recoverBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk11-op",
          destinationRoot: fx.destRoot,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    assert.equal(fs.existsSync(finalDir), false);
    assert.deepEqual(listFilesRecursive(stageDir), stageBefore);
    assert.deepEqual(listFilesRecursive(heldDir), heldBefore);

    // Restore original held stage, then strip destinationIdentity from pending -> legacy missing-identity rejected
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.renameSync(heldDir, stageDir);
    const pendingDoc = JSON.parse(fs.readFileSync(pendingFile, "utf8")) as Record<string, unknown>;
    delete pendingDoc.destinationIdentity;
    fs.writeFileSync(pendingFile, JSON.stringify(pendingDoc, null, 2));
    await assert.rejects(
      () =>
        recoverBackup(fx.store, {
          projectId: fx.store.projectId,
          operationId: "bk11-op",
          destinationRoot: fx.destRoot,
        }),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    assert.equal(fs.existsSync(finalDir), false);
  } finally {
    fx.cleanup();
  }
});

test("BK12 (S03A-F04): createBackup and recoverBackup disclose repeated hashing costs and per-invocation recovery scope", async () => {
  const fx = await setupRichWorkspace("bk12-cost-");
  try {
    const createRes = await createBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk12-create",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    });
    const m1 = JSON.parse(fs.readFileSync(createRes.manifestPath, "utf8")) as {
      counts: { payloadBytes: number };
      cost: {
        copiedBytes: number;
        hashedBytes: number;
        scannedFiles: number;
        elapsedMs: number;
        historicalScans: number;
        wholeObjectStoreScans: number;
        scope?: string;
        elapsedMsScope?: string;
      };
    };
    assert.equal(m1.cost.historicalScans, 0);
    assert.equal(m1.cost.wholeObjectStoreScans, 0);
    assert.ok(typeof m1.cost.scope === "string" && m1.cost.scope.length > 0);
    assert.ok(typeof m1.cost.elapsedMsScope === "string" && m1.cost.elapsedMsScope.length > 0);
    assert.ok(m1.cost.copiedBytes > m1.counts.payloadBytes);
    assert.ok(m1.cost.hashedBytes > m1.cost.copiedBytes);

    // Crash at db_snapshot (pre-crash copiedBytes includes metadata + db), then recover from scratch
    const recReq = {
      projectId: fx.store.projectId,
      operationId: "bk12-recover",
      destinationRoot: fx.destRoot,
      includeProjectPaths: ["src"],
    };
    const crash = spawnBackupCrashChild(fx.root, recReq, "db_snapshot");
    assert.equal(crash.status, 73, crash.stdout + crash.stderr);
    const recRes = await recoverBackup(fx.store, {
      projectId: fx.store.projectId,
      operationId: "bk12-recover",
      destinationRoot: fx.destRoot,
    });
    const m2 = JSON.parse(fs.readFileSync(recRes.manifestPath, "utf8")) as typeof m1;
    assert.equal(m2.cost.historicalScans, 0);
    assert.equal(m2.cost.wholeObjectStoreScans, 0);
    assert.ok(typeof m2.cost.scope === "string" && m2.cost.scope.length > 0);
    assert.equal(m2.cost.copiedBytes, m2.counts.payloadBytes);
    assert.ok(m2.cost.hashedBytes > m2.counts.payloadBytes);
  } finally {
    fx.cleanup();
  }
});

function expectedBackupId(projectId: string, operationId: string): string {
  return createHash("sha256").update(Buffer.from(`${projectId}\0${operationId}`, "utf8")).digest("hex");
}

test("BK13 (S03A-F03 / FIN01): pending tampering at manifest_written and published fails closed on create and recover", async () => {
  const fx = await setupRichWorkspace("bk13-fin01-");
  try {
    const tamperFields = ["schemaVersion", "sourceRoot", "projectId", "operationId", "includeProjectPaths"] as const;
    for (const field of tamperFields) {
      // 1. createBackup tampered at onStage('manifest_written') -> fails IDENTITY_MISMATCH, does not publish
      const cOp = `bk13-c-mw-${field}`;
      const cId = expectedBackupId(fx.store.projectId, cOp);
      const cPendingPath = join(fx.destRoot, `.backup-${cId}.pending.json`);
      const cFinalPath = join(fx.destRoot, `backup-${cId}`);
      await assert.rejects(
        () =>
          createBackup(
            fx.store,
            {
              projectId: fx.store.projectId,
              operationId: cOp,
              destinationRoot: fx.destRoot,
              includeProjectPaths: ["src"],
            },
            {
              onStage(stage) {
                if (stage === "manifest_written") {
                  const p = JSON.parse(fs.readFileSync(cPendingPath, "utf8")) as Record<string, unknown>;
                  p[field] = field === "schemaVersion" ? 999 : field === "includeProjectPaths" ? ["docs"] : `tampered-${field}`;
                  fs.writeFileSync(cPendingPath, JSON.stringify(p, null, 2));
                }
              },
            },
          ),
        (err) => assertCode(err, "IDENTITY_MISMATCH"),
      );
      assert.equal(fs.existsSync(cFinalPath), false);
      assert.equal(fs.existsSync(cPendingPath), true);

      // 2. Crash before publish, then recoverBackup tampered at onStage('manifest_written') -> fails IDENTITY_MISMATCH
      const rOp = `bk13-r-mw-${field}`;
      const rId = expectedBackupId(fx.store.projectId, rOp);
      const rPendingPath = join(fx.destRoot, `.backup-${rId}.pending.json`);
      const rFinalPath = join(fx.destRoot, `backup-${rId}`);
      const crash = spawnBackupCrashChild(
        fx.root,
        {
          projectId: fx.store.projectId,
          operationId: rOp,
          destinationRoot: fx.destRoot,
          includeProjectPaths: ["src"],
        },
        "payload_copied",
      );
      assert.equal(crash.status, 73, crash.stdout + crash.stderr);
      await assert.rejects(
        () =>
          recoverBackup(
            fx.store,
            {
              projectId: fx.store.projectId,
              operationId: rOp,
              destinationRoot: fx.destRoot,
            },
            {
              onStage(stage) {
                if (stage === "manifest_written") {
                  const p = JSON.parse(fs.readFileSync(rPendingPath, "utf8")) as Record<string, unknown>;
                  p[field] = field === "schemaVersion" ? 999 : field === "includeProjectPaths" ? ["docs"] : `tampered-${field}`;
                  fs.writeFileSync(rPendingPath, JSON.stringify(p, null, 2));
                }
              },
            },
          ),
        (err) => assertCode(err, "IDENTITY_MISMATCH"),
      );
      assert.equal(fs.existsSync(rFinalPath), false);
      assert.equal(fs.existsSync(rPendingPath), true);
    }

    // 3. Tampering pending during onStage('published') keeps final intact and leaves tampered pending untouched
    const pubCreateOp = "bk13-pub-create";
    const pubCreateId = expectedBackupId(fx.store.projectId, pubCreateOp);
    const pubCreatePending = join(fx.destRoot, `.backup-${pubCreateId}.pending.json`);
    const pubCreateFinal = join(fx.destRoot, `backup-${pubCreateId}`);
    let tamperedRawCreate = "";
    await assert.rejects(
      () =>
        createBackup(
          fx.store,
          {
            projectId: fx.store.projectId,
            operationId: pubCreateOp,
            destinationRoot: fx.destRoot,
            includeProjectPaths: ["src"],
          },
          {
            onStage(stage) {
              if (stage === "published") {
                const p = JSON.parse(fs.readFileSync(pubCreatePending, "utf8")) as Record<string, unknown>;
                p.schemaVersion = 999;
                tamperedRawCreate = JSON.stringify(p, null, 2);
                fs.writeFileSync(pubCreatePending, tamperedRawCreate);
              }
            },
          },
        ),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    assert.equal(fs.existsSync(pubCreateFinal), true);
    assert.equal(fs.existsSync(pubCreatePending), true);
    assert.equal(fs.readFileSync(pubCreatePending, "utf8"), tamperedRawCreate);

    const pubRecOp = "bk13-pub-recover";
    const pubRecId = expectedBackupId(fx.store.projectId, pubRecOp);
    const pubRecPending = join(fx.destRoot, `.backup-${pubRecId}.pending.json`);
    const pubRecFinal = join(fx.destRoot, `backup-${pubRecId}`);
    const crashPub = spawnBackupCrashChild(
      fx.root,
      {
        projectId: fx.store.projectId,
        operationId: pubRecOp,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      "manifest_written",
    );
    assert.equal(crashPub.status, 73, crashPub.stdout + crashPub.stderr);
    let tamperedRawRec = "";
    await assert.rejects(
      () =>
        recoverBackup(
          fx.store,
          {
            projectId: fx.store.projectId,
            operationId: pubRecOp,
            destinationRoot: fx.destRoot,
          },
          {
            onStage(stage) {
              if (stage === "published") {
                const p = JSON.parse(fs.readFileSync(pubRecPending, "utf8")) as Record<string, unknown>;
                p.schemaVersion = 999;
                tamperedRawRec = JSON.stringify(p, null, 2);
                fs.writeFileSync(pubRecPending, tamperedRawRec);
              }
            },
          },
        ),
      (err) => assertCode(err, "IDENTITY_MISMATCH"),
    );
    assert.equal(fs.existsSync(pubRecFinal), true);
    assert.equal(fs.existsSync(pubRecPending), true);
    assert.equal(fs.readFileSync(pubRecPending, "utf8"), tamperedRawRec);
  } finally {
    fx.cleanup();
  }
});

test("BK14 (S03A-F04 / FIN02): onCost validation, error propagation, manifest sealing scope, and post-seal scan accounting", async () => {
  const fx = await setupRichWorkspace("bk14-fin02-");
  try {
    // Invalid onCost rejected BEFORE any side effects
    const badOp = "bk14-bad-oncost";
    const badId = expectedBackupId(fx.store.projectId, badOp);
    await assert.rejects(
      () =>
        createBackup(
          fx.store,
          {
            projectId: fx.store.projectId,
            operationId: badOp,
            destinationRoot: fx.destRoot,
            includeProjectPaths: ["src"],
          },
          { onCost: 42 as unknown as (r: BackupCostReceipt) => void },
        ),
      (err) => assertCode(err, "INVALID_INPUT"),
    );
    assert.equal(fs.existsSync(join(fx.destRoot, `backup-${badId}`)), false);
    assert.equal(fs.existsSync(join(fx.destRoot, `.backup-${badId}.pending.json`)), false);
    assert.equal(fs.existsSync(join(fx.destRoot, `.backup-${badId}.stage`)), false);

    // Valid onCost receives complete current-invocation receipt, distinct from manifest.cost.scope
    const receipts: BackupCostReceipt[] = [];
    const res = await createBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: "bk14-create-cost",
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      {
        onCost(receipt) {
          receipts.push(receipt);
        },
      },
    );
    assert.equal(receipts.length, 1);
    const c = receipts[0];
    assert.equal(c.scope, "current-invocation");
    assert.equal(c.operation, "create");
    assert.equal(c.projectId, fx.store.projectId);
    assert.equal(c.operationId, "bk14-create-cost");
    assert.equal(c.backupId, res.backupId);
    assert.equal(c.historicalScans, 0);
    assert.equal(c.wholeObjectStoreScans, 0);

    const manifestDoc = JSON.parse(fs.readFileSync(res.manifestPath, "utf8")) as {
      cost: { scannedFiles: number; scope: string; elapsedMsScope: string };
    };
    assert.equal(manifestDoc.cost.scope, "manifest-sealing-invocation");
    assert.equal(manifestDoc.cost.elapsedMsScope, "invocation-entry-to-manifest-seal");
    // Post-manifest pre-publish Buffer.equals content checks increment c.scannedFiles beyond manifest-seal count
    assert.ok(c.scannedFiles > manifestDoc.cost.scannedFiles);

    // onCost throwing propagates unmodified without deleting backup
    const throwOp = "bk14-throw-oncost";
    await assert.rejects(
      () =>
        createBackup(
          fx.store,
          {
            projectId: fx.store.projectId,
            operationId: throwOp,
            destinationRoot: fx.destRoot,
            includeProjectPaths: ["src"],
          },
          {
            onCost() {
              throw new Error("boom-from-onCost");
            },
          },
        ),
      /boom-from-onCost/,
    );
    const throwFinal = join(fx.destRoot, `backup-${expectedBackupId(fx.store.projectId, throwOp)}`);
    assert.equal(fs.existsSync(throwFinal), true);
    assert.equal(
      verifyBackup({
        backupPath: throwFinal,
        expectedProjectId: fx.store.projectId,
        expectedManifestHash: sha256File(join(throwFinal, "manifest.json")),
      }).status,
      "complete",
    );

    // pending_claimed recovery (simulated dead pre-snapshot crash) & payload_copied recovery both emit operation: "recover"
    const claimedOp = "bk14-pending-claimed";
    const claimedId = expectedBackupId(fx.store.projectId, claimedOp);
    const crashClaimed = spawnBackupCrashChild(
      fx.root,
      {
        projectId: fx.store.projectId,
        operationId: claimedOp,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      "db_snapshot",
    );
    assert.equal(crashClaimed.status, 73, crashClaimed.stdout + crashClaimed.stderr);
    const claimedPendingPath = join(fx.destRoot, `.backup-${claimedId}.pending.json`);
    const claimedDoc = JSON.parse(fs.readFileSync(claimedPendingPath, "utf8")) as Record<string, unknown>;
    claimedDoc.stage = "pending_claimed";
    claimedDoc.stageIdentity = null;
    claimedDoc.snapshotNonMessageHash = null;
    claimedDoc.sourceStateHash = null;
    claimedDoc.database = null;
    claimedDoc.metadata = null;
    claimedDoc.files = [];
    claimedDoc.directories = [];
    claimedDoc.counts = null;
    claimedDoc.manifestHash = null;
    fs.writeFileSync(claimedPendingPath, JSON.stringify(claimedDoc, null, 2));
    fs.rmSync(join(fx.destRoot, `.backup-${claimedId}.stage`), { recursive: true, force: true });

    const recReceipts: BackupCostReceipt[] = [];
    await recoverBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: claimedOp,
        destinationRoot: fx.destRoot,
      },
      { onCost: (r) => recReceipts.push(r) },
    );
    assert.equal(recReceipts.length, 1);
    assert.equal(recReceipts[0].operation, "recover");
    assert.equal(recReceipts[0].scope, "current-invocation");
    assert.ok(recReceipts[0].copiedBytes > 0);

    const payloadOp = "bk14-payload-copied";
    const crashPayload = spawnBackupCrashChild(
      fx.root,
      {
        projectId: fx.store.projectId,
        operationId: payloadOp,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      "payload_copied",
    );
    assert.equal(crashPayload.status, 73, crashPayload.stdout + crashPayload.stderr);
    const payloadReceipts: BackupCostReceipt[] = [];
    await recoverBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: payloadOp,
        destinationRoot: fx.destRoot,
      },
      { onCost: (r) => payloadReceipts.push(r) },
    );
    assert.equal(payloadReceipts.length, 1);
    assert.equal(payloadReceipts[0].operation, "recover");
    assert.equal(payloadReceipts[0].scope, "current-invocation");
    assert.equal(payloadReceipts[0].copiedBytes, 0);
    assert.ok(payloadReceipts[0].scannedFiles > 0);
    assert.ok(payloadReceipts[0].hashedBytes > 0);
  } finally {
    fx.cleanup();
  }
});

test("BK15 (S03A-F04 / FIN03): late manifest_written/published recovery and idempotent calls emit 0 copiedBytes without rewriting manifest", async () => {
  const fx = await setupRichWorkspace("bk15-fin03-");
  try {
    // 1. manifest_written crash recovery -> copiedBytes = 0, manifest.json bytes unchanged, scannedFiles > 0, hashedBytes > 0
    const mwOp = "bk15-mw";
    const mwId = expectedBackupId(fx.store.projectId, mwOp);
    const crashMw = spawnBackupCrashChild(
      fx.root,
      {
        projectId: fx.store.projectId,
        operationId: mwOp,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      "manifest_written",
    );
    assert.equal(crashMw.status, 73, crashMw.stdout + crashMw.stderr);
    const preManifestBytes = fs.readFileSync(join(fx.destRoot, `.backup-${mwId}.stage`, "manifest.json"));
    const mwReceipts: BackupCostReceipt[] = [];
    const mwRes = await recoverBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: mwOp,
        destinationRoot: fx.destRoot,
      },
      { onCost: (r) => mwReceipts.push(r) },
    );
    assert.equal(mwReceipts.length, 1);
    assert.equal(mwReceipts[0].operation, "recover");
    assert.equal(mwReceipts[0].copiedBytes, 0);
    assert.ok(mwReceipts[0].scannedFiles > 0);
    assert.ok(mwReceipts[0].hashedBytes > 0);
    assert.equal(Buffer.compare(fs.readFileSync(mwRes.manifestPath), preManifestBytes), 0);

    // 2. published crash recovery -> copiedBytes = 0, manifest unchanged
    const pubOp = "bk15-pub";
    const crashPub = spawnBackupCrashChild(
      fx.root,
      {
        projectId: fx.store.projectId,
        operationId: pubOp,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      "published",
    );
    assert.equal(crashPub.status, 73, crashPub.stdout + crashPub.stderr);
    const pubReceipts: BackupCostReceipt[] = [];
    await recoverBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: pubOp,
        destinationRoot: fx.destRoot,
      },
      { onCost: (r) => pubReceipts.push(r) },
    );
    assert.equal(pubReceipts.length, 1);
    assert.equal(pubReceipts[0].operation, "recover");
    assert.equal(pubReceipts[0].copiedBytes, 0);
    assert.ok(pubReceipts[0].scannedFiles > 0);
    assert.ok(pubReceipts[0].hashedBytes > 0);

    // 3. Idempotent createBackup and idempotent recoverBackup on already completed backup
    const idemCreateReceipts: BackupCostReceipt[] = [];
    await createBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: mwOp,
        destinationRoot: fx.destRoot,
        includeProjectPaths: ["src"],
      },
      { onCost: (r) => idemCreateReceipts.push(r) },
    );
    assert.equal(idemCreateReceipts.length, 1);
    assert.equal(idemCreateReceipts[0].operation, "create");
    assert.equal(idemCreateReceipts[0].copiedBytes, 0);
    assert.ok(idemCreateReceipts[0].scannedFiles > 0);
    assert.ok(idemCreateReceipts[0].hashedBytes > 0);
    assert.equal(Buffer.compare(fs.readFileSync(mwRes.manifestPath), preManifestBytes), 0);

    const idemRecoverReceipts: BackupCostReceipt[] = [];
    await recoverBackup(
      fx.store,
      {
        projectId: fx.store.projectId,
        operationId: mwOp,
        destinationRoot: fx.destRoot,
      },
      { onCost: (r) => idemRecoverReceipts.push(r) },
    );
    assert.equal(idemRecoverReceipts.length, 1);
    assert.equal(idemRecoverReceipts[0].operation, "recover");
    assert.equal(idemRecoverReceipts[0].copiedBytes, 0);
    assert.ok(idemRecoverReceipts[0].scannedFiles > 0);
    assert.ok(idemRecoverReceipts[0].hashedBytes > 0);
    assert.equal(Buffer.compare(fs.readFileSync(mwRes.manifestPath), preManifestBytes), 0);
  } finally {
    fx.cleanup();
  }
});

test("D02-F04: createBackup and verifyBackup enforce cleanup-result provenance and allow newer legal summaries", async () => {
  const base = makeTempDir("bk-f04-");
  const projRoot = join(base, "proj");
  const destRoot = join(base, "backups");
  fs.mkdirSync(join(projRoot, "src"), { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(projRoot, "src", "main.ts"), "export const ok = 1;\n", "utf8");
  const store = WorkspaceStore.initialize(projRoot, "Cleanup Backup Bind Test", [
    { name: "Impl", kind: "implementation" },
  ]);
  try {
    const task = draftTask(store, "Cleanup Task", "req-bk-t1");
    const round = draftRound(store, task.id, "Round 1", "req-bk-r1");
    const summaryStore = new RoundSummaryStore(store);
    summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "sum-init-1",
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

    const outDir = join(store.dataPath, "runtime", "old-run");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(join(outDir, "tmp.txt"), "temp", "utf8");
    const resStore = new ResourceStore(store);
    const rec = resStore.register({
      projectId: store.projectId,
      operationId: "reg-bk-1",
      kind: "temporary",
      path: ".personal-agent/runtime/old-run",
      producerId: "tmp-bk-1",
      taskId: task.id,
      roundId: round.id,
      consumer: {
        consumerId: "c-bk-1",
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
            releasableConsumerIds: ["c-bk-1"],
          };
        },
      },
    });
    await mgr.release({
      projectId: store.projectId,
      operationId: "rel-bk-1",
      resourceId: rec.resourceId,
      consumerId: "c-bk-1",
      expectedLifecycleVersion: 1,
    });
    const plan = await mgr.plan({
      projectId: store.projectId,
      operationId: "cln-bk-1",
      resourceIds: [rec.resourceId],
    });
    const exec = await mgr.execute({
      projectId: store.projectId,
      operationId: plan.operationId,
      planId: plan.planId,
      expectedPlanHash: plan.planHash,
      confirmed: true,
    });
    assert.equal(exec.status, "cleaned");

    const cleanBk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-clean-ok",
      destinationRoot: destRoot,
      includeProjectPaths: ["src"],
    });
    const cleanVer = verifyBackup({
      backupPath: cleanBk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: cleanBk.manifestHash,
    });
    assert.equal(cleanVer.verified, true);

    // Legal summary version advancement after cleanup remains compatible
    summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "sum-post-cleanup-v3",
      expectedVersion: 2,
      summary: {
        result: "verified",
        changes: "Post cleanup legal v3",
        validation: "Pass",
        importantDefects: "None",
        remaining: "None",
        limitations: "None",
      },
    });
    const v3Bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-clean-v3",
      destinationRoot: destRoot,
      includeProjectPaths: ["src"],
    });
    assert.equal(
      verifyBackup({
        backupPath: v3Bk.backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: v3Bk.manifestHash,
      }).verified,
      true,
    );

    const key = `__pa_internal__:cleanup:result:${plan.operationId}`;
    const origRow = store.db.prepare("SELECT fingerprint, result FROM requests WHERE key = ?").get(key) as {
      fingerprint: string;
      result: string;
    };
    const origObj = JSON.parse(origRow.result) as Record<string, unknown>;

    const corruptVariants: Array<[string, Record<string, unknown>]> = [
      ["projectId", { ...origObj, projectId: "wrong-proj" }],
      [
        "roundId",
        {
          ...origObj,
          summaryBindings: [
            { ...(origObj.summaryBindings as Array<Record<string, unknown>>)[0], roundId: "wrong-round" },
          ],
        },
      ],
      ["planHash", { ...origObj, planHash: `${"f".repeat(64)}` }],
      [
        "summaryHash",
        {
          ...origObj,
          summaryBindings: [
            { ...(origObj.summaryBindings as Array<Record<string, unknown>>)[0], contentHash: "e".repeat(64) },
          ],
        },
      ],
      ["type", { ...origObj, type: "forged" }],
    ];

    for (const [label, corrupted] of corruptVariants) {
      store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(JSON.stringify(corrupted), key);
      await assert.rejects(
        () =>
          createBackup(store, {
            projectId: store.projectId,
            operationId: `bk-bad-${label}`,
            destinationRoot: destRoot,
            includeProjectPaths: ["src"],
          }),
        (err: unknown) => err instanceof WorkspaceBackupError && err.code === "IDENTITY_MISMATCH",
      );
    }
    store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(origRow.result, key);
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("workspace backup enforces queue quiescence, accepts queued/acknowledged states, and verifies canonical queue integrity", async () => {
  const base = makeTempDir("bk-queue-");
  const wsDir = join(base, "ws");
  const destRoot = join(base, "backups");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  const store = WorkspaceStore.initialize(wsDir, "Backup Queue");
  const task = draftTask(store, "BK Queue Task");
  const round = draftRound(store, task.id, "round-001");
  const queue = new RunQueue(store);
  try {
    const job = queue.submit({
      taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", backendVersion: "1", requestId: "bk-q-1",
    });
    const bkQueued = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-queue-ok",
      destinationRoot: destRoot,
      includeProjectPaths: [],
    });
    assert.equal(verifyBackup({
      backupPath: bkQueued.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bkQueued.manifestHash,
    }).verified, true);
    assert.equal(queue.get(job.id).state, "queued");

    // Simulate active/unknown queue states blocking backup unless explicitly acknowledged
    store.db.prepare("UPDATE run_queue_jobs SET state = 'running', attempt = 1, owner_token = 'tok' WHERE id = ?").run(job.id);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId, operationId: "bk-queue-running", destinationRoot: destRoot, includeProjectPaths: [],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "RESOURCE_BUSY",
    );

    store.db.prepare(
      "UPDATE run_queue_jobs SET state = 'interrupted_unknown', unknown_live_cleared = 1 WHERE id = ?",
    ).run(job.id);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId, operationId: "bk-queue-unk-unack", destinationRoot: destRoot, includeProjectPaths: [],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "RESOURCE_BUSY",
    );

    queue.acknowledgeUnknown(job.id, { requestId: "bk-ack-1", allowNewExecution: true });
    const bkAck = await createBackup(store, {
      projectId: store.projectId, operationId: "bk-queue-unk-ack", destinationRoot: destRoot, includeProjectPaths: [],
    });
    assert.equal(bkAck.status, "complete");

    // Corrupt queue linkage -> IDENTITY_MISMATCH
    store.db.prepare("UPDATE run_queue_jobs SET run_id = 'forged-run-id' WHERE id = ?").run(job.id);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId, operationId: "bk-queue-corrupt", destinationRoot: destRoot, includeProjectPaths: [],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "IDENTITY_MISMATCH",
    );
  } finally {
    await queue.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("rejects backup on uncleared acknowledged interrupted_unknown and tampered queue command bindings", async () => {
  const base = makeTempDir("pa-bk-qbind-");
  const wsDir = join(base, "ws");
  const destRoot = join(base, "backups");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });

  const store = WorkspaceStore.initialize(wsDir, "Backup Queue Bindings");
  const task = draftTask(store, "Task");
  const round = draftRound(store, task.id, "round-001");
  const queue = new RunQueue(store);
  try {
    const job = queue.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "bk-bind-1",
    });
    await queue.startNext();
    const deadline = Date.now() + 8000;
    while (queue.get(job.id).state !== "succeeded" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const done = queue.get(job.id);
    assert.equal(done.state, "succeeded");

    const okBk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-bind-ok",
      destinationRoot: destRoot,
      includeProjectPaths: [],
    });
    assert.equal(
      verifyBackup({
        backupPath: okBk.backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: okBk.manifestHash,
      }).verified,
      true,
    );

    // Tamper command.json argv in live workspace -> createBackup rejects with IDENTITY_MISMATCH
    const cmdPath = join(store.dataPath, "runs", done.runId!, "command.json");
    const origCmdText = fs.readFileSync(cmdPath, "utf8");
    const tamperedCmd = JSON.parse(origCmdText) as Record<string, unknown>;
    tamperedCmd.argv = ["tampered-exe"];
    fs.writeFileSync(cmdPath, JSON.stringify(tamperedCmd, null, 2));
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-bind-tamper",
        destinationRoot: destRoot,
        includeProjectPaths: [],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "IDENTITY_MISMATCH",
    );
    fs.writeFileSync(cmdPath, origCmdText);

    // Acknowledged interrupted_unknown with unknown_live_cleared = 0 must block backup
    store.db.prepare(
      "UPDATE run_queue_jobs SET state = 'interrupted_unknown', unknown_live_cleared = 0, acknowledged_request_id = 'ack-uncleared' WHERE id = ?",
    ).run(job.id);
    store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(done.runId!);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-bind-uncleared",
        destinationRoot: destRoot,
        includeProjectPaths: [],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "RESOURCE_BUSY",
    );
  } finally {
    await queue.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("backs up agent_* extension tables, blocks on pending approval, and rejects incomplete agent schema or tampered agent_requests", async () => {
  const base = makeTempDir("pa-bk-agent-");
  const wsDir = join(base, "ws");
  const destRoot = join(base, "backups");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(wsDir, "file.txt"), "seed\n", "utf8");

  const store = WorkspaceStore.initialize(wsDir, "Backup Agent Tables", [
    { name: "Coder", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
  ]);
  const role = store.listRoles().find((r) => r.agentConfig === CODEX_BACKEND_ID)!;
  const task = draftTask(store, "Agent Backup Task");
  const round = draftRound(store, task.id, "round-001");
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["file.txt"],
    exclusions: [],
    operationId: "bk-agent-cand-1",
  });
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const codex = createCodexBackend(store, {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "gpt-5.3-codex",
    appServerArgs: [fixture, "approval-command"],
    versionArgs: [fixture, "--version", "approval-command"],
    requestTimeoutMs: 5_000,
    turnTimeoutMs: 15_000,
  });
  const queue = new RunQueue(store, { backends: [codex] });
  const provider = new ProviderStore(store);

  try {
    const { request: ar } = await provider.createAgentRequest({
      requestId: "bk-ar-1",
      taskId: task.id,
      roundId: round.id,
      roleId: role.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "Backup with approval",
      model: "gpt-5.3-codex",
    });
    const job = queue.submit({
      taskId: task.id,
      roundId: round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "bk-qj-1",
      agentRequestId: ar.id,
    });
    await queue.startNext();

    for (let i = 0; i < 100 && provider.listApprovals("pending").length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(provider.listApprovals("pending").length, 1);

    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-agent-pending",
        destinationRoot: destRoot,
        includeProjectPaths: ["file.txt"],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "RESOURCE_BUSY",
    );

    const pending = provider.listApprovals("pending")[0];
    const dec = provider.recordApprovalDecision(pending.id, {
      requestId: "bk-dec-1",
      threadId: pending.threadId,
      turnId: pending.turnId,
      attempt: pending.attempt,
      decision: "accept",
    });
    await codex.submitApprovalDecision(dec.approval);
    for (let i = 0; i < 120 && queue.get(job.id).state !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(queue.get(job.id).state, "succeeded");

    const okBk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-agent-ok",
      destinationRoot: destRoot,
      includeProjectPaths: ["file.txt"],
    });
    assert.equal(
      verifyBackup({
        backupPath: okBk.backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: okBk.manifestHash,
      }).verified,
      true,
    );

    // F04: add another valid role in same project and verify tampering agent_approvals.role_id to that role is rejected
    const otherRole = store.addRole({ name: "Reviewer", kind: "review", agentConfig: CODEX_BACKEND_ID });
    store.db.prepare("UPDATE agent_approvals SET role_id = ? WHERE id = ?").run(otherRole.id, pending.id);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-agent-wrong-role",
        destinationRoot: destRoot,
        includeProjectPaths: ["file.txt"],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "IDENTITY_MISMATCH",
    );
    store.db.prepare("UPDATE agent_approvals SET role_id = ? WHERE id = ?").run(role.id, pending.id);

    // Tamper agent_requests prompt in SQLite -> input_hash mismatch rejected cleanly
    store.db.prepare("UPDATE agent_requests SET prompt = 'Tampered prompt' WHERE id = ?").run(ar.id);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-agent-tamper",
        destinationRoot: destRoot,
        includeProjectPaths: ["file.txt"],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "IDENTITY_MISMATCH",
    );
  } finally {
    await queue.close();
    await codex.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("backs up P3 collaboration tables, blocks on running/review_pending, and rejects tampered fingerprint", async () => {
  const { CollaborationStore } = await import("../../packages/collaboration/collaboration-store.ts");
  const { createKnowledge, confirmKnowledge, buildOrReuseContextSnapshot } = await import("../../packages/memory/context.ts");
  const base = makeTempDir("pa-bk-collab-");
  const projectRoot = join(base, "proj");
  const destRoot = join(base, "backups");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.writeFileSync(join(projectRoot, "app.ts"), "export const x = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(projectRoot, "Collab Backup", [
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
      requestId: "bk-cfg-1",
      implementationRoleId: impl.id,
      reviewRoleId: review.id,
      discussionRoleId: null,
    });
    const task = store.createDraftTask("P3 backup task", "bk-t-1");
    const round = store.createDraftRound(task.id, "round-1", "bk-r-1");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["app.ts"],
      exclusions: [],
      operationId: "bk-cand-1",
    });
    const msg = store.sendMessage({
      roleId: impl.id,
      author: "user",
      body: "Plan message",
      mentions: [impl.id, review.id],
      requestId: "bk-msg-1",
    });
    const disc = await collab.createDiscussion({
      requestId: "bk-disc-1",
      messageId: msg.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      participantRoleIds: [impl.id, review.id],
      maxTurns: 2,
    });
    const appHash = sha256File(join(projectRoot, "app.ts"));
    const plan = await collab.createPlan({
      requestId: "bk-plan-1",
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      title: "Plan A",
      body: "Body A",
      paths: [{ path: "app.ts", operation: "modify" }],
      inputs: [{ path: "app.ts", hash: appHash }],
      acceptance: [{ id: "A1", assertion: "Verify A" }],
    });
    const kn = createKnowledge(store, {
      text: "Confirmed knowledge",
      sourceRefs: [{ kind: "message", id: msg.id, version: 1 }],
      requestId: "bk-kn-1",
    });
    confirmKnowledge(store, kn.id, { expectedVersion: 1, requestId: "bk-kn-confirm-1" });
    buildOrReuseContextSnapshot(store, { roleId: impl.id, taskId: task.id, roundId: round.id });

    store.db.prepare("UPDATE collaboration_discussions SET state = 'running' WHERE id = ?").run(disc.id);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-collab-running",
        destinationRoot: destRoot,
        includeProjectPaths: ["app.ts"],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "RESOURCE_BUSY",
    );
    store.db.prepare("UPDATE collaboration_discussions SET state = 'prepared' WHERE id = ?").run(disc.id);

    store.db.prepare("UPDATE collaboration_plans SET state = 'review_pending' WHERE plan_id = ?").run(plan.planId);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-collab-review",
        destinationRoot: destRoot,
        includeProjectPaths: ["app.ts"],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "RESOURCE_BUSY",
    );
    store.db.prepare("UPDATE collaboration_plans SET state = 'draft' WHERE plan_id = ?").run(plan.planId);

    const okBk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-collab-ok",
      destinationRoot: destRoot,
      includeProjectPaths: ["app.ts"],
    });
    assert.equal(
      verifyBackup({
        backupPath: okBk.backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: okBk.manifestHash,
      }).verified,
      true,
    );

    store.db.prepare("UPDATE collaboration_plans SET fingerprint = ? WHERE plan_id = ?").run("0".repeat(64), plan.planId);
    await assert.rejects(
      () => createBackup(store, {
        projectId: store.projectId,
        operationId: "bk-collab-tamper",
        destinationRoot: destRoot,
        includeProjectPaths: ["app.ts"],
      }),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === "IDENTITY_MISMATCH",
    );
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

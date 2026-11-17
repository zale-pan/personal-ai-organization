import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { postMessage } from "../../packages/memory/messages.ts";
import {
  ResourceStore,
  type ConsumerInput,
  type RegisterResourceRequest,
} from "../../packages/memory/resource-store.ts";
import { inspectStorage, previewCleanup } from "../../packages/memory/storage-preview.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { acquireWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";

function makeWorkspaceRoot(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  fs.mkdirSync(resolve(configured), { recursive: true });
  return fs.mkdtempSync(join(resolve(configured), "storage-"));
}

function setupFixture() {
  const root = makeWorkspaceRoot();
  fs.mkdirSync(join(root, "src"), { recursive: true });
  fs.mkdirSync(join(root, "artifacts"), { recursive: true });
  fs.mkdirSync(join(root, "node_modules"), { recursive: true });
  fs.writeFileSync(join(root, "src", "main.ts"), "export const secretSource = 'keep-me';\n");
  fs.writeFileSync(join(root, "artifacts", "note.txt"), "artifact");
  fs.writeFileSync(join(root, "node_modules", "pkg.js"), "module.exports = 1;\n");

  const store = WorkspaceStore.initialize(root, "Storage Test Workspace", [
    { name: "Steward", kind: "review" },
  ]);
  const roleId = store.listRoles()[0]!.id;
  const task = draftTask(store, "P1-T02 synthetic task", "task-init");
  const round = draftRound(store, task.id, "round-001", "round-init");
  postMessage(store, {
    roleId,
    author: "Tester",
    body: "seed message with attachment",
    audience: [roleId],
    requestId: "msg-init",
    attachments: [{ name: "note.txt", mime: "text/plain", bytes: Buffer.from("keep") }],
  });

  return {
    root,
    store,
    task,
    round,
    cleanup() {
      try {
        store.close();
      } catch {
        /* already closed */
      }
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* scratch cleanup */
      }
    },
  };
}

function makeConsumer(
  taskId: string,
  roundId: string,
  consumerId = "consumer-a",
  reason = "active verification",
): ConsumerInput {
  return {
    consumerId,
    taskId,
    roundId,
    reason,
    releaseCondition: "verification finished",
    nextTrigger: "on review closure",
  };
}

function makeRegisterRequest(
  store: WorkspaceStore,
  taskId: string,
  roundId: string,
  overrides: Partial<RegisterResourceRequest> = {},
): RegisterResourceRequest {
  return {
    projectId: store.projectId,
    taskId,
    roundId,
    operationId: "reg-1",
    kind: "temporary",
    producerId: "synthetic-host",
    path: ".personal-agent/runtime/sample",
    consumer: makeConsumer(taskId, roundId),
    ...overrides,
  };
}

function materializeDir(root: string, relPath: string, files: Record<string, string> = { "data.txt": "abc" }): string {
  const dir = join(root, ...relPath.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(dir, ...name.split("/"));
    fs.mkdirSync(join(filePath, ".."), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
  return dir;
}

function assertErrorCode(fn: () => unknown, expectedCode: string): void {
  assert.throws(fn, (err: unknown) => (err as { code?: unknown })?.code === expectedCode);
}

function readSchema(store: WorkspaceStore) {
  return store.db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
}

test("constructor performs no filesystem scan and registration enforces idempotency, conflicts, and ownership", () => {
  const fx = setupFixture();
  try {
    const schemaBefore = readSchema(fx.store);
    const dir = materializeDir(fx.root, ".personal-agent/runtime/sample");

    // Constructor must not touch runtime dirs or DB rows
    const reqCountBefore = (fx.store.db.prepare("SELECT COUNT(*) AS c FROM requests").get() as { c: number }).c;
    const resources = new ResourceStore(fx.store);
    const reqCountAfterCtor = (fx.store.db.prepare("SELECT COUNT(*) AS c FROM requests").get() as { c: number }).c;
    assert.equal(reqCountAfterCtor, reqCountBefore);

    const req = makeRegisterRequest(fx.store, fx.task.id, fx.round.id);
    const created = resources.register(req);
    assert.equal((created as unknown as { then?: unknown }).then, undefined);
    assert.ok(created.resourceId);
    assert.equal(created.materialized, true);
    assert.equal(created.path, ".personal-agent/runtime/sample");
    assert.deepEqual(resources.register(req), created);
    assert.equal(resources.list().length, 1);

    // Same operationId + changed field -> REQUEST_CONFLICT
    assertErrorCode(
      () => resources.register({ ...req, path: ".personal-agent/runtime/other" }),
      "REQUEST_CONFLICT",
    );
    // Different operationId + same exact path -> REQUEST_CONFLICT
    assertErrorCode(
      () => resources.register({ ...req, operationId: "reg-dup-path" }),
      "REQUEST_CONFLICT",
    );

    // Ownership and schema input checks
    assertErrorCode(
      () => resources.register({ ...req, operationId: "bad-proj", projectId: "wrong-project" }),
      "IDENTITY_MISMATCH",
    );
    assertErrorCode(
      () => resources.register({ ...req, operationId: "bad-task", taskId: "missing-task" }),
      "IDENTITY_MISMATCH",
    );
    assertErrorCode(
      () => resources.register({ ...req, operationId: "bad-round", roundId: "missing-round" }),
      "IDENTITY_MISMATCH",
    );
    assertErrorCode(
      () =>
        resources.register({
          ...req,
          operationId: "bad-consumer-round",
          consumer: makeConsumer(fx.task.id, "wrong-round", "c-bad"),
        }),
      "IDENTITY_MISMATCH",
    );
    assertErrorCode(
      () =>
        resources.register({
          ...req,
          operationId: "bad-extra",
          force: true,
        } as unknown as RegisterResourceRequest),
      "INVALID_INPUT",
    );
    assertErrorCode(
      () =>
        resources.register({
          ...req,
          operationId: "bad-type",
          path: [] as unknown as string,
        }),
      "INVALID_INPUT",
    );
    assertErrorCode(() => resources.get("missing-resource"), "NOT_FOUND");
    assert.equal(fs.readFileSync(join(dir, "data.txt"), "utf8"), "abc");
    assert.deepEqual(readSchema(fx.store), schemaBefore);
  } finally {
    fx.cleanup();
  }
});

test("shared retain/release persists across reopen and recovers safely on multi-process contention", async () => {
  const fx = setupFixture();
  try {
    const dir = materializeDir(fx.root, ".personal-agent/runtime/shared");
    let resources = new ResourceStore(fx.store);
    const created = resources.register(
      makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
        path: ".personal-agent/runtime/shared",
      }),
    );

    // Same op idempotent retain + conflict on changed consumer metadata
    const retainB = {
      projectId: fx.store.projectId,
      resourceId: created.resourceId,
      operationId: "ret-b-1",
      consumer: makeConsumer(fx.task.id, fx.round.id, "consumer-b"),
    };
    resources.retain(retainB);
    resources.retain(retainB);
    assertErrorCode(
      () =>
        resources.retain({
          ...retainB,
          operationId: "ret-b-conflict",
          consumer: makeConsumer(fx.task.id, fx.round.id, "consumer-b", "different rationale"),
        }),
      "REQUEST_CONFLICT",
    );
    assertErrorCode(
      () =>
        resources.release({
          projectId: fx.store.projectId,
          resourceId: created.resourceId,
          operationId: "rel-missing",
          consumerId: "unknown-consumer",
        }),
      "NOT_FOUND",
    );

    // Release one consumer, reopen DB, verify second still pins resource
    resources.release({
      projectId: fx.store.projectId,
      resourceId: created.resourceId,
      operationId: "rel-a-1",
      consumerId: "consumer-a",
    });
    resources.release({
      projectId: fx.store.projectId,
      resourceId: created.resourceId,
      operationId: "rel-a-1",
      consumerId: "consumer-a",
    });

    fx.store.close();
    fx.store = WorkspaceStore.open(fx.root);
    resources = new ResourceStore(fx.store);

    let entry = previewCleanup(fx.store, { resourceIds: [created.resourceId] }).entries[0]!;
    assert.equal(entry.decision, "blocked");
    assert.ok(entry.reasons.includes("CONSUMERS_ACTIVE"));
    assert.equal(entry.canDelete, false);

    // Multi-process concurrent retain
    const runWorker = (consumerId: string) =>
      new Promise<{ ok: boolean; code?: string }>((resolveWorker, rejectWorker) => {
        const script = `
          const { WorkspaceStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/workspace/project-store.ts")).href)});
          const { ResourceStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/memory/resource-store.ts")).href)});
          const store = WorkspaceStore.open(${JSON.stringify(fx.root)});
          try {
            const r = new ResourceStore(store);
            r.retain(${JSON.stringify({
              projectId: fx.store.projectId,
              resourceId: created.resourceId,
              operationId: `worker-ret-${consumerId}`,
              consumer: makeConsumer(fx.task.id, fx.round.id, consumerId),
            })});
            console.log(JSON.stringify({ ok: true }));
          } catch (err) {
            console.log(JSON.stringify({ ok: false, code: err?.code ?? "UNKNOWN" }));
          } finally {
            store.close();
          }
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: process.env,
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", rejectWorker);
        child.on("close", (code) => {
          if (code !== 0) return rejectWorker(new Error(stderr || `exit ${code}`));
          resolveWorker(JSON.parse(stdout.trim()));
        });
      });

    const workerResults = await Promise.all([runWorker("proc-1"), runWorker("proc-2")]);
    for (const [idx, res] of workerResults.entries()) {
      const id = idx === 0 ? "proc-1" : "proc-2";
      if (!res.ok) assert.equal(res.code, "RESOURCE_BUSY");
      resources.retain({
        projectId: fx.store.projectId,
        resourceId: created.resourceId,
        operationId: `worker-ret-${id}`,
        consumer: makeConsumer(fx.task.id, fx.round.id, id),
      });
    }

    const activeIds = resources
      .get(created.resourceId)
      .consumers.filter((c) => c.state === "active")
      .map((c) => c.consumerId);
    assert.deepEqual(activeIds, ["consumer-b", "proc-1", "proc-2"]);

    for (const cid of activeIds) {
      resources.release({
        projectId: fx.store.projectId,
        resourceId: created.resourceId,
        operationId: `rel-final-${cid}`,
        consumerId: cid,
      });
    }
    entry = previewCleanup(fx.store, { resourceIds: [created.resourceId] }).entries[0]!;
    assert.equal(entry.decision, "needs_closure");
    assert.ok(entry.reasons.includes("CLOSURE_REQUIRED"));
    assert.ok(entry.reasons.includes("DELETE_AUTHORIZATION_REQUIRED"));
    assert.equal(entry.canDelete, false);
    assert.equal(fs.readFileSync(join(dir, "data.txt"), "utf8"), "abc");

    // Re-retain previously released consumer restores active
    const restored = resources.retain({
      ...retainB,
      operationId: "ret-b-rejoin",
    });
    assert.equal(
      restored.consumers.find((c) => c.consumerId === "consumer-b")?.state,
      "active",
    );
  } finally {
    fx.cleanup();
  }
});

test("candidate and Run integration registers atomically, handles recovery, and protects independently of consumer release", async () => {
  const fx = setupFixture();
  try {
    const resources = new ResourceStore(fx.store);
    const candReq = {
      projectId: fx.store.projectId,
      taskId: fx.task.id,
      roundId: fx.round.id,
      operationId: "cand-op-1",
      inputs: ["src/main.ts"],
      exclusions: [],
    };
    const candidate = await createCandidate(fx.store, candReq);
    // Retrying same candidate operationId must stay idempotent with 1 resource
    assert.equal((await createCandidate(fx.store, candReq)).candidateId, candidate.candidateId);
    assert.equal(resources.list().filter((x) => x.kind === "candidate").length, 1);

    const candRes = resources.list().find((x) => x.kind === "candidate" && x.producerId === candidate.candidateId)!;
    assert.equal(candRes.materialized, true);
    assert.equal(candRes.path, `.personal-agent/workspaces/${candidate.candidateId}`);

    const lease = await acquireWriteLease(fx.store, {
      candidateId: candidate.candidateId,
      ownerId: "steward",
      operationId: "lease-op-1",
    });
    let snap = inspectStorage(fx.store);
    let candEntry = snap.entries.find((x) => x.resourceId === candRes.resourceId)!;
    assert.ok(candEntry.reasons.includes("HELD_LEASE"));
    assert.ok(candEntry.reasons.includes("UNAPPLIED_CANDIDATE"));
    await releaseWriteLease(fx.store, lease);

    // Even if system consumer is released via library call, candidate remains protected
    resources.release({
      projectId: fx.store.projectId,
      resourceId: candRes.resourceId,
      operationId: "manual-rel-cand",
      consumerId: `candidate:${candidate.candidateId}`,
    });
    candEntry = inspectStorage(fx.store).entries.find((x) => x.resourceId === candRes.resourceId)!;
    assert.equal(candEntry.decision, "blocked");
    assert.ok(candEntry.reasons.includes("UNAPPLIED_CANDIDATE"));
    assert.equal(candEntry.canDelete, false);

    // Run creation is synchronous and atomic with resource registration
    const runs = new RunStore(fx.store);
    const run = runs.create({
      taskId: fx.task.id,
      roundId: fx.round.id,
      backend: "local-diagnostic",
      requestId: "run-op-1",
    });
    assert.equal((run as unknown as { then?: unknown }).then, undefined);
    // Retrying same requestId recovers/preserves exact runId and resourceId
    const retried = runs.create({
      taskId: fx.task.id,
      roundId: fx.round.id,
      backend: "local-diagnostic",
      requestId: "run-op-1",
    });
    assert.equal(retried.id, run.id);
    const runRes = resources.list().find((x) => x.kind === "run" && x.producerId === run.id)!;
    assert.equal(runRes.materialized, true);
    assert.equal(runRes.path, `.personal-agent/runs/${run.id}`);
    assert.ok(inspectStorage(fx.store).entries.find((x) => x.resourceId === runRes.resourceId)!.reasons.includes("ACTIVE_RUN"));

    // Terminal finish preserves run consumer pin
    runs.finish(run.id, "succeeded", 0, "done", 0, 0, false, null, null);
    assert.ok(resources.get(runRes.resourceId).consumers.some((c) => c.consumerId === `run:${run.id}` && c.state === "active"));

    // Simulate an older/interrupted run whose resource record or directory had not completed before retry
    const second = runs.create({
      taskId: fx.task.id,
      roundId: fx.round.id,
      backend: "local-diagnostic",
      requestId: "run-op-2",
    });
    runs.finish(second.id, "interrupted_unknown", null, "unknown", 0, 0, false, null, null);
    const unknownRes = resources.list().find((x) => x.kind === "run" && x.producerId === second.id)!;
    resources.release({
      projectId: fx.store.projectId,
      resourceId: unknownRes.resourceId,
      operationId: "manual-rel-unknown",
      consumerId: `run:${second.id}`,
    });
    const unknownEntry = inspectStorage(fx.store).entries.find((x) => x.resourceId === unknownRes.resourceId)!;
    assert.equal(unknownEntry.decision, "blocked");
    assert.ok(unknownEntry.reasons.includes("UNKNOWN_RUN"));
  } finally {
    fx.cleanup();
  }
});

test("enforces controlled path boundaries, overlap, case alias, junctions, and root identity tamper detection", () => {
  const fx = setupFixture();
  try {
    const resources = new ResourceStore(fx.store);
    const unsafePaths = [
      ".",
      "..",
      "src",
      ".personal-agent",
      ".personal-agent/state.sqlite",
      ".personal-agent/objects",
      ".personal-agent/runtime",
      "D:/outside",
      "../outside",
      ".personal-agent/runtime/a/../b",
      ".personal-agent/runtime/a.",
      ".personal-agent/runtime/a ",
      ".personal-agent/runtime/CON",
      ".personal-agent/runtime/a:b",
      ".personal-agent\\runtime\\b",
    ];
    for (const [idx, p] of unsafePaths.entries()) {
      assertErrorCode(
        () => resources.register(makeRegisterRequest(fx.store, fx.task.id, fx.round.id, { path: p, operationId: `unsafe-${idx}` })),
        "PATH_UNSAFE",
      );
    }

    // Valid temp resource (initially expected, not materialized)
    const exp = resources.register(
      makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
        path: ".personal-agent/runtime/expected-one",
        operationId: "reg-exp",
      }),
    );
    assert.equal(exp.materialized, false);
    assert.equal(inspectStorage(fx.store).entries[0]!.presence, "expected");
    assertErrorCode(() => resources.markMaterialized(exp.resourceId), "NOT_FOUND");

    // Overlap & case alias
    assertErrorCode(
      () =>
        resources.register(
          makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
            path: ".personal-agent/runtime/expected-one/child",
            operationId: "reg-overlap",
          }),
        ),
      "PATH_UNSAFE",
    );
    assertErrorCode(
      () =>
        resources.register(
          makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
            path: ".personal-agent/runtime/EXPECTED-ONE",
            operationId: "reg-alias",
          }),
        ),
      "PATH_UNSAFE",
    );

    // Junction root & nested junction inside materialized dir
    const outsideDir = join(fx.root, "outside-target");
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(join(outsideDir, "canary.txt"), "safe");
    fs.mkdirSync(join(fx.root, ".personal-agent", "runtime"), { recursive: true });
    fs.symlinkSync(outsideDir, join(fx.root, ".personal-agent", "runtime", "junc-root"), "junction");
    assertErrorCode(
      () =>
        resources.register(
          makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
            path: ".personal-agent/runtime/junc-root",
            operationId: "reg-junc",
          }),
        ),
      "PATH_UNSAFE",
    );

    // Materialize expected resource cleanly, then simulate internal nested junction -> unsafe + logicalBytes=null
    const expDir = materializeDir(fx.root, ".personal-agent/runtime/expected-one", { "f.bin": "1234" });
    const mat = resources.markMaterialized(exp.resourceId);
    assert.equal(mat.materialized, true);
    assert.equal(inspectStorage(fx.store).entries.find((e) => e.resourceId === exp.resourceId)!.logicalBytes, 4);

    fs.symlinkSync(outsideDir, join(expDir, "nested-link"), "junction");
    const nestedUnsafe = inspectStorage(fx.store).entries.find((e) => e.resourceId === exp.resourceId)!;
    assert.equal(nestedUnsafe.presence, "unsafe");
    assert.equal(nestedUnsafe.logicalBytes, null);
    assert.ok(nestedUnsafe.reasons.includes("PATH_UNSAFE"));
    fs.rmSync(join(expDir, "nested-link"), { recursive: true });

    // Missing & root-replacement detection
    fs.renameSync(expDir, `${expDir}-kept`);
    const missing = inspectStorage(fx.store).entries.find((e) => e.resourceId === exp.resourceId)!;
    assert.equal(missing.presence, "missing");
    assert.equal(missing.logicalBytes, null);
    assert.ok(missing.reasons.includes("RESOURCE_MISSING"));

    fs.mkdirSync(expDir);
    fs.writeFileSync(join(expDir, "other.txt"), "new");
    const replaced = inspectStorage(fx.store).entries.find((e) => e.resourceId === exp.resourceId)!;
    assert.equal(replaced.presence, "identity_changed");
    assert.equal(replaced.logicalBytes, null);
    assert.equal(replaced.canDelete, false);
    assertErrorCode(() => resources.markMaterialized(exp.resourceId), "IDENTITY_MISMATCH");

    // Corrupt registry entry fails loudly without overwriting corrupt data
    fx.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(
      "{corrupt",
      `__pa_internal__:resource:${exp.resourceId}`,
    );
    assertErrorCode(() => resources.list(), "IDENTITY_MISMATCH");
    assert.equal(
      (fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(`__pa_internal__:resource:${exp.resourceId}`) as { result: string }).result,
      "{corrupt",
    );
  } finally {
    fx.cleanup();
  }
});

test("storage scan is strictly bounded stat-only and never touches source files or mutates DB", () => {
  const fx = setupFixture();
  try {
    const resources = new ResourceStore(fx.store);
    const dir = materializeDir(fx.root, ".personal-agent/runtime/stats-dir", { "a.bin": "123", "sub/b.bin": "4567" });
    const reg = resources.register(
      makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
        path: ".personal-agent/runtime/stats-dir",
      }),
    );
    resources.retain({
      projectId: fx.store.projectId,
      resourceId: reg.resourceId,
      operationId: "ret-2",
      consumer: makeConsumer(fx.task.id, fx.round.id, "consumer-2"),
    });

    const originalReadFileSync = fs.readFileSync.bind(fs);
    let readCallsInsideResource = 0;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      const p = typeof args[0] === "string" ? resolve(args[0]).toLowerCase() : "";
      if (p.startsWith(resolve(dir).toLowerCase())) {
        readCallsInsideResource += 1;
      }
      return originalReadFileSync(...args);
    }) as typeof fs.readFileSync;

    try {
      const snap = inspectStorage(fx.store);
      assert.equal(readCallsInsideResource, 0);
      assert.equal(snap.scan.contentBytesRead, 0);
      assert.equal(snap.scan.hashedBytes, 0);
      assert.equal(snap.scan.copiedBytes, 0);
      assert.equal(snap.scan.files, 2);
      assert.equal(snap.scan.directories, 2);
      assert.equal(snap.totals.registeredPathBytes, 7);
      assert.equal(snap.totals.logicalReferencedBytes, 14);
      assert.equal(snap.totals.allocatedBytes, null);
      assert.equal(snap.unregisteredBytes, null);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }

    assertErrorCode(() => previewCleanup(fx.store, { resourceIds: [reg.resourceId, reg.resourceId] }), "INVALID_INPUT");
    assertErrorCode(() => previewCleanup(fx.store, { resourceIds: ["does-not-exist"] }), "NOT_FOUND");
  } finally {
    fx.cleanup();
  }
});

test("rejects corrupted persisted resource or active/released consumer task/round references with IDENTITY_MISMATCH and zero DB reset", () => {
  const fx = setupFixture();
  try {
    const dir = materializeDir(fx.root, ".personal-agent/runtime/f01-readback");
    const resources = new ResourceStore(fx.store);
    const req = makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
      path: ".personal-agent/runtime/f01-readback",
      operationId: "f01-reg",
    });
    const res = resources.register(req);
    const otherTask = draftTask(fx.store, "Other Task", "f01-other-task");
    const otherRound = draftRound(fx.store, otherTask.id, "Other Round", "f01-other-round");

    const key = `__pa_internal__:resource:${res.resourceId}`;
    const readRows = () =>
      fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all();
    const original = (
      fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(key) as { result: string }
    ).result;

    const verifyRejectedWithoutMutation = (mutate: (raw: Record<string, unknown>) => void) => {
      const parsed = JSON.parse(original) as Record<string, unknown>;
      mutate(parsed);
      fx.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(JSON.stringify(parsed), key);
      try {
        const snapshotRows = readRows();
        const calls = [
          () => resources.get(res.resourceId),
          () => resources.list(),
          () => inspectStorage(fx.store),
          () => previewCleanup(fx.store, { resourceIds: [res.resourceId] }),
          () => resources.register(req),
          () =>
            resources.retain({
              projectId: fx.store.projectId,
              resourceId: res.resourceId,
              operationId: "f01-corrupt-retain",
              consumer: makeConsumer(fx.task.id, fx.round.id, "consumer-b"),
            }),
          () =>
            resources.release({
              projectId: fx.store.projectId,
              resourceId: res.resourceId,
              operationId: "f01-corrupt-release",
              consumerId: "consumer-a",
            }),
          () => resources.markMaterialized(res.resourceId),
        ];
        for (const fn of calls) {
          assertErrorCode(fn, "IDENTITY_MISMATCH");
          assert.deepEqual(readRows(), snapshotRows);
        }
        assert.equal(fs.readFileSync(join(dir, "data.txt"), "utf8"), "abc");
      } finally {
        fx.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(original, key);
      }
    };

    // T02-F01-A: persisted resource taskId/roundId corruption
    verifyRejectedWithoutMutation((raw) => {
      raw.taskId = "nonexistent-task";
    });
    verifyRejectedWithoutMutation((raw) => {
      raw.roundId = "nonexistent-round";
    });
    verifyRejectedWithoutMutation((raw) => {
      raw.roundId = otherRound.id;
    });

    // T02-F01-B: active & released consumer taskId/roundId corruption
    for (const state of ["active", "released"] as const) {
      verifyRejectedWithoutMutation((raw) => {
        const consumers = raw.consumers as Array<Record<string, unknown>>;
        consumers[0]!.state = state;
        consumers[0]!.taskId = "nonexistent-task";
      });
      verifyRejectedWithoutMutation((raw) => {
        const consumers = raw.consumers as Array<Record<string, unknown>>;
        consumers[0]!.state = state;
        consumers[0]!.roundId = "nonexistent-round";
      });
      verifyRejectedWithoutMutation((raw) => {
        const consumers = raw.consumers as Array<Record<string, unknown>>;
        consumers[0]!.state = state;
        consumers[0]!.roundId = otherRound.id;
      });
    }
  } finally {
    fx.cleanup();
  }
});

test("allows legal cross-task consumers through retain, release, reopen, readback, and re-retain", () => {
  const fx = setupFixture();
  try {
    const dir = materializeDir(fx.root, ".personal-agent/runtime/cross-task");
    let resources = new ResourceStore(fx.store);
    const created = resources.register(
      makeRegisterRequest(fx.store, fx.task.id, fx.round.id, {
        path: ".personal-agent/runtime/cross-task",
        operationId: "cross-reg",
      }),
    );

    const otherTask = draftTask(fx.store, "Shared Consumer Task", "cross-task");
    const otherRound = draftRound(fx.store, otherTask.id, "Shared Consumer Round", "cross-round");
    const crossConsumer = makeConsumer(otherTask.id, otherRound.id, "cross-consumer", "cross-task dependency");

    const retained = resources.retain({
      projectId: fx.store.projectId,
      resourceId: created.resourceId,
      operationId: "cross-ret-1",
      consumer: crossConsumer,
    });
    assert.equal(retained.consumers.find((c) => c.consumerId === "cross-consumer")?.taskId, otherTask.id);
    assert.equal(retained.consumers.find((c) => c.consumerId === "cross-consumer")?.state, "active");

    resources.release({
      projectId: fx.store.projectId,
      resourceId: created.resourceId,
      operationId: "cross-rel-1",
      consumerId: "cross-consumer",
    });

    fx.store.close();
    fx.store = WorkspaceStore.open(fx.root);
    resources = new ResourceStore(fx.store);

    const rowsBefore = fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all();
    const readback = resources.get(created.resourceId);
    assert.equal(readback.consumers.find((c) => c.consumerId === "cross-consumer")?.state, "released");
    assert.equal(resources.list().length, 1);
    assert.equal(inspectStorage(fx.store).entries.length, 1);
    assert.equal(previewCleanup(fx.store, { resourceIds: [created.resourceId] }).entries[0]!.canDelete, false);
    assert.deepEqual(
      fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all(),
      rowsBefore,
    );

    const rejoined = resources.retain({
      projectId: fx.store.projectId,
      resourceId: created.resourceId,
      operationId: "cross-ret-2",
      consumer: crossConsumer,
    });
    assert.equal(rejoined.consumers.filter((c) => c.state === "active").length, 2);
    assert.equal(fs.readFileSync(join(dir, "data.txt"), "utf8"), "abc");
  } finally {
    fx.cleanup();
  }
});


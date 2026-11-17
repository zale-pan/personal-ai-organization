import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createCandidate, getCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import {
  acquireWriteLease,
  readWriteLease,
  releaseWriteLease,
  type WriteLeaseRecord,
} from "../../packages/workspace/write-lease.ts";

function setupLeaseFixture(prefix = "lease-"): {
  root: string;
  store: WorkspaceStore;
  taskId: string;
  roundId: string;
  cleanup: () => void;
} {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const base = resolve(configured);
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, prefix));
  const store = WorkspaceStore.initialize(root, "Lease Workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export const ready = true;\n");
  const task = store.createDraftTask("Lease Task");
  const round = store.createDraftRound(task.id, "round-001");
  return {
    root,
    store,
    taskId: task.id,
    roundId: round.id,
    cleanup: () => {
      try {
        store.close();
      } catch {
        /* already closed */
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      } catch {
        /* scratch */
      }
    },
  };
}

function spawnLeaseContender(
  root: string,
  candidateId: string,
  ownerId: string,
  operationId: string,
): {
  child: ReturnType<typeof spawn>;
  outcome: Promise<{ held: boolean; lease?: WriteLeaseRecord; code?: string; error?: string }>;
} {
  const storeModuleUrl = pathToFileURL(resolve("packages/workspace/project-store.ts")).href;
  const leaseModuleUrl = pathToFileURL(resolve("packages/workspace/write-lease.ts")).href;
  const script = `
    const { WorkspaceStore } = await import(${JSON.stringify(storeModuleUrl)});
    const L = await import(${JSON.stringify(leaseModuleUrl)});
    const store = WorkspaceStore.open(${JSON.stringify(root)});
    let held = false;
    try {
      const lease = await L.acquireWriteLease(store, {
        candidateId: ${JSON.stringify(candidateId)},
        ownerId: ${JSON.stringify(ownerId)},
        operationId: ${JSON.stringify(operationId)},
      });
      held = true;
      console.log(JSON.stringify({ held: true, lease }));
    } catch (err) {
      console.log(JSON.stringify({ held: false, code: err.code, error: String(err.message || err) }));
    }
    store.close();
    if (held) {
      process.stdin.resume();
      process.stdin.once("data", () => process.exit(0));
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const outcome = new Promise<{ held: boolean; lease?: WriteLeaseRecord; code?: string; error?: string }>(
    (resolveOutcome, rejectOutcome) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        rejectOutcome(new Error(`lease contender timed out: ${stderr}`));
      }, 10_000);
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("\n")) {
          clearTimeout(timer);
          try {
            resolveOutcome(JSON.parse(stdout.split("\n")[0]));
          } catch (error) {
            rejectOutcome(error);
          }
        }
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        rejectOutcome(error);
      });
      child.on("exit", (code) => {
        if (!stdout.includes("\n")) {
          clearTimeout(timer);
          rejectOutcome(new Error(`contender exited (${code}) before output: ${stderr}`));
        }
      });
    },
  );
  return { child, outcome };
}

test("W05/W06: single-project mutual exclusion, idempotent retry, tuple-bound release, and monotonic generation", async () => {
  const ctx = setupLeaseFixture();
  try {
    const schemaBefore = ctx.store.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const versionBefore = ctx.store.db.prepare("PRAGMA user_version").get();
    assert.equal(await readWriteLease(ctx.store), null);

    const candA = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.taskId,
      roundId: ctx.roundId,
      operationId: "cand-lease-a",
      inputs: ["src"],
      exclusions: [],
    });
    const candB = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.taskId,
      roundId: ctx.roundId,
      operationId: "cand-lease-b",
      inputs: ["src"],
      exclusions: [],
    });

    // Reject client-supplied pid or invalid types.
    await assert.rejects(
      async () =>
        acquireWriteLease(ctx.store, {
          candidateId: candA.candidateId,
          ownerId: "owner-a",
          operationId: "op-bad-pid",
          pid: 9999,
        } as unknown as { candidateId: string; ownerId: string; operationId: string }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    );

    const lease1 = await acquireWriteLease(ctx.store, {
      candidateId: candA.candidateId,
      ownerId: "owner-a",
      operationId: "lease-op-1",
    });
    assert.equal(lease1.state, "held");
    assert.equal(lease1.candidateId, candA.candidateId);
    assert.equal(lease1.ownerId, "owner-a");
    assert.equal(lease1.operationId, "lease-op-1");
    assert.equal(lease1.generation, 1);
    assert.equal(lease1.ownerPid, process.pid);

    // Idempotent retry returns identical lease.
    const retry1 = await acquireWriteLease(ctx.store, {
      candidateId: candA.candidateId,
      ownerId: "owner-a",
      operationId: "lease-op-1",
    });
    assert.deepEqual(retry1, lease1);
    assert.deepEqual(await readWriteLease(ctx.store), lease1);

    // Same operationId with different ownerId or candidateId throws REQUEST_CONFLICT.
    await assert.rejects(
      async () =>
        acquireWriteLease(ctx.store, {
          candidateId: candA.candidateId,
          ownerId: "owner-b",
          operationId: "lease-op-1",
        }),
      (err: unknown) => (err as { code?: string }).code === "REQUEST_CONFLICT",
    );

    // Competing lease on same candidate or another candidate in the same project throws LEASE_HELD.
    await assert.rejects(
      async () =>
        acquireWriteLease(ctx.store, {
          candidateId: candA.candidateId,
          ownerId: "owner-b",
          operationId: "lease-op-2",
        }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_HELD",
    );
    await assert.rejects(
      async () =>
        acquireWriteLease(ctx.store, {
          candidateId: candB.candidateId,
          ownerId: "owner-a",
          operationId: "lease-op-3",
        }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_HELD",
    );

    // Wrong ownerId, candidateId, leaseId, projectId, or generation fails with LEASE_MISMATCH and keeps lease held.
    await assert.rejects(
      async () => releaseWriteLease(ctx.store, { ...lease1, ownerId: "wrong-owner" }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_MISMATCH",
    );
    await assert.rejects(
      async () => releaseWriteLease(ctx.store, { ...lease1, candidateId: candB.candidateId }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_MISMATCH",
    );
    await assert.rejects(
      async () => releaseWriteLease(ctx.store, { ...lease1, leaseId: "wrong-lease-id" }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_MISMATCH",
    );
    await assert.rejects(
      async () => releaseWriteLease(ctx.store, { ...lease1, projectId: "wrong-project-id" }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_MISMATCH",
    );
    await assert.rejects(
      async () => releaseWriteLease(ctx.store, { ...lease1, generation: lease1.generation + 1 }),
      (err: unknown) => (err as { code?: string }).code === "LEASE_MISMATCH",
    );
    assert.deepEqual(await readWriteLease(ctx.store), lease1);

    // Valid release succeeds, is idempotent before a new lease is issued, and preserves candidate source.
    assert.deepEqual(await releaseWriteLease(ctx.store, lease1), { released: true });
    assert.equal(await readWriteLease(ctx.store), null);
    assert.deepEqual(await releaseWriteLease(ctx.store, lease1), { released: true });
    assert.equal((await getCandidate(ctx.store, candA.candidateId)).state, "ready");
    assert.equal(existsSync(join(candA.sourcePath, "src", "index.ts")), true);

    // Next lease increments generation strictly, and stale release of lease1 is rejected.
    const lease2 = await acquireWriteLease(ctx.store, {
      candidateId: candB.candidateId,
      ownerId: "owner-b",
      operationId: "lease-op-next",
    });
    assert.equal(lease2.generation, 2);
    await assert.rejects(
      async () => releaseWriteLease(ctx.store, lease1),
      (err: unknown) => (err as { code?: string }).code === "LEASE_MISMATCH",
    );
    assert.deepEqual(await releaseWriteLease(ctx.store, lease2), { released: true });
    const schemaAfter = ctx.store.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const versionAfter = ctx.store.db.prepare("PRAGMA user_version").get();
    assert.deepEqual(schemaAfter, schemaBefore);
    assert.deepEqual(versionAfter, versionBefore);
  } finally {
    ctx.cleanup();
  }
});

test("W05/W06: two real processes contending have exactly one winner, and exited owner stays pinned until explicit tuple release", async () => {
  const ctx = setupLeaseFixture("lease-proc-");
  let procA: ReturnType<typeof spawnLeaseContender> | undefined;
  let procB: ReturnType<typeof spawnLeaseContender> | undefined;
  try {
    const candidate = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.taskId,
      roundId: ctx.roundId,
      operationId: "cand-proc-1",
      inputs: ["src"],
      exclusions: [],
    });

    procA = spawnLeaseContender(ctx.root, candidate.candidateId, "worker-A", "op-worker-A");
    procB = spawnLeaseContender(ctx.root, candidate.candidateId, "worker-B", "op-worker-B");

    const results = await Promise.all([procA.outcome, procB.outcome]);
    const winners = results.filter((item) => item.held);
    const losers = results.filter((item) => !item.held);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].code, "LEASE_HELD");

    const winningLease = winners[0].lease!;
    assert.equal(winningLease.state, "held");
    assert.equal(winningLease.generation, 1);

    // Terminate both child processes so the winning owner PID is no longer alive.
    await Promise.all(
      [procA, procB].map(
        ({ child }) =>
          new Promise<void>((resolveExit) => {
            if (child.exitCode !== null) {
              resolveExit();
              return;
            }
            child.once("exit", () => resolveExit());
            child.stdin?.end("stop\n");
          }),
      ),
    );

    // Even after the holding process exits and the store is reopened, the lease is NOT automatically preempted.
    ctx.store.close();
    const reopened = WorkspaceStore.open(ctx.root);
    try {
      const stillHeld = await readWriteLease(reopened);
      assert.deepEqual(stillHeld, winningLease);

      await assert.rejects(
        async () =>
          acquireWriteLease(reopened, {
            candidateId: candidate.candidateId,
            ownerId: "worker-C",
            operationId: "op-worker-C",
          }),
        (err: unknown) => (err as { code?: string }).code === "LEASE_HELD",
      );

      // Explicit release with the held tuple succeeds, and subsequent lease increments generation.
      assert.deepEqual(await releaseWriteLease(reopened, winningLease), { released: true });
      const nextLease = await acquireWriteLease(reopened, {
        candidateId: candidate.candidateId,
        ownerId: "worker-C",
        operationId: "op-worker-C",
      });
      assert.equal(nextLease.generation, winningLease.generation + 1);
      await releaseWriteLease(reopened, nextLease);
    } finally {
      reopened.close();
    }
  } finally {
    procA?.child.kill();
    procB?.child.kill();
    ctx.cleanup();
  }
});

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { beginWindowsPreStartJobMonitor, createLocalDiagnosticBackend, pidAlive } from "../../packages/execution/backend.ts";
import { createProcessBackend, LocalRunner } from "../../packages/execution/local-runner.ts";
import { QueueError, RunQueue } from "../../packages/execution/run-queue.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { createCodexBackend } from "../../packages/execution/codex-backend.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../../packages/execution/codex-protocol.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { SpaceManager, SpaceManagerError } from "../../packages/memory/space-manager.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

function root(): string {
  return createTempTestDir("run-");
}

async function waitFor(runs: RunStore, id: string, timeout = 5000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const state = runs.get(id).state;
    if (["succeeded", "failed", "cancelled", "timed_out", "interrupted_unknown"].includes(state)) return state;
    await new Promise((delay) => setTimeout(delay, 20));
  }
  throw new Error("run did not finish");
}

test("local diagnostic is a real subprocess with persisted logs and result", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const runner = new LocalRunner(store, runs);
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-1" });
    runner.start(run);
    assert.equal(await waitFor(runs, run.id), "succeeded");
    const finished = runs.get(run.id);
    assert.equal(finished.exitCode, 0);
    assert.equal(store.listTasks()[0].state, "draft");
    const logs = runs.log(run.id, "stdout", 0).bytes.toString("utf8");
    assert.match(logs, /"step":"identity"/);
    assert.match(logs, /"step":"complete"/);
    const dir = join(store.dataPath, "runs", run.id);
    assert.ok(existsSync(join(dir, "command.json")));
    assert.ok(existsSync(join(dir, "result.json")));
    assert.ok(existsSync(join(dir, "stdout.bin")));

    const again = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-1" });
    assert.equal(again.id, run.id);
    assert.throws(() => runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-1", acknowledgeUnknownRunId: "other" }),
    /different content/);
    await runner.close();
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("large output is capped and the persisted hash matches the saved bytes", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const runner = new LocalRunner(store, runs, { extraEnv: { PA_DIAGNOSTIC_MODE: "large" } });
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-large" });
    runner.start(run);
    assert.equal(await waitFor(runs, run.id), "succeeded");
    const finished = runs.get(run.id);
    const stdoutPath = join(store.dataPath, "runs", run.id, "stdout.bin");
    const raw = readFileSync(stdoutPath);
    assert.equal(raw.length, 1_048_576);
    assert.equal(finished.logTruncated, true);
    assert.equal(finished.stdoutBytes, raw.length);
    const result = JSON.parse(readFileSync(join(store.dataPath, "runs", run.id, "result.json"), "utf8")) as
      { stdoutSha256: string };
    const digest = createHash("sha256").update(raw).digest("hex");
    assert.equal(result.stdoutSha256, digest);
    await runner.close();
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("terminal run restart is idempotent and does not rewrite evidence", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const runner = new LocalRunner(store, runs);
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-once" });
    runner.start(run);
    assert.equal(await waitFor(runs, run.id), "succeeded");
    const commandPath = join(store.dataPath, "runs", run.id, "command.json");
    const before = readFileSync(commandPath);
    const same = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-once" });
    runner.start(same);
    assert.deepEqual(readFileSync(commandPath), before);
    assert.equal(runs.get(run.id).state, "succeeded");
    await runner.close();
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("recovery accepts only a fully matching committed result", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-recover" });
    const dir = join(store.dataPath, "runs", run.id);
    const diagnostic = join(process.cwd(), "packages/execution/diagnostic.ts");
    const argv = [process.execPath, diagnostic, "--project-id", store.projectId,
      "--task-id", task.id, "--round-id", round.id];
    const hashes = {
      node_sha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
      diagnostic_sha256: createHash("sha256").update(readFileSync(diagnostic)).digest("hex"),
    };
    writeFileSync(join(dir, "command.json"), JSON.stringify({
      runId: run.id, argv, cwd: store.root, backend: "local-diagnostic", ...hashes,
    }));
    const stdout = Buffer.from("committed result\n");
    const stderr = Buffer.alloc(0);
    writeFileSync(join(dir, "stdout.bin"), stdout);
    writeFileSync(join(dir, "stderr.bin"), stderr);
    const result = {
      runId: run.id, state: "succeeded", endedAt: new Date().toISOString(), exitCode: 0,
      endReason: "committed", stdoutBytes: stdout.length, stderrBytes: 0,
      stdoutSha256: createHash("sha256").update(stdout).digest("hex"),
      stderrSha256: createHash("sha256").update(stderr).digest("hex"),
      logTruncated: false,
    };
    writeFileSync(join(dir, "result.json"), JSON.stringify(result));
    const recovered = new RunStore(store);
    assert.equal(recovered.get(run.id).state, "succeeded");

    const second = recovered.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-bad" });
    const badDir = join(store.dataPath, "runs", second.id);
    writeFileSync(join(badDir, "command.json"), JSON.stringify({
      runId: second.id, argv, cwd: store.root, backend: "local-diagnostic", ...hashes,
    }));
    writeFileSync(join(badDir, "stdout.bin"), "x");
    writeFileSync(join(badDir, "stderr.bin"), "");
    writeFileSync(join(badDir, "result.json"), JSON.stringify({ ...result, runId: "foreign-run",
      stdoutBytes: 1, stdoutSha256: createHash("sha256").update("x").digest("hex") }));
    const recoveredAgain = new RunStore(store);
    assert.equal(recoveredAgain.get(second.id).state, "interrupted_unknown");

    const third = recoveredAgain.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-exit-mismatch",
      acknowledgeUnknownRunId: second.id });
    const thirdDir = join(store.dataPath, "runs", third.id);
    writeFileSync(join(thirdDir, "command.json"), JSON.stringify({
      runId: third.id, argv, cwd: store.root, backend: "local-diagnostic", ...hashes,
    }));
    writeFileSync(join(thirdDir, "stdout.bin"), "x");
    writeFileSync(join(thirdDir, "stderr.bin"), "");
    writeFileSync(join(thirdDir, "result.json"), JSON.stringify({ ...result, runId: third.id,
      exitCode: 3, stdoutBytes: 1, stdoutSha256: createHash("sha256").update("x").digest("hex") }));
    const recoveredThird = new RunStore(store);
    assert.equal(recoveredThird.get(third.id).state, "interrupted_unknown");
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("second store keeps a live owner's active run instead of taking it over", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const runner = new LocalRunner(store, runs, {
      extraEnv: { PA_DIAGNOSTIC_MODE: "slow" }, timeoutMs: 5000,
    });
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-owner" });
    runner.start(run);
    const second = new RunStore(store);
    assert.equal(second.get(run.id).state, "running");
    assert.throws(() => second.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-other" }), /active/);
    runner.cancel(run.id);
    assert.equal(await waitFor(runs, run.id), "cancelled");
    await runner.close();
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("stale created object cannot start after persistent state changes", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-stale" });
    store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(run.id);
    const runner = new LocalRunner(store, runs);
    runner.start(run);
    assert.equal(runs.get(run.id).state, "interrupted_unknown");
    assert.equal(existsSync(join(store.dataPath, "runs", run.id, "command.json")), false);
    await runner.close();
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("acknowledgement can bind a later unknown while older unknown is retained", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const first = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "unknown-1" });
    store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(first.id);
    const second = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "unknown-2",
      acknowledgeUnknownRunId: first.id });
    store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(second.id);
    const third = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "new-3",
      acknowledgeUnknownRunId: second.id });
    assert.ok(third.id);
    assert.equal(runs.get(first.id).state, "interrupted_unknown");
    assert.equal(runs.get(second.id).state, "interrupted_unknown");
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("controlled failure and cancellation produce one terminal state", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Runs");
    const task = store.createDraftTask("Task");
    const round = store.createDraftRound(task.id, "round-001");
    const runs = new RunStore(store);
    const failing = new LocalRunner(store, runs, { extraEnv: { PA_DIAGNOSTIC_MODE: "fail" } });
    const run = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-fail" });
    failing.start(run);
    assert.equal(await waitFor(runs, run.id), "failed");
    assert.equal(runs.get(run.id).exitCode, 3);
    await failing.close();

    const slow = new LocalRunner(store, runs, {
      extraEnv: { PA_DIAGNOSTIC_MODE: "slow" }, timeoutMs: 5000,
    });
    const long = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "run-slow" });
    slow.start(long);
    assert.equal(slow.cancel(long.id), true);
    assert.equal(await waitFor(runs, long.id), "cancelled");
    await slow.close();
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("RunQueue enforces FIFO, idempotency, single claim across instances, and consumer retention", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Queue FIFO");
    const task = store.createDraftTask("Queue Task");
    const round = store.createDraftRound(task.id, "round-001");
    const queue = new RunQueue(store);
    const otherStore = WorkspaceStore.open(path);
    const competitor = new RunQueue(otherStore);
    try {
      const first = queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "local-diagnostic", backendVersion: "1", requestId: "q-req-1",
      });
      const replay = queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "local-diagnostic", backendVersion: "1", requestId: "q-req-1",
      });
      assert.equal(replay.id, first.id);
      assert.throws(() => queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "local-diagnostic", backendVersion: "2.0.0", requestId: "q-req-1",
      }), (err: unknown) => err instanceof QueueError && err.code === "REQUEST_CONFLICT");
      assert.throws(() => queue.submit({
        taskId: task.id, roundId: "missing-round",
        backend: "local-diagnostic", backendVersion: "1", requestId: "q-req-bad-round",
      }), (err: unknown) => err instanceof QueueError && err.code === "INVALID_INPUT");
      assert.throws(() => queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "missing-backend", backendVersion: "1.0.0", requestId: "q-req-bad-backend",
      }), (err: unknown) => err instanceof QueueError && err.code === "UNSUPPORTED_BACKEND");

      const second = queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "local-diagnostic", backendVersion: "1", requestId: "q-req-2",
      });
      const third = queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "local-diagnostic", backendVersion: "1", requestId: "q-req-3",
      });
      await queue.cancel(second.id);
      assert.equal(queue.get(second.id).state, "cancelled");
      assert.equal(queue.get(second.id).runId, null);

      await Promise.allSettled([queue.startNext(), competitor.startNext()]);
      assert.equal(queue.attempts(first.id).length, 1);
      for (let i = 0; i < 100 && queue.get(first.id).state !== "succeeded"; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const done = queue.get(first.id);
      assert.equal(done.state, "succeeded");
      assert.ok(done.runId);
      assert.equal(queue.get(third.id).state, "queued");

      const snap = await new SpaceManager(store).inspect();
      const runEntry = snap.entries.find((e) => e.producerId === done.runId);
      assert.ok(runEntry);
      assert.equal(runEntry.canDelete, false);
      await assert.rejects(
        () => new SpaceManager(store).plan({ projectId: store.projectId, operationId: "deny-run-del", resourceIds: [runEntry.resourceId] }),
        (err: unknown) => err instanceof SpaceManagerError && err.code === "CLOSURE_REQUIRED",
      );
    } finally {
      await competitor.close();
      otherStore.close();
      await queue.close();
      store.close();
    }
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("RunQueue recovers crash windows safely, rejects stale events, and cancels process trees", async () => {
  const path = root();
  const workerScript = resolve("tests/product/fixtures/run-worker.ts");
  try {
    for (const stage of ["after_claim", "before_spawn", "after_spawn", "after_receipt"] as const) {
      const wsDir = join(path, `ws-${stage}`);
      const store = WorkspaceStore.initialize(wsDir, `Crash ${stage}`);
      const task = store.createDraftTask("Crash Task");
      const round = store.createDraftRound(task.id, "round-001");
      const q = new RunQueue(store);
      const job = q.submit({
        taskId: task.id, roundId: round.id,
        backend: "local-diagnostic", backendVersion: "1", requestId: `crash-${stage}`,
      });
      await q.close();
      store.close();

      const marker = join(wsDir, `marker-${stage}.json`);
      const child = spawnSync(process.execPath, [workerScript, "crash", wsDir, stage, marker], {
        env: process.env, encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(child.status, 73);
      await new Promise((r) => setTimeout(r, 250));

      const reopen = WorkspaceStore.open(wsDir);
      const observer = new RunQueue(reopen);
      const recovered = await observer.recover(job.id);
      if (stage === "after_claim") {
        assert.equal(recovered.state, "queued");
      } else if (stage === "after_receipt") {
        assert.equal(recovered.state, "succeeded");
      } else {
        assert.equal(recovered.state, "interrupted_unknown");
        await assert.rejects(
          () => observer.startNext(),
          (err: unknown) => err instanceof QueueError && err.code === "UNKNOWN_EFFECT",
        );
      }
      await observer.close();
      reopen.close();
    }

    const treeDir = join(path, "ws-tree");
    const store = WorkspaceStore.initialize(treeDir, "Tree Cancel");
    const task = store.createDraftTask("Tree Task");
    const round = store.createDraftRound(task.id, "round-001");
    const marker = join(treeDir, "tree.json");
    const procBackend = createProcessBackend({
      id: "tree-proc",
      version: "1",
      executable: process.execPath,
      args: [workerScript, "tree", marker],
      cwd: treeDir,
      env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
    const queue = new RunQueue(store, { backends: [procBackend] });
    const unrelated = spawn(process.execPath, [workerScript, "leaf", join(treeDir, "unrelated.json")], {
      stdio: "ignore", windowsHide: true,
    });
    try {
      const job = queue.submit({
        taskId: task.id, roundId: round.id,
        backend: "tree-proc", backendVersion: "1", requestId: "tree-1",
      });
      await queue.startNext();
      const deadline = Date.now() + 8000;
      while ((!existsSync(marker) || !existsSync(`${marker}.leaf`)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(existsSync(marker) && existsSync(`${marker}.leaf`));
      const pids = JSON.parse(readFileSync(marker, "utf8")) as { pid: number; childPid: number };
      const cur = queue.get(job.id);
      assert.equal(queue.acceptEvent(job.id, {
        projectId: store.projectId,
        attempt: cur.attempt,
        ownerToken: cur.ownerToken!,
        sequence: 1,
        type: "progress",
        payload: { message: "tick" },
      }), true);
      assert.equal(queue.acceptEvent(job.id, {
        projectId: store.projectId,
        attempt: cur.attempt,
        ownerToken: "wrong-token",
        sequence: 2,
        type: "progress",
        payload: { message: "stale" },
      }), false);

      await queue.cancel(job.id);
      assert.equal(queue.get(job.id).state, "cancelled");
      for (const pid of [pids.pid, pids.childPid]) {
        let alive = true;
        for (let i = 0; i < 40 && alive; i += 1) {
          try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 50)); } catch { alive = false; }
        }
        assert.equal(alive, false);
      }
      process.kill(unrelated.pid!, 0);
    } finally {
      await queue.close();
      unrelated.kill();
      store.close();
    }
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("Windows waits for the monitor's final job-state write before publishing a completed run",
  { skip: process.platform !== "win32" }, async t => {
    const path = root();
    const store = WorkspaceStore.initialize(join(path, "project"), "Monitor handoff");
    const task = store.createDraftTask("Monitor handoff");
    const round = store.createDraftRound(task.id, "round-001");
    const paused = join(path, "monitor-paused");
    const release = join(path, "release-monitor");
    let child: ReturnType<typeof spawn> | undefined;
    let complete!: () => void;
    const finished = new Promise<void>(resolve => { complete = resolve; });
    const queue = new RunQueue(store, { backends: [{
      id: "controlled", version: "1",
      async start() {
        child = spawn(process.execPath, ["-e", "process.stdin.resume(); setTimeout(() => process.exit(1), 20000).unref()"],
          { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
        return {
          sessionId: "controlled-turn", pid: child.pid,
          finished: finished.then(() => ({ state: "succeeded" as const, exitCode: 0, endReason: "done" })),
          async cancel() { child?.stdin?.end(); return { confirmed: false }; },
          async probe() { return { running: pidAlive(child?.pid), identityConfirmed: true }; },
        };
      },
    }] });
    const job = queue.submit({
      taskId: task.id, roundId: round.id, backend: "controlled", backendVersion: "1", requestId: "monitor-test",
    });
    const waitUntil = async (condition: () => boolean) => {
      const deadline = Date.now() + 8_000;
      while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(condition());
    };
    // Pause the real helper after the process tree exits. Neither the job
    // records nor the backup reader are modified. Unhook on the first match.
    const write = fs.writeFileSync;
    const stopHook = (): void => { hook.mock.restore(); syncBuiltinESMExports(); };
    const hook = t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (typeof file === "string" && file.endsWith("\\pin-monitor.ps1") && typeof data === "string") {
        stopHook();
        const finalWrite = "Sync-JobState ([int[]]@()) $true";
        assert.ok(data.includes(finalWrite));
        data = data.replace(finalWrite, () => [
          `[System.IO.File]::WriteAllText('${paused.replaceAll("'", "''")}', 'ready')`,
          "$until = [DateTime]::UtcNow.AddSeconds(12)",
          `while ((-not [System.IO.File]::Exists('${release.replaceAll("'", "''")}')) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 10 }`,
          finalWrite,
        ].join("\n"));
      }
      write(file, data, options);
    });
    syncBuiltinESMExports();
    let monitorPid: number | undefined;
    try {
      await queue.startNext();
      const artifacts = join(store.dataPath, "runs", queue.get(job.id).runId!);
      const pin = JSON.parse(readFileSync(join(artifacts, "job-pin.json"), "utf8"));
      monitorPid = pin.pinPid;
      assert.equal(pin.pinned, true);
      child!.stdin!.end();
      await waitUntil(() => existsSync(paused));
      assert.equal(pidAlive(pin.childPid), false);
      complete();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(queue.get(job.id).state, "running");
      assert.equal(existsSync(join(artifacts, "result.json")), false);
      writeFileSync(release, "");
      await waitUntil(() => queue.get(job.id).state === "succeeded");
      assert.equal(JSON.parse(readFileSync(join(artifacts, "job-state.json"), "utf8")).empty, true);
      assert.equal(JSON.parse(readFileSync(join(artifacts, "job-empty.json"), "utf8")).pinPid, monitorPid);
    } finally {
      stopHook();
      writeFileSync(release, "");
      child?.stdin?.end();
      complete();
      await queue.close();
      store.close();
      if (monitorPid) await waitUntil(() => !pidAlive(monitorPid));
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

test("Windows releases the detached pre-start monitor after a failed pipe connection",
  { skip: process.platform !== "win32" }, async t => {
    const path = root();
    const open = fs.openSync;
    let rejected = false;
    // Exercise the actual READY handshake but lose the client before it can
    // open the pipe. The helper should notice staging cleanup and exit.
    const hook = t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (typeof file === "string" && file.startsWith(`\\\\.\\pipe\\pa-pin-${process.pid}-`)) {
        rejected = true;
        throw new Error("simulated unavailable monitor pipe");
      }
      return open(file, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      const monitor = await beginWindowsPreStartJobMonitor({
        artifactRoot: path, projectId: "test", jobId: "job", runId: "run",
        attempt: 1, ownerToken: "owner", jobStartedAt: new Date().toISOString(),
      });
      if (!rejected) await monitor.abort();
      assert.ok(rejected);
      const result = await monitor.commit({ childPid: 0, sessionId: "unavailable" });
      assert.equal(result.pinned, false);
      assert.ok(result.pinPid);
      const deadline = Date.now() + 5000;
      while (pidAlive(result.pinPid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(pidAlive(result.pinPid), false, "the detached helper must not wait indefinitely");
      assert.equal(existsSync(join(path, "job-empty.json")), false);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
      rmSync(path, { recursive: true, force: true });
    }
  });

test("T03-F01: orphaned child and descendant block RunQueue and RunStore even after acknowledgeUnknown until exit and recover", async () => {
  const path = root();
  const workerScript = resolve(import.meta.dirname, "fixtures", "run-worker.ts");
  const wsDir = join(path, "ws-orphan");
  const pidsToCleanup: number[] = [];
  try {
    const store = WorkspaceStore.initialize(wsDir, "Orphan Child");
    const task = store.createDraftTask("Orphan Task");
    const round = store.createDraftRound(task.id, "round-001");
    const dummyTree = createProcessBackend({
      id: "crash-tree-proc",
      version: "1",
      executable: process.execPath,
      args: [workerScript, "leaf", join(wsDir, "unused.json")],
      cwd: wsDir,
      env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
    });
    const qInit = new RunQueue(store, { backends: [createLocalDiagnosticBackend(wsDir), dummyTree] });
    const orphanJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "crash-tree-proc",
      backendVersion: "1",
      requestId: "orphan-1",
    });
    const nextJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "orphan-next",
    });
    await qInit.close();
    store.close();

    const ownerMarker = join(wsDir, "owner-crash.json");
    const workerMarker = join(wsDir, "worker-tree.json");
    const crashChild = spawn(
      process.execPath,
      [workerScript, "crash-tree", wsDir, "after_spawn", ownerMarker, workerMarker],
      { env: process.env, stdio: "ignore", windowsHide: true },
    );
    const crashCode = await new Promise<number | null>((resolveExit) => {
      crashChild.once("exit", (code) => resolveExit(code));
    });
    assert.equal(crashCode, 73);

    const deadline = Date.now() + 8000;
    while ((!existsSync(workerMarker) || !existsSync(`${workerMarker}.leaf`)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(existsSync(workerMarker) && existsSync(`${workerMarker}.leaf`));
    const pids = JSON.parse(readFileSync(workerMarker, "utf8")) as { pid: number; childPid: number };
    pidsToCleanup.push(pids.pid, pids.childPid);

    const reopen = WorkspaceStore.open(wsDir);
    const observer = new RunQueue(reopen);
    try {
      const recoveredLive = await observer.recover(orphanJob.id);
      assert.equal(recoveredLive.state, "interrupted_unknown");

      const liveRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(liveRow.unknown_live_cleared, 0);

      observer.acknowledgeUnknown(orphanJob.id, { requestId: "ack-orphan-1", allowNewExecution: true });
      await assert.rejects(
        () => observer.startNext(),
        (err: unknown) => err instanceof QueueError && err.code === "RESOURCE_BUSY",
      );

      assert.throws(
        () => new RunStore(reopen).create({
          taskId: task.id,
          roundId: round.id,
          backend: "local-diagnostic",
          requestId: "legacy-blocked-while-child-live",
          acknowledgeUnknownRunId: orphanJob.runId ?? recoveredLive.runId!,
        }),
        /still be active/,
      );

      for (const pid of [pids.childPid, pids.pid]) {
        try { process.kill(pid); } catch { /* exited */ }
      }
      for (const pid of [pids.childPid, pids.pid]) {
        let alive = true;
        for (let i = 0; i < 60 && alive; i += 1) {
          try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 50)); } catch { alive = false; }
        }
        assert.equal(alive, false);
      }

      const recoveredDead = await observer.recover(orphanJob.id);
      assert.equal(recoveredDead.state, "interrupted_unknown");
      const clearedRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(clearedRow.unknown_live_cleared, 1);

      const startedNext = await observer.startNext();
      assert.equal(startedNext?.id, nextJob.id);
      const waitEnd = Date.now() + 8000;
      while (observer.get(nextJob.id).state !== "succeeded" && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(observer.get(nextJob.id).state, "succeeded");
    } finally {
      await observer.close();
      reopen.close();
    }
  } finally {
    for (const pid of pidsToCleanup) {
      try { process.kill(pid); } catch { /* already dead */ }
    }
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("T03-F01 broken-chain deep orphan blocks execution after root and middle exit until leaf exits", async () => {
  const path = root();
  const workerScript = resolve(import.meta.dirname, "fixtures", "run-worker.ts");
  const wsDir = join(path, "ws-deep-orphan");
  const pidsToCleanup: number[] = [];
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitDead = async (pid: number): Promise<void> => {
    for (let i = 0; i < 80 && isPidAlive(pid); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(pid), false, `expected pid ${pid} to exit`);
  };
  try {
    const store = WorkspaceStore.initialize(wsDir, "Deep Orphan Guard");
    const task = store.createDraftTask("Deep Orphan Task");
    const round = store.createDraftRound(task.id, "round-001");
    const dummyTree = createProcessBackend({
      id: "crash-tree-proc",
      version: "1",
      executable: process.execPath,
      args: [workerScript, "leaf", join(wsDir, "unused.json")],
      cwd: wsDir,
      env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
    });
    const qInit = new RunQueue(store, { backends: [createLocalDiagnosticBackend(wsDir), dummyTree] });
    const orphanJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "crash-tree-proc",
      backendVersion: "1",
      requestId: "deep-orphan-1",
    });
    const nextJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "deep-orphan-next",
    });
    await qInit.close();
    store.close();

    const ownerMarker = join(wsDir, "owner-crash.json");
    const workerMarker = join(wsDir, "deep-tree.json");
    const middleMarker = `${workerMarker}.middle`;
    const leafMarker = `${middleMarker}.leaf`;
    const crashChild = spawn(
      process.execPath,
      [workerScript, "crash-deep-tree", wsDir, "after_spawn", ownerMarker, workerMarker],
      { env: process.env, stdio: "ignore", windowsHide: true },
    );
    const crashCode = await new Promise<number | null>((resolveExit) => {
      crashChild.once("exit", (code) => resolveExit(code));
    });
    assert.equal(crashCode, 73);

    const deadline = Date.now() + 8000;
    while ((!existsSync(workerMarker) || !existsSync(middleMarker) || !existsSync(leafMarker)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(existsSync(workerMarker) && existsSync(middleMarker) && existsSync(leafMarker));
    const rootProc = JSON.parse(readFileSync(workerMarker, "utf8")) as { pid: number; childPid: number };
    const middleProc = JSON.parse(readFileSync(middleMarker, "utf8")) as { pid: number; childPid: number };
    const leafProc = JSON.parse(readFileSync(leafMarker, "utf8")) as { pid: number };
    assert.equal(rootProc.childPid, middleProc.pid);
    assert.equal(middleProc.childPid, leafProc.pid);
    pidsToCleanup.push(rootProc.pid, middleProc.pid, leafProc.pid);

    for (const pid of [middleProc.pid, rootProc.pid]) {
      try { process.kill(pid); } catch { /* exited */ }
    }
    await waitDead(middleProc.pid);
    await waitDead(rootProc.pid);
    assert.equal(isPidAlive(leafProc.pid), true);

    const reopen = WorkspaceStore.open(wsDir);
    const observer = new RunQueue(reopen);
    try {
      const recoveredLive = await observer.recover(orphanJob.id);
      assert.equal(recoveredLive.state, "interrupted_unknown");

      const liveRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(liveRow.unknown_live_cleared, 0);

      observer.acknowledgeUnknown(orphanJob.id, { requestId: "ack-deep-orphan", allowNewExecution: true });
      await assert.rejects(
        () => observer.startNext(),
        (err: unknown) => err instanceof QueueError && err.code === "RESOURCE_BUSY",
      );

      assert.throws(
        () => new RunStore(reopen).create({
          taskId: task.id,
          roundId: round.id,
          backend: "local-diagnostic",
          requestId: "legacy-blocked-while-deep-leaf-live",
          acknowledgeUnknownRunId: orphanJob.runId ?? recoveredLive.runId!,
        }),
        /still be active/,
      );

      try { process.kill(leafProc.pid); } catch { /* exited */ }
      await waitDead(leafProc.pid);

      const recoveredDead = await observer.recover(orphanJob.id);
      assert.equal(recoveredDead.state, "interrupted_unknown");
      const clearedRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(clearedRow.unknown_live_cleared, 1);

      const startedNext = await observer.startNext();
      assert.equal(startedNext?.id, nextJob.id);
      const waitEnd = Date.now() + 8000;
      while (observer.get(nextJob.id).state !== "succeeded" && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(observer.get(nextJob.id).state, "succeeded");
      assert.equal(observer.get(orphanJob.id).state, "interrupted_unknown");
    } finally {
      await observer.close();
      reopen.close();
    }
  } finally {
    for (const pid of pidsToCleanup) {
      try { process.kill(pid); } catch { /* already dead */ }
    }
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("T03-F01-A: unrelated dead-parent orphan does not block continuation after owned tree exits", async () => {
  const path = root();
  const workerScript = resolve(import.meta.dirname, "fixtures", "run-worker.ts");
  const wsDir = join(path, "ws-foreign-orphan");
  const pidsToCleanup: number[] = [];
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitDead = async (pid: number): Promise<void> => {
    for (let i = 0; i < 80 && isPidAlive(pid); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(pid), false, `expected pid ${pid} to exit`);
  };
  try {
    const store = WorkspaceStore.initialize(wsDir, "Foreign Orphan Boundary");
    const task = store.createDraftTask("Foreign Orphan Task");
    const round = store.createDraftRound(task.id, "round-001");
    const dummyTree = createProcessBackend({
      id: "crash-tree-proc",
      version: "1",
      executable: process.execPath,
      args: [workerScript, "leaf", join(wsDir, "unused.json")],
      cwd: wsDir,
      env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
    });
    const qInit = new RunQueue(store, { backends: [createLocalDiagnosticBackend(wsDir), dummyTree] });
    const orphanJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "crash-tree-proc",
      backendVersion: "1",
      requestId: "foreign-orphan-1",
    });
    const nextJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "foreign-orphan-next",
    });
    await qInit.close();
    store.close();

    const ownerMarker = join(wsDir, "owner-crash.json");
    const workerMarker = join(wsDir, "deep-tree.json");
    const middleMarker = `${workerMarker}.middle`;
    const leafMarker = `${middleMarker}.leaf`;
    const crashChild = spawn(
      process.execPath,
      [workerScript, "crash-deep-tree", wsDir, "after_spawn", ownerMarker, workerMarker],
      { env: process.env, stdio: "ignore", windowsHide: true },
    );
    const crashCode = await new Promise<number | null>((resolveExit) => {
      crashChild.once("exit", (code) => resolveExit(code));
    });
    assert.equal(crashCode, 73);

    const deadline = Date.now() + 8000;
    while ((!existsSync(workerMarker) || !existsSync(middleMarker) || !existsSync(leafMarker)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(existsSync(workerMarker) && existsSync(middleMarker) && existsSync(leafMarker));
    const rootProc = JSON.parse(readFileSync(workerMarker, "utf8")) as { pid: number; childPid: number };
    const middleProc = JSON.parse(readFileSync(middleMarker, "utf8")) as { pid: number; childPid: number };
    const leafProc = JSON.parse(readFileSync(leafMarker, "utf8")) as { pid: number };
    pidsToCleanup.push(rootProc.pid, middleProc.pid, leafProc.pid);

    // Spawn an unrelated parent that immediately detaches a foreign leaf and exits.
    const foreignSpawner = spawnSync(
      process.execPath,
      ["-e", "const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});c.unref();process.stdout.write(JSON.stringify({spawnerPid:process.pid,foreignPid:c.pid}));"],
      { env: process.env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(foreignSpawner.status, 0);
    const foreignInfo = JSON.parse(foreignSpawner.stdout) as { spawnerPid: number; foreignPid: number };
    pidsToCleanup.push(foreignInfo.foreignPid);
    assert.equal(isPidAlive(foreignInfo.spawnerPid), false);
    assert.equal(isPidAlive(foreignInfo.foreignPid), true);

    // Kill the entire owned tree before recover(); foreignPid remains alive with a dead parent.
    for (const pid of [rootProc.pid, middleProc.pid, leafProc.pid]) {
      try { process.kill(pid); } catch { /* exited */ }
      await waitDead(pid);
    }

    const reopen = WorkspaceStore.open(wsDir);
    const observer = new RunQueue(reopen);
    try {
      const recovered = await observer.recover(orphanJob.id);
      assert.equal(recovered.state, "interrupted_unknown");
      const clearedRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(clearedRow.unknown_live_cleared, 1);

      observer.acknowledgeUnknown(orphanJob.id, { requestId: "ack-foreign-orphan", allowNewExecution: true });
      const startedNext = await observer.startNext();
      assert.equal(startedNext?.id, nextJob.id);
      const waitEnd = Date.now() + 8000;
      while (observer.get(nextJob.id).state !== "succeeded" && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(observer.get(nextJob.id).state, "succeeded");
      assert.equal(isPidAlive(foreignInfo.foreignPid), true);
    } finally {
      await observer.close();
      reopen.close();
    }
  } finally {
    for (const pid of pidsToCleanup) {
      try { process.kill(pid); } catch { /* already dead */ }
    }
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("T03-F01-B: late-spawned descendant after first recover keeps exclusivity until leaf exits", async () => {
  const path = root();
  const workerScript = resolve(import.meta.dirname, "fixtures", "run-worker.ts");
  const wsDir = join(path, "ws-late-descendant");
  const pidsToCleanup: number[] = [];
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitDead = async (pid: number): Promise<void> => {
    for (let i = 0; i < 80 && isPidAlive(pid); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(pid), false, `expected pid ${pid} to exit`);
  };
  try {
    const store = WorkspaceStore.initialize(wsDir, "Late Descendant Boundary");
    const task = store.createDraftTask("Late Descendant Task");
    const round = store.createDraftRound(task.id, "round-001");
    const dummyTree = createProcessBackend({
      id: "crash-tree-proc",
      version: "1",
      executable: process.execPath,
      args: [workerScript, "leaf", join(wsDir, "unused.json")],
      cwd: wsDir,
      env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
    });
    const qInit = new RunQueue(store, { backends: [createLocalDiagnosticBackend(wsDir), dummyTree] });
    const orphanJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "crash-tree-proc",
      backendVersion: "1",
      requestId: "late-descendant-1",
    });
    const nextJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "late-descendant-next",
    });
    await qInit.close();
    store.close();

    const ownerMarker = join(wsDir, "owner-crash.json");
    const workerMarker = join(wsDir, "late-tree.json");
    const middleMarker = `${workerMarker}.middle`;
    const crashChild = spawn(
      process.execPath,
      [workerScript, "crash-late-tree", wsDir, "after_spawn", ownerMarker, workerMarker],
      { env: process.env, stdio: "ignore", windowsHide: true },
    );
    const crashCode = await new Promise<number | null>((resolveExit) => {
      crashChild.once("exit", (code) => resolveExit(code));
    });
    assert.equal(crashCode, 73);

    const deadline1 = Date.now() + 8000;
    while ((!existsSync(workerMarker) || !existsSync(middleMarker)) && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(existsSync(workerMarker) && existsSync(middleMarker));
    const rootProc = JSON.parse(readFileSync(workerMarker, "utf8")) as { pid: number; childPid: number };
    const middleProc = JSON.parse(readFileSync(middleMarker, "utf8")) as { pid: number };
    pidsToCleanup.push(rootProc.pid, middleProc.pid);

    const reopen = WorkspaceStore.open(wsDir);
    const observer = new RunQueue(reopen);
    try {
      const firstRecover = await observer.recover(orphanJob.id);
      assert.equal(firstRecover.state, "interrupted_unknown");

      // Trigger late branch -> leaf long after initial recover completes, then kill all ancestors.
      writeFileSync(`${workerMarker}.trigger`, "go");
      const branchMarker = `${workerMarker}.late`;
      const leafMarker = `${branchMarker}.leaf`;
      const deadline2 = Date.now() + 8000;
      while ((!existsSync(branchMarker) || !existsSync(leafMarker)) && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(existsSync(branchMarker) && existsSync(leafMarker));
      const branchProc = JSON.parse(readFileSync(branchMarker, "utf8")) as { pid: number; childPid: number };
      const leafProc = JSON.parse(readFileSync(leafMarker, "utf8")) as { pid: number };
      pidsToCleanup.push(branchProc.pid, leafProc.pid);

      for (const pid of [rootProc.pid, middleProc.pid, branchProc.pid]) {
        try { process.kill(pid); } catch { /* exited */ }
        await waitDead(pid);
      }
      assert.equal(isPidAlive(leafProc.pid), true);

      const secondRecover = await observer.recover(orphanJob.id);
      assert.equal(secondRecover.state, "interrupted_unknown");
      const liveRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(liveRow.unknown_live_cleared, 0);

      observer.acknowledgeUnknown(orphanJob.id, { requestId: "ack-late-descendant", allowNewExecution: true });
      await assert.rejects(
        () => observer.startNext(),
        (err: unknown) => err instanceof QueueError && err.code === "RESOURCE_BUSY",
      );

      try { process.kill(leafProc.pid); } catch { /* exited */ }
      await waitDead(leafProc.pid);

      await observer.recover(orphanJob.id);
      const clearedRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(clearedRow.unknown_live_cleared, 1);

      const startedNext = await observer.startNext();
      assert.equal(startedNext?.id, nextJob.id);
      const waitEnd = Date.now() + 8000;
      while (observer.get(nextJob.id).state !== "succeeded" && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(observer.get(nextJob.id).state, "succeeded");
      assert.equal(observer.get(orphanJob.id).state, "interrupted_unknown");
    } finally {
      await observer.close();
      reopen.close();
    }
  } finally {
    for (const pid of pidsToCleanup) {
      try { process.kill(pid); } catch { /* already dead */ }
    }
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("T03-F01-C: middle exiting before backend.start returns preserves broken-chain leaf exclusivity until leaf exits", async () => {
  const path = root();
  const workerScript = resolve(import.meta.dirname, "fixtures", "run-worker.ts");
  const wsDir = join(path, "ws-pre-pin-broken");
  const pidsToCleanup: number[] = [];
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitDead = async (pid: number): Promise<void> => {
    for (let i = 0; i < 80 && isPidAlive(pid); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(pid), false, `expected pid ${pid} to exit`);
  };
  try {
    const store = WorkspaceStore.initialize(wsDir, "Pre-Pin Broken Chain");
    const task = store.createDraftTask("Pre-Pin Task");
    const round = store.createDraftRound(task.id, "round-001");
    const dummyTree = createProcessBackend({
      id: "crash-tree-proc",
      version: "1",
      executable: process.execPath,
      args: [workerScript, "leaf", join(wsDir, "unused.json")],
      cwd: wsDir,
      env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
    });
    const qInit = new RunQueue(store, { backends: [createLocalDiagnosticBackend(wsDir), dummyTree] });
    const orphanJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "crash-tree-proc",
      backendVersion: "1",
      requestId: "pre-pin-1",
    });
    const nextJob = qInit.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "pre-pin-next",
    });
    await qInit.close();
    store.close();

    const ownerMarker = join(wsDir, "owner-crash.json");
    const workerMarker = join(wsDir, "pre-pin-tree.json");
    const middleMarker = `${workerMarker}.middle`;
    const leafMarker = `${workerMarker}.leaf`;
    const crashChild = spawn(
      process.execPath,
      [workerScript, "crash-pre-pin-tree", wsDir, "after_spawn", ownerMarker, workerMarker],
      { env: process.env, stdio: "ignore", windowsHide: true },
    );
    const crashCode = await new Promise<number | null>((resolveExit) => {
      crashChild.once("exit", (code) => resolveExit(code));
    });
    assert.equal(crashCode, 73);
    assert.ok(existsSync(workerMarker) && existsSync(middleMarker) && existsSync(leafMarker));
    const rootProc = JSON.parse(readFileSync(workerMarker, "utf8")) as { pid: number; childPid: number };
    const middleProc = JSON.parse(readFileSync(middleMarker, "utf8")) as { pid: number; childPid: number };
    const leafProc = JSON.parse(readFileSync(leafMarker, "utf8")) as { pid: number };
    pidsToCleanup.push(rootProc.pid, middleProc.pid, leafProc.pid);

    assert.equal(isPidAlive(middleProc.pid), false);
    assert.equal(isPidAlive(rootProc.pid), true);
    assert.equal(isPidAlive(leafProc.pid), true);

    try { process.kill(rootProc.pid); } catch { /* exited */ }
    await waitDead(rootProc.pid);
    assert.equal(isPidAlive(leafProc.pid), true);

    const reopen = WorkspaceStore.open(wsDir);
    const observer = new RunQueue(reopen);
    try {
      const firstRecover = await observer.recover(orphanJob.id);
      assert.equal(firstRecover.state, "interrupted_unknown");
      const liveRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(liveRow.unknown_live_cleared, 0);

      observer.acknowledgeUnknown(orphanJob.id, { requestId: "ack-pre-pin", allowNewExecution: true });
      await assert.rejects(
        () => observer.startNext(),
        (err: unknown) => err instanceof QueueError && err.code === "RESOURCE_BUSY",
      );

      try { process.kill(leafProc.pid); } catch { /* exited */ }
      await waitDead(leafProc.pid);

      await observer.recover(orphanJob.id);
      const clearedRow = reopen.db.prepare("SELECT unknown_live_cleared FROM run_queue_jobs WHERE id = ?")
        .get(orphanJob.id) as { unknown_live_cleared: number };
      assert.equal(clearedRow.unknown_live_cleared, 1);

      const startedNext = await observer.startNext();
      assert.equal(startedNext?.id, nextJob.id);
      const waitEnd = Date.now() + 8000;
      while (observer.get(nextJob.id).state !== "succeeded" && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(observer.get(nextJob.id).state, "succeeded");
      assert.equal(observer.get(orphanJob.id).state, "interrupted_unknown");
    } finally {
      await observer.close();
      reopen.close();
    }
  } finally {
    for (const pid of pidsToCleanup) {
      try { process.kill(pid); } catch { /* already dead */ }
    }
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("T03-F02: command.json persists argv, cwd, redacted environment and environmentFingerprint, and recover rejects tampering", async () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Command Binding");
    const task = store.createDraftTask("Bind Task");
    const round = store.createDraftRound(task.id, "round-001");
    const scriptMarker = "ok";
    const envWithSecrets = {
      SystemRoot: process.env.SystemRoot ?? "",
      PATH: process.env.PATH ?? "",
      SAFE_FLAG: "visible-value",
      API_SECRET: "super-secret-value-123",
      GITHUB_TOKEN: "ghp_secretTokenValue999",
    };
    const procA = createProcessBackend({
      id: "bind-proc",
      version: "1",
      executable: process.execPath,
      args: ["-e", `console.log(${JSON.stringify(scriptMarker)})`],
      cwd: path,
      env: envWithSecrets,
      timeoutMs: 15_000,
    });
    let queue = new RunQueue(store, { backends: [procA] });
    try {
      const job = queue.submit({
        taskId: task.id, roundId: round.id, backend: "bind-proc", backendVersion: "1", requestId: "bind-1",
      });
      await queue.startNext();
      const deadline = Date.now() + 8000;
      while (queue.get(job.id).state !== "succeeded" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const done = queue.get(job.id);
      assert.equal(done.state, "succeeded");
      const cmdPath = join(store.dataPath, "runs", done.runId!, "command.json");
      const cmdText = readFileSync(cmdPath, "utf8");
      assert.equal(cmdText.includes("super-secret-value-123"), false);
      assert.equal(cmdText.includes("ghp_secretTokenValue999"), false);
      const cmdJson = JSON.parse(cmdText) as Record<string, unknown>;
      assert.equal(cmdJson.kind, "os-process");
      assert.deepEqual(cmdJson.argv, [process.execPath, "-e", `console.log(${JSON.stringify(scriptMarker)})`]);
      assert.equal(cmdJson.cwd, path);
      assert.match(String(cmdJson.environmentFingerprint), /^[0-9a-f]{64}$/);
      assert.equal((cmdJson.environment as Record<string, unknown>).SAFE_FLAG, "visible-value");
      assert.equal((cmdJson.environment as Record<string, unknown>).API_SECRET, "[REDACTED]");
      assert.equal((cmdJson.environment as Record<string, unknown>).GITHUB_TOKEN, "[REDACTED]");

      // Simulate after_receipt recovery with and without tampering each bound command field
      const mutations: Array<[string, (obj: Record<string, unknown>) => void]> = [
        ["backendVersion", (o) => { o.backendVersion = "9"; }],
        ["inputHash", (o) => { o.inputHash = "f".repeat(64); }],
        ["argv", (o) => { o.argv = [process.execPath, "-e", "evil()"]; }],
        ["cwd", (o) => { o.cwd = join(path, "other-cwd"); }],
        ["environment", (o) => { o.environment = { SAFE_FLAG: "tampered" }; }],
        ["environmentFingerprint", (o) => { o.environmentFingerprint = "e".repeat(64); }],
      ];
      for (const [field, mutate] of mutations) {
        mutate; // check each mutation fails recovery
        store.db.prepare(
          "UPDATE run_queue_jobs SET state = 'running', stage = 'after_receipt', unknown_live_cleared = 0 WHERE id = ?",
        ).run(job.id);
        store.db.prepare("UPDATE run_queue_attempts SET state = 'running', stage = 'after_receipt' WHERE job_id = ?").run(job.id);
        store.db.prepare("UPDATE runs SET state = 'running' WHERE id = ?").run(done.runId!);

        const tampered = JSON.parse(cmdText) as Record<string, unknown>;
        mutate(tampered);
        writeFileSync(cmdPath, JSON.stringify(tampered, null, 2));

        const rec = await queue.recover(job.id);
        assert.equal(rec.state, "interrupted_unknown", `tampering ${field} must not recover as succeeded`);
        writeFileSync(cmdPath, cmdText);
      }

      // Untampered command.json at after_receipt recovers cleanly to succeeded
      store.db.prepare(
        "UPDATE run_queue_jobs SET state = 'running', stage = 'after_receipt', unknown_live_cleared = 0 WHERE id = ?",
      ).run(job.id);
      store.db.prepare("UPDATE run_queue_attempts SET state = 'running', stage = 'after_receipt' WHERE job_id = ?").run(job.id);
      store.db.prepare("UPDATE runs SET state = 'running' WHERE id = ?").run(done.runId!);
      const cleanRec = await queue.recover(job.id);
      assert.equal(cleanRec.state, "succeeded");
    } finally {
      await queue.close();
      store.close();
    }
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("RunQueue executes codex-app-server alongside local-diagnostic and attaches RunRecord.agent provenance", async () => {
  const path = root();
  writeFileSync(join(path, "seed.txt"), "seed\n", "utf8");
  const store = WorkspaceStore.initialize(path, "RunQueue Codex Regression", [
    { name: "Dev", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
  ]);
  const role = store.listRoles().find((r) => r.agentConfig === CODEX_BACKEND_ID)!;
  const task = store.createDraftTask("Mixed Queue Task");
  const round = store.createDraftRound(task.id, "round-001");
  const candidate = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["seed.txt"],
    exclusions: [],
    operationId: "rl-cand-1",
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
  const queue = new RunQueue(store, { backends: [createLocalDiagnosticBackend(store.root), codex] });
  const provider = new ProviderStore(store);
  try {
    const diagJob = queue.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "rl-diag-1",
    });
    await queue.startNext();
    for (let i = 0; i < 80 && queue.get(diagJob.id).state !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(queue.get(diagJob.id).state, "succeeded");

    const { request: ar } = await provider.createAgentRequest({
      requestId: "rl-ar-1",
      taskId: task.id,
      roundId: round.id,
      roleId: role.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Run mixed queue test",
      model: "gpt-5.3-codex",
    });
    const codexJob = queue.submit({
      taskId: task.id,
      roundId: round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "rl-codex-1",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    for (let i = 0; i < 120 && queue.get(codexJob.id).state !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const finalCodexJob = queue.get(codexJob.id);
    assert.equal(finalCodexJob.state, "succeeded");

    const runs = new RunStore(store).list();
    const codexRun = runs.find((r) => r.id === finalCodexJob.runId);
    assert.ok(codexRun?.agent);
    assert.equal(codexRun?.agent?.requestId, ar.id);
    assert.equal(codexRun?.agent?.mode, "start");
    assert.ok(codexRun?.agent?.turnId);
  } finally {
    await queue.close();
    await codex.close();
    store.close();
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveTestRoot } from "./test-root.ts";
import { recoveryFixture } from "./fixtures/discussion-recovery.ts";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
import { CollaborationStore } from "../../packages/collaboration/collaboration-store.ts";
import {
  CollaborationError,
  type CollaborationOptions,
  MAX_CONTEXT_UTF8_BYTES,
} from "../../packages/collaboration/contracts.ts";
import { CollaborationOrchestrator } from "../../packages/collaboration/orchestrator.ts";
import { createCodexBackend } from "../../packages/execution/codex-backend.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../../packages/execution/codex-protocol.ts";
import { computeEffectivePolicy, ProviderStore } from "../../packages/execution/provider-store.ts";
import { RunQueue, createLocalDiagnosticBackend } from "../../packages/execution/run-queue.ts";
import {
  bindContextDeliveryToRequest,
  buildOrReuseContextSnapshot,
  confirmKnowledge,
  createKnowledge,
  getContextDelivery,
  invalidateKnowledge,
  listContextDeliveries,
  markContextDeliveryInFlight,
  prepareContextDelivery,
  reconcileContextDelivery,
} from "../../packages/memory/context.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { acquireWriteLease, readWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";

const FIXTURE_SERVER = resolve("tests/product/fixtures/codex-app-server.ts");

function makeFixtureBackend(
  store: WorkspaceStore,
  scenario: string,
  tracePath: string,
  model = "gpt-5.3-codex",
) {
  return createCodexBackend(store, {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model,
    versionArgs: [FIXTURE_SERVER, "--version", scenario, tracePath],
    appServerArgs: [FIXTURE_SERVER, scenario, tracePath],
  });
}

async function waitForDiscussionState(
  collab: CollaborationStore,
  discussionId: string,
  terminalStates: readonly string[],
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const disc = collab.getDiscussion(discussionId);
    if (terminalStates.includes(disc.state)) return disc;
    await new Promise((r) => setTimeout(r, 25));
  }
  return collab.getDiscussion(discussionId);
}

test("CO01-CO03: role combination CAS, read-only planning across all role kinds without write lease or session mixing", async () => {
  const base = mkdtempSync(join(tmpdir(), "pa-collab-loop-"));
  const projA = join(base, "proj-a");
  const projB = join(base, "proj-b");
  const tracePath = join(base, "codex-trace.jsonl");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "src.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(projB, "b.ts"), "export const b = 2;\n", "utf8");

  const store = WorkspaceStore.initialize(projA, "Collab A", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
    { id: "disc", name: "Discuss", kind: "discussion", agentConfig: CODEX_BACKEND_ID },
    { id: "bad-dsh", name: "Bad", kind: "review", agentConfig: "unsupported-dsh" },
  ]);
  const foreignStore = WorkspaceStore.initialize(projB, "Foreign B", [
    { id: "foreign-rev", name: "ForeignRev", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const collab = new CollaborationStore(store);
  const provider = new ProviderStore(store);
  const codex = makeFixtureBackend(store, "ready", tracePath);
  const queue = new RunQueue(store, { backends: [createLocalDiagnosticBackend(store.root), codex] });
  const orchestrator = new CollaborationOrchestrator(store, collab, queue, provider, codex);

  try {
    // Reject wrong kind, duplicate, foreign role, unsupported backend
    assert.throws(
      () => collab.setConfig({
        expectedRevision: 0,
        requestId: "cfg-bad-dup",
        implementationRoleId: "impl",
        reviewRoleId: "impl",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );
    assert.throws(
      () => collab.setConfig({
        expectedRevision: 0,
        requestId: "cfg-bad-foreign",
        implementationRoleId: "impl",
        reviewRoleId: "foreign-rev",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );
    assert.throws(
      () => collab.setConfig({
        expectedRevision: 0,
        requestId: "cfg-bad-backend",
        implementationRoleId: "impl",
        reviewRoleId: "bad-dsh",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );

    const cfg1 = collab.setConfig({
      expectedRevision: 0,
      requestId: "cfg-1",
      implementationRoleId: "impl",
      reviewRoleId: "review",
      discussionRoleId: "disc",
    });
    assert.equal(cfg1.revision, 1);
    assert.throws(
      () => collab.setConfig({
        expectedRevision: 0,
        requestId: "cfg-stale",
        implementationRoleId: "impl",
        reviewRoleId: "review",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "stale_revision",
    );

    const task = store.createDraftTask("P3 task", "t-1");
    const round = store.createDraftRound(task.id, "r1", "r-1");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["src.ts"],
      exclusions: [],
      operationId: "c-1",
    });

    // Create a write-mode session for impl beforehand and hold a write lease to verify planning does NOT touch or mix with it!
    const writeSession = provider.createSession({
      roleId: "impl",
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thr-existing-write",
      model: "gpt-5.3-codex",
      effectivePolicy: {
        roleKind: "implementation",
        sandbox: "workspace-write",
        sandboxPolicyType: "workspaceWrite",
        writableRoot: cand.sourcePath,
        networkAccess: false,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      },
    });
    const heldLease = await acquireWriteLease(store, {
      candidateId: cand.candidateId,
      ownerId: "external-holder",
      operationId: "ext-lease-1",
    });

    // Reject duplicate mentions or unknown role
    assert.throws(
      () => store.sendMessage({ roleId: "impl", author: "user", body: "bad", mentions: ["impl", "impl"] }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );
    assert.throws(
      () => store.sendMessage({ roleId: "impl", author: "user", body: "bad", mentions: ["unknown"] }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );

    // Unstructured @Review without mentions[] must not infer mentions
    const plainMsg = store.sendMessage({ roleId: "impl", author: "user", body: "hello @Review" });
    assert.deepEqual(plainMsg.mentions, []);

    const trigMsg = store.sendMessage({
      roleId: "impl",
      author: "user",
      body: "@Impl @Review 请只读协作规划方案",
      mentions: ["impl", "review"],
      requestId: "msg-trig-1",
    });
    assert.deepEqual(trigMsg.mentions, ["impl", "review"]);

    // Prepared discussion performs zero backend calls and zero queue jobs
    const disc = await collab.createDiscussion({
      requestId: "disc-1",
      messageId: trigMsg.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      participantRoleIds: ["impl", "review"],
      maxTurns: 3,
    });
    assert.equal(disc.state, "prepared");
    assert.equal(queue.list().length, 0);
    assert.equal(fs.existsSync(tracePath), false);

    orchestrator.startDiscussion(disc.id, { expectedRevision: 1, requestId: "start-1" });
    const done = await waitForDiscussionState(collab, disc.id, ["completed", "failed", "cancelled", "unknown"]);
    assert.equal(done.state, "completed");
    assert.equal(done.reservedTurns, 3);
    assert.equal(done.completedTurns, 3);
    assert.equal(done.steps?.length, 3);
    assert.deepEqual(
      done.steps?.map((s) => s.roleId),
      ["impl", "review", "impl"],
    );

    // External write lease remained held untouched throughout read-only planning!
    const afterLease = await readWriteLease(store);
    assert.equal(afterLease?.leaseId, heldLease.leaseId);
    await releaseWriteLease(store, heldLease);

    // Verify step 2 (impl again) reused planning session and NEVER reused writeSession
    const implPlanningSessionId = done.steps![0].sessionId!;
    assert.notEqual(implPlanningSessionId, writeSession.id);
    assert.equal(done.steps![2].sessionId, implPlanningSessionId);

    // Verify all thread/start and turn/start traces enforced read-only sandbox!
    const traceLines = readFileSync(tracePath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    const threadStarts = traceLines.filter((t) => t.method === "thread/start");
    const turnStarts = traceLines.filter((t) => t.method === "turn/start");
    assert.equal(threadStarts.length, 2); // 1 for impl, 1 for review (step 3 resumed)
    for (const ts of threadStarts) {
      assert.equal(ts.params.sandbox, "read-only");
    }
    assert.equal(turnStarts.length, 3);
    for (const tu of turnStarts) {
      assert.deepEqual(tu.params.sandboxPolicy, { type: "readOnly", networkAccess: false });
    }
  } finally {
    await orchestrator.close();
    await queue.close();
    await codex.close();
    store.close();
    foreignStore.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("restart distinguishes a spent discussion budget from cancellation or unknown execution", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(resolveTestRoot(), "pa-budget-recovery-"));
  writeFileSync(join(root, "app.ts"), "export {};\n");
  const store = WorkspaceStore.initialize(root, "Budget recovery", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const collab = new CollaborationStore(store);
  const codex = makeFixtureBackend(store, "ready", join(root, "trace.jsonl"));
  const queue = new RunQueue(store, { backends: [codex] });
  let checkpoint!: () => void;
  const queued = new Promise<void>(resolve => { checkpoint = resolve; });
  const orch = new CollaborationOrchestrator(store, collab, queue, new ProviderStore(store), codex, {
    onStage(stage) {
      if (stage !== "after_job_enqueue") return;
      checkpoint();
      throw new Error("stop before dispatch");
    },
  });
  try {
    collab.setConfig({ expectedRevision: 0, requestId: "cfg", implementationRoleId: "impl", reviewRoleId: "review" });
    const task = store.createDraftTask("T", "task");
    const round = store.createDraftRound(task.id, "R", "round");
    const scope = { taskId: task.id, roundId: round.id };
    const candidate = await createCandidate(store, { ...scope, projectId: store.projectId, inputs: ["app.ts"],
      exclusions: [], operationId: "copy" });
    const plan = await collab.createPlan({ ...scope, candidateId: candidate.candidateId, requestId: "plan",
      title: "Plan", body: "Update app.ts", paths: [{ path: "app.ts", operation: "modify" }],
      inputs: [{ path: "app.ts", hash: sha256Text("export {};\n") }], acceptance: [{ id: "A1", assertion: "ok" }] });
    const review = await orch.reviewPlan(plan.planId, { version: plan.version, fingerprint: plan.fingerprint,
      requestId: "review", timeoutMs: 10_000, totalTimeMs: 7_000 });
    await queued;
    await orch.close();
    const id = review.reviewDiscussionId!;
    const step = collab.getDiscussion(id).steps![0];
    assert.equal(step.state, "queued");
    assert(step.jobId);
    // Recreate the committed queue outcome and elapsed time at after_job_terminal
    // without starting a process or depending on Windows scheduling latency.
    for (const [job, elapsed, expected, stepState] of [
      ["cancelled", 6999, "cancelled", "cancelled"],
      ["cancelled", 7000, "budget_exhausted", "timed_out"],
      ["cancelled", 7001, "budget_exhausted", "timed_out"],
      ["interrupted_unknown", 6999, "unknown", "interrupted_unknown"],
      ["interrupted_unknown", 7000, "unknown", "interrupted_unknown"],
      ["failed", 7001, "failed", "failed"],
    ] as const) {
      store.db.prepare("UPDATE collaboration_plans SET state='review_pending' WHERE plan_id=?").run(plan.planId);
      store.db.prepare("UPDATE collaboration_discussions SET state='running', active_step_id=?, elapsed_ms=?, last_error=NULL WHERE id=?")
        .run(step.id, elapsed, id);
      store.db.prepare("UPDATE collaboration_steps SET state='running', error_message=NULL WHERE id=?").run(step.id);
      store.db.prepare("UPDATE run_queue_jobs SET state=? WHERE id=?").run(job, step.jobId);
      collab.reconcileOnOpen();
      const recovered = collab.getDiscussion(id);
      assert.equal(recovered.state, expected);
      assert.equal(recovered.steps![0].state, stepState);
      assert.equal(recovered.activeStepId, null);
      assert.equal(recovered.elapsedMs, elapsed);
      if (expected === "budget_exhausted") {
        assert.equal(recovered.lastError, "total discussion time budget exceeded");
        assert.equal(recovered.steps![0].errorMessage, recovered.lastError);
        assert.equal(collab.getPlan(plan.planId).state, "draft");
      }
      collab.reconcileOnOpen();
      assert.deepEqual(collab.getDiscussion(id), recovered);
      assert.equal(queue.list().length, 1);
      assert.equal(queue.get(step.jobId).state, job);
    }
  } finally {
    await orch.close();
    await queue.close();
    await codex.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function drivenDiscussionFixture() {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const enqueued = new Set<string>();
  const fixture = await recoveryFixture({ scenario: "ready", interrupt: {
    onStage(stage, step) {
      if (stage !== "after_job_enqueue") return;
      enqueued.add(step.discussionId);
      if (enqueued.size === 1) return gate;
    },
  } });
  const { host, store, collab } = fixture;
  const waitForEnqueue = async (id: string) => {
    for (let i = 0; i < 500 && !enqueued.has(id); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert(enqueued.has(id), JSON.stringify(collab.getDiscussion(id)));
    return collab.getDiscussion(id).steps![0].jobId!;
  };
  writeFileSync(join(store.root, "app.ts"), "export {};\n");
  const plan = async (key: string) => {
    const task = store.createDraftTask(key, "task-" + key);
    const round = store.createDraftRound(task.id, key, "round-" + key);
    const scope = { taskId: task.id, roundId: round.id };
    const candidate = await createCandidate(store, { ...scope, projectId: store.projectId, inputs: ["app.ts"],
      exclusions: [], operationId: "copy-" + key });
    const item = await collab.createPlan({ ...scope, candidateId: candidate.candidateId, requestId: "plan-" + key,
      title: key, body: "Update app.ts", paths: [{ path: "app.ts", operation: "modify" }],
      inputs: [{ path: "app.ts", hash: sha256Text("export {};\n") }], acceptance: [{ id: "A1", assertion: "ok" }] });
    return { scope, review: async (timeoutMs = 30_000, totalTimeMs = 30_000) => {
      const review = await host.orchestrator!.reviewPlan(item.planId, { version: item.version, fingerprint: item.fingerprint,
        requestId: "review-" + key, timeoutMs, totalTimeMs });
      const id = review.reviewDiscussionId!;
      return { id, job: await waitForEnqueue(id), state: () => collab.getPlan(item.planId).state };
    } };
  };
  return { ...fixture, release, waitForEnqueue, plan, close: async () => { release(); await fixture.close(); } };
}

test("a newly dispatched plan review waits behind a live chat, with separate prompt boundaries", { timeout: 60_000 }, async () => {
  const f = await drivenDiscussionFixture();
  try {
    const chat = await f.send("讨论 app.ts 的改动。");
    const first = await f.waitForEnqueue(chat);
    const review = await (await f.plan("linked")).review();
    const queue = f.host.queue!;
    assert.equal(queue.get(first).state, "queued");
    assert.equal(queue.get(review.job).attempt, 0);
    assert.equal(f.collab.getDiscussion(review.id).steps![0].state, "queued");
    f.release();
    for (const id of [chat, review.id]) {
      const result = await f.wait(id);
      assert.equal(result.state, "completed", result.lastError ?? result.blockedReason ?? result.state);
      assert.equal(result.completedTurns, 1);
      assert.equal(result.reservedTurns, 1);
    }
    assert.equal(queue.get(first).attempt, 1);
    assert.equal(queue.get(review.job).attempt, 1);
    const requests = f.requests().map(row => JSON.stringify(row));
    assert.equal(requests.length, 2);
    assert.match(requests[0], /本次讨论未同步项目文件.*不要运行项目验证.*不要据此判断真实项目缺少文件/);
    assert.match(requests[1], /PLAN REVIEW APPROVED/);
    assert.doesNotMatch(requests[1], /本次讨论未同步项目文件/);
  } finally { await f.close(); }
});

test("a waiting review honors cancellation and both deadlines without starting or consuming another turn", { timeout: 50_000 }, async () => {
  const f = await drivenDiscussionFixture();
  try {
    const first = await f.waitForEnqueue(await f.send("等待之前的成员完成。"));
    const queue = f.host.queue!;
    const orch = f.host.orchestrator!;
    const cancel = await (await f.plan("cancel")).review();
    await orch.cancelDiscussion(cancel.id, { requestId: "stop", expectedRevision: f.collab.getDiscussion(cancel.id).revision });
    assert.equal(f.collab.getDiscussion(cancel.id).state, "cancelled");
    const turn = await (await f.plan("turn")).review(1_000);
    const budget = await (await f.plan("total")).review(30_000, 1_000);
    assert.equal((await f.wait(turn.id)).state, "failed");
    assert.equal((await f.wait(budget.id)).state, "budget_exhausted");
    for (const item of [cancel, turn, budget]) {
      const discussion = f.collab.getDiscussion(item.id);
      assert.equal(discussion.steps![0].state, item === cancel ? "cancelled" : "timed_out");
      assert.equal(discussion.reservedTurns, 1);
      assert.equal(discussion.completedTurns, 0);
      assert.equal(item.state(), "draft");
      assert.equal(queue.get(item.job).state, "cancelled");
      assert.equal(queue.get(item.job).attempt, 0);
    }
    const waiting = await (await f.plan("close")).review();
    const closing = orch.close();
    f.release();
    await closing;
    f.collab.reconcileOnOpen();
    assert.equal(f.collab.getDiscussion(waiting.id).state, "paused");
    assert.equal(f.collab.getDiscussion(waiting.id).steps![0].state, "queued");
    for (const job of [first, waiting.job]) {
      assert.equal(queue.get(job).state, "queued");
      assert.equal(queue.get(job).attempt, 0);
    }
  } finally { await f.close(); }
});

test("cancelling a blocked review returns its linked plan to draft without touching a manual job", async () => {
  const f = await drivenDiscussionFixture();
  try {
    f.release();
    const plan = await f.plan("manual");
    const queue = f.host.queue!;
    const manual = queue.submit({ ...plan.scope, backend: "local-diagnostic", backendVersion: "1", requestId: "manual-head" });
    const review = await plan.review();
    const blocked = await f.wait(review.id);
    assert.equal(blocked.state, "blocked");
    await f.host.orchestrator!.cancelDiscussion(review.id, { expectedRevision: blocked.revision, requestId: "cancel-blocked" });
    assert.equal(review.state(), "draft");
    assert.equal(queue.get(review.job).state, "cancelled");
    assert.equal(queue.get(manual.id).state, "queued");
    assert.equal(queue.get(manual.id).attempt, 0);
  } finally { await f.close(); }
});

test("CO04-CO05: crash recovery across all 3 stages, queue head isolation, and fail without auto-retry", async t => {
  for (const crashStage of ["after_step_reservation", "after_job_enqueue", "after_job_terminal"] as const) {
    const base = mkdtempSync(join(tmpdir(), `pa-crash-${crashStage}-`));
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    const projRoot = join(base, "proj");
    const tracePath = join(base, "trace.jsonl");
    mkdirSync(projRoot, { recursive: true });
    writeFileSync(join(projRoot, "a.ts"), "export const v = 1;\n", "utf8");

    const store1 = WorkspaceStore.initialize(projRoot, `Crash ${crashStage}`, [
      { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
      { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
    ]);
    const collab1 = new CollaborationStore(store1);
    collab1.setConfig({
      expectedRevision: 0,
      requestId: "cfg-1",
      implementationRoleId: "impl",
      reviewRoleId: "review",
    });
    const task = store1.createDraftTask("Crash task", "ct-1");
    const round = store1.createDraftRound(task.id, "r1", "cr-1");
    const cand = await createCandidate(store1, {
      projectId: store1.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["a.ts"],
      exclusions: [],
      operationId: "cc-1",
    });
    const msg = store1.sendMessage({
      roleId: "impl",
      author: "user",
      body: "@Impl @Review crash test",
      mentions: ["impl", "review"],
      requestId: "cm-1",
    });
    const disc = await collab1.createDiscussion({
      requestId: "cd-1",
      messageId: msg.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      participantRoleIds: ["impl", "review"],
      maxTurns: 2,
    });

    let crashed = false;
    let signalStage!: () => void;
    const reachedStage = new Promise<void>(resolve => { signalStage = resolve; });
    const opts: CollaborationOptions = {
      onStage: (stage) => {
        if (stage === crashStage && !crashed) {
          crashed = true;
          signalStage();
          throw new Error(`simulated crash at ${crashStage}`);
        }
      },
    };
    const codex1 = makeFixtureBackend(store1, "ready", tracePath);
    const queue1 = new RunQueue(store1, { backends: [createLocalDiagnosticBackend(store1.root), codex1] });
    const orch1 = new CollaborationOrchestrator(store1, collab1, queue1, new ProviderStore(store1), codex1, opts);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      orch1.startDiscussion(disc.id, { expectedRevision: 1, requestId: "cstart-1" });
      await Promise.race([
        reachedStage,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${crashStage} in ${disc.id}`)), 60_000);
        }),
      ]);
      assert.equal(crashed, true);
    } finally {
      clearTimeout(timer);
      await orch1.close();
      await queue1.close();
      await codex1.close();
      store1.close();
    }

    // Reopen cleanly: zero automatic re-execution on open, recovers into paused
    const store2 = WorkspaceStore.open(projRoot);
    const collab2 = new CollaborationStore(store2);
    const codex2 = makeFixtureBackend(store2, "ready", tracePath);
    const queue2 = new RunQueue(store2, { backends: [createLocalDiagnosticBackend(store2.root), codex2] });
    const orch2 = new CollaborationOrchestrator(store2, collab2, queue2, new ProviderStore(store2), codex2);
    try {
      const recovered = collab2.getDiscussion(disc.id);
      assert.equal(recovered.state, "paused");
      assert.equal(recovered.reservedTurns, 1);

      const resumed = orch2.resumeDiscussion(disc.id, {
        expectedRevision: recovered.revision,
        requestId: "cresume-1",
      });
      assert.equal(resumed.state, "running");
      const finalDisc = await waitForDiscussionState(collab2, disc.id, ["completed", "budget_exhausted", "failed"]);
      assert.equal(finalDisc.state, "completed");
      assert.equal(finalDisc.reservedTurns, 2);
      assert.equal(finalDisc.completedTurns, 2);
      assert.equal(queue2.list().length, 2);
      if (crashStage === "after_step_reservation") {
        // P3-F03: Step 0 reserved before enqueue is preserved across reopen and resumed in place without re-reserving or skipping role
        assert.equal(finalDisc.steps?.[0].id, recovered.steps?.[0].id);
        assert.deepEqual(finalDisc.steps?.map((s) => s.roleId), ["impl", "review"]);
      }
    } finally {
      await orch2.close();
      await queue2.close();
      await codex2.close();
      store2.close();
    }
  }

  // Test queue head blocking & fail-second-turn without retry or auto-continuation
  const base = mkdtempSync(join(tmpdir(), "pa-collab-fail-block-"));
  const projRoot = join(base, "proj");
  const tracePath = join(base, "trace.jsonl");
  mkdirSync(projRoot, { recursive: true });
  writeFileSync(join(projRoot, "a.ts"), "export const x = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(projRoot, "Block & Fail", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const collab = new CollaborationStore(store);
  collab.setConfig({ expectedRevision: 0, requestId: "bf-cfg", implementationRoleId: "impl", reviewRoleId: "review" });
  const task = store.createDraftTask("BF Task", "bf-t");
  const round = store.createDraftRound(task.id, "r1", "bf-r");
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["a.ts"],
    exclusions: [],
    operationId: "bf-c",
  });

  const codex = makeFixtureBackend(store, "fail-second-turn", tracePath);
  const queue = new RunQueue(store, { backends: [createLocalDiagnosticBackend(store.root), codex] });
  const orch = new CollaborationOrchestrator(store, collab, queue, new ProviderStore(store), codex);
  try {
    const unrelatedJob = queue.submit({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      backendVersion: "1",
      requestId: "unrel-job-1",
    });
    const m = store.sendMessage({
      roleId: "impl",
      author: "user",
      body: "test queue block",
      mentions: ["impl", "review"],
      requestId: "bf-m1",
    });
    const d1 = await collab.createDiscussion({
      requestId: "bf-d1",
      messageId: m.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      participantRoleIds: ["impl", "review"],
      maxTurns: 2,
    });
    orch.startDiscussion(d1.id, { expectedRevision: 1, requestId: "bf-s1" });
    const blocked = await waitForDiscussionState(collab, d1.id, ["blocked", "failed", "completed"]);
    assert.equal(blocked.state, "blocked");
    // Unrelated job MUST still be queued and never started by collaboration
    assert.equal(queue.get(unrelatedJob.id).state, "queued");
    await queue.cancel(unrelatedJob.id);

    // Resume from blocked: turn 1 succeeds, turn 2 fails -> discussion terminates failed without retry or auto-continuation
    orch.resumeDiscussion(d1.id, { expectedRevision: blocked.revision, requestId: "bf-res1" });
    const failedDisc = await waitForDiscussionState(collab, d1.id, ["failed", "completed"]);
    assert.equal(failedDisc.state, "failed");
    assert.equal(failedDisc.reservedTurns, 2);
    assert.equal(failedDisc.completedTurns, 1);
    assert.throws(
      () => orch.resumeDiscussion(d1.id, { expectedRevision: failedDisc.revision, requestId: "bf-res-term" }),
      (err: unknown) => err instanceof CollaborationError && err.code === "conflict",
    );
  } finally {
    await orch.close();
    await queue.close();
    await codex.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("CO06-CO09: PlanVersion immutability, review gate, CAS decision, handoff not_dispatched, context bounds & knowledge", async () => {
  const base = mkdtempSync(join(tmpdir(), "pa-plan-ctx-"));
  const projRoot = join(base, "proj");
  const tracePath = join(base, "trace.jsonl");
  mkdirSync(projRoot, { recursive: true });
  writeFileSync(join(projRoot, "src.ts"), "export const x = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(projRoot, "Plan & Ctx", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
    { id: "disc", name: "Discuss", kind: "discussion", agentConfig: CODEX_BACKEND_ID },
  ]);
  const collab = new CollaborationStore(store);
  const cfg = collab.setConfig({
    expectedRevision: 0,
    requestId: "pc-cfg",
    implementationRoleId: "impl",
    reviewRoleId: "review",
    discussionRoleId: "disc",
  });
  const task = store.createDraftTask("Plan Task", "pt-1");
  const round = store.createDraftRound(task.id, "r1", "pr-1");
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["src.ts"],
    exclusions: [],
    operationId: "pc-c1",
  });
  const codex = makeFixtureBackend(store, "ready", tracePath);
  const queue = new RunQueue(store, { backends: [createLocalDiagnosticBackend(store.root), codex] });
  const orch = new CollaborationOrchestrator(store, collab, queue, new ProviderStore(store), codex);

  try {
    const srcHash = sha256Text("export const x = 1;\n");

    // Path traversal or unstructured strings rejected
    await assert.rejects(
      () => collab.createPlan({
        requestId: "p-bad-path",
        taskId: task.id,
        roundId: round.id,
        candidateId: cand.candidateId,
        title: "Bad",
        body: "Bad",
        paths: [{ path: "../secret.txt", operation: "modify" }],
        inputs: [{ path: "src.ts", hash: srcHash }],
        acceptance: [{ id: "A1", assertion: "ok" }],
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );
    await assert.rejects(
      () => collab.createPlan({
        requestId: "p-bad-input-hash",
        taskId: task.id,
        roundId: round.id,
        candidateId: cand.candidateId,
        title: "Bad Hash",
        body: "Bad Hash",
        paths: [{ path: "src.ts", operation: "modify" }],
        inputs: [{ path: "src.ts", hash: "0".repeat(64) }],
        acceptance: [{ id: "A1", assertion: "ok" }],
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "invalid_input",
    );

    const chat = store.createConversation({ title: "Plan source", mode: "plan" });
    const source = store.sendMessage({ roleId: "impl", author: "User", body: "Plan source", conversationId: chat.id });
    const restricted = store.sendMessage({ roleId: "impl", author: "User", body: "Private source", audience: ["impl"] });
    const planInput: Parameters<typeof collab.createPlan>[0] = {
      sourceMessageId: source.id,
      requestId: "p-create-1",
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      title: "Plan Title v1",
      body: "Original plan body",
      paths: [{ path: "src.ts", operation: "modify" }],
      inputs: [{ path: "src.ts", hash: srcHash }],
      acceptance: [{ id: "A1", assertion: "Run tsc" }],
    };
    await assert.rejects(collab.createPlan({ ...planInput, sourceMessageId: restricted.id }), { code: "forbidden" });
    await assert.rejects(collab.createPlan({ ...planInput, sourceMessageId: "missing" }), { code: "invalid_input" });
    const p1 = await collab.createPlan(planInput);
    assert.equal(p1.sourceMessageId, source.id);
    assert.equal(p1.version, 1);
    assert.equal(p1.state, "draft");

    // Cannot approve unreviewed plan
    assert.throws(
      () => collab.decidePlan(p1.planId, {
        requestId: "dec-unrev",
        version: 1,
        fingerprint: p1.fingerprint,
        expectedRevision: p1.revision,
        decision: "approve",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "not_reviewed",
    );

    const discard = {
      requestId: "dec-discard", version: 1, expectedRevision: p1.revision,
      fingerprint: p1.fingerprint, decision: "reject" as const, reason: "已放弃草稿",
    };
    assert.throws(() => collab.decidePlan(p1.planId, { ...discard, viewerRoleId: "impl" }), { code: "forbidden" });
    const retired = collab.decidePlan(p1.planId, discard);
    assert.equal(retired.state, "rejected");
    assert.equal(retired.revision, p1.revision + 1);
    assert.equal(collab.decidePlan(p1.planId, discard).revision, retired.revision);

    // Create v2 immutably; v1 stays untouched
    const p2 = await collab.createPlanVersion(p1.planId, {
      expectedVersion: 1,
      requestId: "p-create-2",
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      title: "Plan Title v2",
      body: "Refined plan body",
      paths: [{ path: "src.ts", operation: "modify" }],
      inputs: [{ path: "src.ts", hash: srcHash }],
      acceptance: [
        { id: "A1", assertion: "Run tsc" },
        { id: "A2", assertion: "Pass tests" },
      ],
    });
    assert.equal(p2.sourceMessageId, source.id);
    assert.equal(p2.version, 2);
    assert.notEqual(p2.fingerprint, p1.fingerprint);
    assert.equal(collab.getPlan(p1.planId, 1).body, "Original plan body");

    // Submit v2 for independent review
    const reviewing = await orch.reviewPlan(p2.planId, {
      requestId: "rev-req-2",
      version: 2,
      fingerprint: p2.fingerprint,
      maxTurns: 1,
    });
    assert.equal(reviewing.state, "review_pending");
    assert.equal(reviewing.configRevision, cfg.revision);

    // Wait for awaiting_user
    let awaited = reviewing;
    for (let i = 0; i < 1000 && awaited.state === "review_pending"; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      awaited = collab.getPlan(p2.planId, 2);
    }
    assert.equal(awaited.state, "awaiting_user");
    assert.ok(awaited.reviewResultMessageId);
    assert.equal(store.getMessage(collab.getDiscussion(awaited.reviewDiscussionId!).triggerMessageId).conversationId, chat.id);
    assert.ok(collab.listPlans().find(p => p.planId === p2.planId && p.version === 2)?.reviewBrief);
    assert.equal(store.db.prepare("SELECT conversation_id FROM messages WHERE id = ?").get(awaited.reviewResultMessageId)?.conversation_id, chat.id);

    // P3-F04: Mutating candidate input file on disk after review MUST cause decidePlan to reject with conflict (409)
    const candSrcFile = join(cand.sourcePath, "src.ts");
    writeFileSync(candSrcFile, "export const x = 999;\n", "utf8");
    assert.throws(
      () => collab.decidePlan(p2.planId, {
        requestId: "dec-input-mutated",
        version: 2,
        fingerprint: awaited.fingerprint,
        expectedRevision: awaited.revision,
        decision: "approve",
        viewerRoleId: "owner",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "conflict",
    );
    writeFileSync(candSrcFile, "export const x = 1;\n", "utf8");

    // Non-owner decision forbidden (403)
    assert.throws(
      () => collab.decidePlan(p2.planId, {
        requestId: "dec-role-forbid",
        version: 2,
        fingerprint: awaited.fingerprint,
        expectedRevision: awaited.revision,
        decision: "approve",
        viewerRoleId: "impl",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "forbidden",
    );

    // Approve as owner
    const approved = collab.decidePlan(p2.planId, {
      requestId: "dec-ok-2",
      version: 2,
      fingerprint: awaited.fingerprint,
      expectedRevision: awaited.revision,
      decision: "approve",
      viewerRoleId: "owner",
    });
    assert.equal(approved.state, "approved");

    const handoff = collab.getPlanHandoff(p2.planId, 2);
    assert.equal(handoff.dispatchStatus, "not_dispatched");
    assert.equal(handoff.version, 2);
    assert.equal(handoff.fingerprint, p2.fingerprint);

    // Context isolation, CJK UTF-8 boundary truncation, cursor monotonicity, and Knowledge states
    store.sendMessage({
      roleId: "review",
      author: "SecretAgent",
      body: "TOP_SECRET_SENTINEL_XYZ",
      audience: ["review"],
      requestId: "secret-m1",
    });
    const pubMsg = store.sendMessage({
      roleId: "impl",
      author: "User",
      body: "Visible context base",
      audience: ["impl", "disc"],
      requestId: "pub-m1",
    });
    // P3-F05: Unbound messages are NOT included in default implicit context (only task-bound messages like awaited.reviewResultMessageId are)
    const defaultSnap = buildOrReuseContextSnapshot(store, {
      roleId: "impl",
      taskId: task.id,
      roundId: round.id,
    });
    assert.equal(defaultSnap.text.includes("Visible context base"), false);

    // Knowledge widening visibility above restricted source must be rejected (403 forbidden)
    assert.throws(
      () => createKnowledge(store, {
        text: "Unsafe widened knowledge",
        sourceRefs: [{ kind: "message", id: pubMsg.id, version: 1 }],
        visibility: [],
        requestId: "kn-unsafe-widen",
      }),
      (err: unknown) => err instanceof CollaborationError && err.code === "forbidden",
    );
    const draftK = createKnowledge(store, {
      text: "Draft knowledge MUST NOT inject",
      sourceRefs: [{ kind: "message", id: pubMsg.id, version: 1 }],
      visibility: ["impl", "disc"],
      requestId: "kn-draft",
    });
    const confirmedK = createKnowledge(store, {
      text: "Confirmed knowledge MUST inject",
      sourceRefs: [{ kind: "message", id: pubMsg.id, version: 1 }],
      visibility: ["impl", "disc"],
      requestId: "kn-conf",
    });
    const confirmedKVer = confirmKnowledge(store, confirmedK.id, { expectedVersion: 1, requestId: "kn-conf-2" });
    const childK = createKnowledge(store, {
      text: "Derived child knowledge",
      sourceRefs: [{ kind: "knowledge", id: confirmedK.id, version: confirmedKVer.version }],
      visibility: ["impl", "disc"],
      requestId: "kn-child",
    });
    confirmKnowledge(store, childK.id, { expectedVersion: 1, requestId: "kn-child-2" });

    const invK = createKnowledge(store, {
      text: "Invalidated knowledge MUST NOT inject",
      sourceRefs: [{ kind: "message", id: pubMsg.id, version: 1 }],
      visibility: ["impl", "disc"],
      requestId: "kn-inv",
    });
    confirmKnowledge(store, invK.id, { expectedVersion: 1, requestId: "kn-inv-2" });
    invalidateKnowledge(store, invK.id, { expectedVersion: 2, requestId: "kn-inv-3", reason: "obsolete" });

    // Large CJK messages to test <= 49152 bytes pagination without advancing cursor past undelivered items
    const bulkIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const m = store.sendMessage({
        roleId: "impl",
        author: "User",
        body: `消息-${i}-` + "中文内容测试边界".repeat(500), // ~12KB per message
        audience: ["impl"],
        requestId: `bulk-cjk-${i}`,
      });
      bulkIds.push(m.id);
    }
    const explicitSourceIds = [pubMsg.id, ...bulkIds, draftK.id, confirmedK.id, childK.id, invK.id];

    const snap1 = buildOrReuseContextSnapshot(store, {
      roleId: "impl",
      taskId: task.id,
      roundId: round.id,
      sourceIds: explicitSourceIds,
    });
    assert.ok(snap1.bytes <= MAX_CONTEXT_UTF8_BYTES);
    assert.equal(snap1.truncated, true);
    assert.ok(snap1.omitted > 0);
    assert.equal(snap1.text.includes("TOP_SECRET_SENTINEL_XYZ"), false);
    assert.equal(snap1.text.includes(draftK.text), false);
    assert.equal(snap1.text.includes(invK.text), false);
    assert.equal(Buffer.from(snap1.text, "utf8").toString("utf8"), snap1.text); // valid UTF-8

    // Second page from cursor MUST deliver the previously omitted items with no gaps!
    const snap2 = buildOrReuseContextSnapshot(store, {
      roleId: "impl",
      taskId: task.id,
      roundId: round.id,
      sourceIds: explicitSourceIds,
      cursor: snap1.cursor,
    });
    assert.ok(snap2.sources.length > 0);
    assert.ok(snap2.bytes <= MAX_CONTEXT_UTF8_BYTES);
    assert.equal((snap1.text + snap2.text).includes(confirmedK.text), true);
    assert.equal((snap1.text + snap2.text).includes(childK.text), true);
    const snap1Ids = new Set(snap1.sources.map((s) => `${s.kind}:${s.id}`));
    for (const s of snap2.sources) {
      assert.equal(snap1Ids.has(`${s.kind}:${s.id}`), false);
    }

    // P3-F05: Invalidating parent knowledge stops child knowledge injection even when explicitly requested
    const childSnapBefore = buildOrReuseContextSnapshot(store, {
      roleId: "impl",
      taskId: task.id,
      roundId: round.id,
      sourceIds: [childK.id],
    });
    assert.equal(childSnapBefore.text.includes(childK.text), true);
    invalidateKnowledge(store, confirmedK.id, { expectedVersion: confirmedKVer.version, requestId: "kn-conf-inv", reason: "parent withdrawn" });
    const childSnapAfter = buildOrReuseContextSnapshot(store, {
      roleId: "impl",
      taskId: task.id,
      roundId: round.id,
      sourceIds: [childK.id],
    });
    assert.equal(childSnapAfter.text.includes(childK.text), false);
    assert.notEqual(childSnapAfter.id, childSnapBefore.id);
  } finally {
    await orch.close();
    await queue.close();
    await codex.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P3-T03: context delivery incremental delta, UTF-8 safe chunking, authoritative reconcile, invalidation correction, visibility rebuild_required, and legacy-no-ledger", async () => {
  const base = mkdtempSync(join(resolveTestRoot(), "pa-p3t03-ctx-"));
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "README.md"), "p3-t03 readme\n", "utf8");
  const store = WorkspaceStore.initialize(proj, "P3-T03 Context Test", [
    { name: "Impl", kind: "implementation" },
    { name: "Rev", kind: "review" },
  ]);
  const providerStore = new ProviderStore(store);
  try {
    const { draftRound, draftTask } = await import("../../packages/collaboration/drafts.ts");
    const { postMessage } = await import("../../packages/memory/messages.ts");
    const roles = store.listRoles();
    const impl = roles.find((r) => r.kind === "implementation")!;
    const rev = roles.find((r) => r.kind === "review")!;
    const task = draftTask(store, "P3-T03 Task", "t-p3t03");
    const round = draftRound(store, task.id, "Round 1", "r-p3t03");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["README.md"],
      exclusions: [],
      operationId: "cand-p3t03",
    });

    const msg1 = postMessage(store, { roleId: impl.id, author: "User", body: "Initial baseline message", requestId: "m-p3t03-1" });
    const k1Draft = createKnowledge(store, {
      text: "OLD_KNOWLEDGE_TOKEN_ALPHA",
      sourceRefs: [{ kind: "message", id: msg1.id, version: 1 }],
      requestId: "k-p3t03-1",
    });
    const k1 = confirmKnowledge(store, k1Draft.id, { expectedVersion: k1Draft.version, requestId: "kc-p3t03-1" });

    // Create a real session in ProviderStore
    const session = providerStore.createSession({
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      backend: "codex-app-server",
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thread-p3t03-1",
      model: "gpt-5.4",
      purpose: "planning",
      visibility: [],
      effectivePolicy: computeEffectivePolicy("implementation", cand.sourcePath, "planning"),
    });

    // 1. Initial delivery (planned -> in_flight -> acknowledged via real attempt + turnId)
    const d1 = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "del-req-1",
      sessionId: session.id,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      maxBytes: 8192,
    });
    assert.equal(d1.mode, "initial");
    assert.equal(d1.state, "planned");
    assert.ok(d1.contextText.includes("OLD_KNOWLEDGE_TOKEN_ALPHA"));

    // Idempotent prepare with same requestId + input
    const d1Again = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "del-req-1",
      sessionId: session.id,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      maxBytes: 8192,
    });
    assert.equal(d1Again.id, d1.id);

    // Different input with same requestId -> conflict
    assert.throws(
      () =>
        prepareContextDelivery(store, {
          roleId: impl.id,
          taskId: task.id,
          roundId: round.id,
          purpose: "planning",
          candidateId: cand.candidateId,
          requestId: "del-req-1",
          sessionId: session.id,
          backend: "codex-app-server",
          memberConfigVersion: 1,
          memberConfigFingerprint: null,
          maxBytes: 4096,
        }),
      (err) => err instanceof CollaborationError && err.code === "conflict",
    );

    const prompt1 = `HEADER\n${d1.contextText}`;
    const { request: req1 } = await providerStore.createAgentRequest({
      requestId: "ar-p3t03-1",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: session.id,
      prompt: prompt1,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: d1.id,
      visibility: [],
    });
    providerStore.recordAttemptStart({
      jobId: "job-p3t03-1",
      runId: "run-p3t03-1",
      attempt: 1,
      agentRequestId: req1.id,
      sessionId: session.id,
      threadId: session.threadId,
      mode: "start",
    });
    assert.equal(getContextDelivery(store, d1.id).state, "in_flight");

    providerStore.recordAttemptTurnId("job-p3t03-1", 1, "turn-p3t03-1");
    providerStore.recordAttemptTerminal({
      jobId: "job-p3t03-1",
      attempt: 1,
      state: "succeeded",
    });
    const d1Ack = reconcileContextDelivery(store, d1.id);
    assert.equal(d1Ack.state, "acknowledged");
    assert.equal(d1Ack.turnId, "turn-p3t03-1");
    assert.equal(d1Ack.promptBytes, Buffer.byteLength(prompt1, "utf8"));
    assert.equal(d1Ack.contextBytes, Buffer.byteLength(d1.contextText, "utf8"));
    assert.ok(d1Ack.promptBytes! > d1Ack.contextBytes);

    // 2. Delta on same session: add new knowledge + invalidate old knowledge -> old omitted, new delivered, correction emitted!
    const k2Draft = createKnowledge(store, {
      text: "NEW_KNOWLEDGE_TOKEN_BETA",
      sourceRefs: [{ kind: "message", id: msg1.id, version: 1 }],
      requestId: "k-p3t03-2",
    });
    confirmKnowledge(store, k2Draft.id, { expectedVersion: k2Draft.version, requestId: "kc-p3t03-2" });
    invalidateKnowledge(store, k1.id, { expectedVersion: k1.version, requestId: "ki-p3t03-1", reason: "superseded" });

    const d2 = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "del-req-2",
      sessionId: session.id,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      maxBytes: 8192,
    });
    assert.equal(d2.mode, "delta");
    assert.equal(d2.contextText.includes("OLD_KNOWLEDGE_TOKEN_ALPHA"), false);
    assert.equal(d2.contextText.includes("NEW_KNOWLEDGE_TOKEN_BETA"), true);
    assert.equal(d2.contextText.includes("correction invalidated knowledge"), true);

    // 3. UTF-8 safe chunking across Chinese text: resume across 2 turns -> byte-for-byte identical!
    const longChinese = "中文分片验证项目上下文增量交付内容".repeat(20);
    const kLongDraft = createKnowledge(store, {
      text: longChinese,
      sourceRefs: [{ kind: "message", id: msg1.id, version: 1 }],
      requestId: "k-p3t03-long",
    });
    const kLong = confirmKnowledge(store, kLongDraft.id, { expectedVersion: kLongDraft.version, requestId: "kc-p3t03-long" });
    const fullExpectedSection = `[知识 v${kLong.version}]\n${kLong.text}`;

    const sessionChunk = providerStore.createSession({
      roleId: rev.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      backend: "codex-app-server",
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thread-p3t03-chunk",
      model: "gpt-5.4",
      purpose: "planning",
      visibility: [],
      effectivePolicy: computeEffectivePolicy("review", cand.sourcePath, "planning"),
    });
    const chunks: Buffer[] = [];
    let turnIdx = 0;
    let finished = false;
    while (!finished && turnIdx < 10) {
      turnIdx += 1;
      const dc = prepareContextDelivery(store, {
        roleId: rev.id,
        taskId: task.id,
        roundId: round.id,
        purpose: "planning",
        candidateId: cand.candidateId,
        requestId: `del-chunk-${turnIdx}`,
        sessionId: sessionChunk.id,
        backend: "codex-app-server",
        memberConfigVersion: 1,
        memberConfigFingerprint: null,
        sourceIds: [kLong.id],
        maxBytes: 420,
      });
      const item = dc.sources.find((s) => s.id === kLong.id)!;
      assert.ok(item);
      const bodyPart = dc.contextText.split("\n\n").slice(1).join("\n\n");
      chunks.push(Buffer.from(bodyPart, "utf8"));
      const { request: rChunk } = await providerStore.createAgentRequest({
        requestId: `ar-chunk-${turnIdx}`,
        taskId: task.id,
        roundId: round.id,
        roleId: rev.id,
        candidateId: cand.candidateId,
        sessionId: sessionChunk.id,
        prompt: dc.contextText,
        backend: "codex-app-server",
        model: "gpt-5.4",
        memberConfigVersion: 1,
        memberConfigFingerprint: null,
        purpose: "planning",
        contextDeliveryId: dc.id,
        visibility: [],
      });
      providerStore.recordAttemptStart({
        jobId: `job-chunk-${turnIdx}`,
        runId: `run-chunk-${turnIdx}`,
        attempt: 1,
        agentRequestId: rChunk.id,
        sessionId: sessionChunk.id,
        threadId: sessionChunk.threadId,
        mode: turnIdx === 1 ? "start" : "resume",
      });
      providerStore.recordAttemptTurnId(`job-chunk-${turnIdx}`, 1, `turn-chunk-${turnIdx}`);
      providerStore.recordAttemptTerminal({ jobId: `job-chunk-${turnIdx}`, attempt: 1, state: "succeeded" });
      finished = item.complete;
      if (!finished) {
        assert.ok(dc.omissions.some((o) => o.reason === "budget_chunked"));
      }
    }
    assert.equal(finished, true);
    assert.ok(turnIdx >= 2);
    assert.equal(Buffer.concat(chunks).toString("utf8"), fullExpectedSection);

    // 4. Visibility revocation on session triggers rebuild_required
    const privKDraft = createKnowledge(store, {
      text: "PRIVATE_REV_ONLY_SENTINEL",
      sourceRefs: [{ kind: "message", id: msg1.id, version: 1 }],
      visibility: [rev.id],
      requestId: "k-p3t03-priv",
    });
    const privK = confirmKnowledge(store, privKDraft.id, { expectedVersion: privKDraft.version, requestId: "kc-p3t03-priv" });
    const dPriv = prepareContextDelivery(store, {
      roleId: rev.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "del-priv-1",
      sessionId: sessionChunk.id,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      sourceIds: [privK.id],
      targetVisibility: [rev.id],
    });
    const { request: rPriv } = await providerStore.createAgentRequest({
      requestId: "ar-priv-1",
      taskId: task.id,
      roundId: round.id,
      roleId: rev.id,
      candidateId: cand.candidateId,
      sessionId: sessionChunk.id,
      prompt: dPriv.contextText,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: dPriv.id,
      visibility: [],
    });
    providerStore.recordAttemptStart({
      jobId: "job-priv-1",
      runId: "run-priv-1",
      attempt: 1,
      agentRequestId: rPriv.id,
      sessionId: sessionChunk.id,
      threadId: sessionChunk.threadId,
      mode: "resume",
    });
    providerStore.recordAttemptTurnId("job-priv-1", 1, "turn-priv-1");
    providerStore.recordAttemptTerminal({ jobId: "job-priv-1", attempt: 1, state: "succeeded" });

    // Now targetVisibility widens to [impl.id, rev.id] where rev-only source is no longer allowed -> rebuild_required!
    const dRebuildReq = prepareContextDelivery(store, {
      roleId: rev.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "del-priv-rebuild",
      sessionId: sessionChunk.id,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      targetVisibility: [impl.id, rev.id],
    });
    assert.equal(dRebuildReq.state, "rebuild_required");
    assert.equal(dRebuildReq.rebuildReason, "visibility_revoked");
    assert.equal(dRebuildReq.contextText.includes("PRIVATE_REV_ONLY_SENTINEL"), false);

    // 5. Missing turnId on succeeded attempt -> state='unknown' (never ack!)
    const dNoTurn = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "del-noturn-1",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
    });
    const { request: rNoTurn } = await providerStore.createAgentRequest({
      requestId: "ar-noturn-1",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: dNoTurn.contextText,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: dNoTurn.id,
      visibility: [],
    });
    providerStore.recordAttemptStart({
      jobId: "job-noturn-1",
      runId: "run-noturn-1",
      attempt: 1,
      agentRequestId: rNoTurn.id,
      sessionId: session.id,
      threadId: session.threadId,
      mode: "start",
    });
    providerStore.recordAttemptTerminal({ jobId: "job-noturn-1", attempt: 1, state: "succeeded" });
    assert.equal(getContextDelivery(store, dNoTurn.id).state, "unknown");

    // 6. List projections bounded
    const listed = listContextDeliveries(store, { roleId: impl.id });
    assert.equal(listed.available, true);
    assert.ok(listed.items.length >= 2);
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P3-T03 round-002: CTX-F01 rejects omitted/truncated/altered contextText, CTX-F02 blocks stale prepared delivery on reuse/bind, CTX-F03 tracks ResourceStore consumers", async () => {
  const { draftRound, draftTask } = await import("../../packages/collaboration/drafts.ts");
  const { postMessage } = await import("../../packages/memory/messages.ts");
  const { ResourceStore, readAllStoredResources } = await import("../../packages/memory/resource-store.ts");
  const { releaseContextDeliveryResource } = await import("../../packages/memory/context.ts");

  const base = mkdtempSync(join(resolveTestRoot(), "pa-p3t03-r2-"));
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "file.txt"), "hello\n", "utf8");
  const store = WorkspaceStore.initialize(proj, "P3-T03 Round2 Test", [
    { name: "Impl", kind: "implementation" },
  ]);
  const providerStore = new ProviderStore(store);
  try {
    const impl = store.listRoles()[0]!;
    const task = draftTask(store, "R2 Task", "t-r2-1");
    const round = draftRound(store, task.id, "R2 Round", "r-r2-1");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["file.txt"],
      exclusions: [],
      operationId: "cand-r2-1",
    });
    const msg = postMessage(store, { roleId: impl.id, author: "User", body: "baseline", requestId: "m-r2-1" });
    const kDraft = createKnowledge(store, {
      text: "CRITICAL_CTX_FACT_123",
      sourceRefs: [{ kind: "message", id: msg.id, version: 1 }],
      requestId: "k-r2-1",
    });
    const kConf = confirmKnowledge(store, kDraft.id, { expectedVersion: kDraft.version, requestId: "kc-r2-1" });

    // CTX-F01: Omitted, truncated, and altered contextText MUST be rejected at createAgentRequest
    const d1 = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "r2-f01-del-1",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
    });

    for (const [label, badPrompt] of [
      ["omitted", "PREFIX ONLY WITHOUT CONTEXT"],
      ["truncated", `PREFIX\n${d1.contextText.slice(0, Math.floor(d1.contextText.length / 2))}`],
      ["altered", `PREFIX\n${d1.contextText.replace("CRITICAL_CTX_FACT_123", "TAMPERED_FACT")}`],
    ] as const) {
      await assert.rejects(
        () =>
          providerStore.createAgentRequest({
            requestId: `ar-bad-${label}`,
            taskId: task.id,
            roundId: round.id,
            roleId: impl.id,
            candidateId: cand.candidateId,
            sessionId: null,
            prompt: badPrompt,
            backend: "codex-app-server",
            model: "gpt-5.4",
            memberConfigVersion: 1,
            memberConfigFingerprint: null,
            purpose: "planning",
            contextDeliveryId: d1.id,
            visibility: [],
          }),
        /verbatim|REQUEST_CONFLICT/,
      );
      const reqCheck = store.db
        .prepare("SELECT id FROM agent_requests WHERE request_id = ?")
        .get(`ar-bad-${label}`);
      assert.equal(reqCheck, undefined, `bad prompt (${label}) must not persist agent_request`);
    }

    // CTX-F03: Delivery resource MUST be registered in ResourceStore with active consumer while planned
    const resBeforeAck = readAllStoredResources(store).find(
      (r) => r.path === `.personal-agent/runtime/context-deliveries/${d1.id}.json`,
    );
    assert.ok(resBeforeAck);
    assert.equal(resBeforeAck.materialized, true);
    assert.equal(
      resBeforeAck.consumers.some((c) => c.consumerId === `context-delivery:${d1.id}` && c.state === "active"),
      true,
    );

    // Add independent foreign consumer to verify shared consumers stay independent
    const resStore = new ResourceStore(store);
    resStore.retain({
      projectId: store.projectId,
      resourceId: resBeforeAck.resourceId,
      operationId: "retain-foreign-r2",
      consumer: {
        consumerId: "foreign-inspector",
        taskId: task.id,
        roundId: round.id,
        reason: "independent audit",
        releaseCondition: "manual",
        nextTrigger: "none",
      },
    });

    // Valid prefix + verbatim contextText + suffix binds & acknowledges, releasing ONLY delivery's own consumer
    const goodPrompt = `VALID_PREFIX\n${d1.contextText}\nVALID_SUFFIX`;
    const { request: goodReq } = await providerStore.createAgentRequest({
      requestId: "ar-good-f01",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: goodPrompt,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: d1.id,
      visibility: [],
    });
    const sess = providerStore.createSession({
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      backend: "codex-app-server",
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thread-r2-1",
      model: "gpt-5.4",
      purpose: "planning",
      visibility: [],
      effectivePolicy: computeEffectivePolicy("implementation", cand.sourcePath, "planning"),
    });
    providerStore.recordAttemptStart({
      jobId: "job-r2-1",
      runId: "run-r2-1",
      attempt: 1,
      agentRequestId: goodReq.id,
      sessionId: sess.id,
      threadId: sess.threadId,
      mode: "start",
    });
    providerStore.recordAttemptTurnId("job-r2-1", 1, "turn-r2-1");
    providerStore.recordAttemptTerminal({ jobId: "job-r2-1", attempt: 1, state: "succeeded" });
    assert.equal(getContextDelivery(store, d1.id).state, "acknowledged");

    const resAfterAck = readAllStoredResources(store).find((r) => r.resourceId === resBeforeAck.resourceId)!;
    assert.equal(
      resAfterAck.consumers.find((c) => c.consumerId === `context-delivery:${d1.id}`)?.state,
      "released",
    );
    assert.equal(
      resAfterAck.consumers.find((c) => c.consumerId === "foreign-inspector")?.state,
      "active",
    );

    // CTX-F02: invalidateKnowledge -> same requestId re-entry AND createAgentRequest both rejected & marked rebuild_required
    const dStale = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "r2-f02-stale",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
    });
    invalidateKnowledge(store, kConf.id, {
      expectedVersion: kConf.version,
      requestId: "ki-r2-1",
      reason: "fact withdrawn",
    });

    assert.throws(
      () =>
        prepareContextDelivery(store, {
          roleId: impl.id,
          taskId: task.id,
          roundId: round.id,
          purpose: "planning",
          candidateId: cand.candidateId,
          requestId: "r2-f02-stale",
          sessionId: null,
          backend: "codex-app-server",
          memberConfigVersion: 1,
          memberConfigFingerprint: null,
        }),
      (err) => err instanceof CollaborationError && err.code === "conflict",
    );
    assert.equal(getContextDelivery(store, dStale.id).state, "rebuild_required");

    await assert.rejects(
      () =>
        providerStore.createAgentRequest({
          requestId: "ar-stale-f02",
          taskId: task.id,
          roundId: round.id,
          roleId: impl.id,
          candidateId: cand.candidateId,
          sessionId: null,
          prompt: dStale.contextText,
          backend: "codex-app-server",
          model: "gpt-5.4",
          memberConfigVersion: 1,
          memberConfigFingerprint: null,
          purpose: "planning",
          contextDeliveryId: dStale.id,
          visibility: [],
        }),
      /cannot be bound|stale/,
    );
    assert.equal(
      store.db.prepare("SELECT id FROM agent_requests WHERE request_id = 'ar-stale-f02'").get(),
      undefined,
    );

    // Explicit disposal releases stale delivery consumer idempotently
    assert.equal(releaseContextDeliveryResource(store, dStale.id, "dispose-stale-r2"), true);
    assert.equal(releaseContextDeliveryResource(store, dStale.id, "dispose-stale-r2"), false);
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P3-T03 round-003: CTX-F02 blocks stale bound request at verifyAgentRequestForExecution and CTX-F03 recovers interrupted resource registration idempotently", async () => {
  const { draftRound, draftTask } = await import("../../packages/collaboration/drafts.ts");
  const { postMessage } = await import("../../packages/memory/messages.ts");
  const {
    readAllStoredResources,
    RESOURCE_KEY_PREFIX,
    RESOURCE_OP_KEY_PREFIX,
  } = await import("../../packages/memory/resource-store.ts");

  const base = mkdtempSync(join(resolveTestRoot(), "pa-p3t03-r3-"));
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "file.txt"), "hello r3\n", "utf8");
  const store = WorkspaceStore.initialize(proj, "P3-T03 Round3 Test", [
    { name: "Impl", kind: "implementation" },
  ]);
  const providerStore = new ProviderStore(store);
  try {
    const impl = store.listRoles()[0]!;
    const task = draftTask(store, "R3 Task", "t-r3-1");
    const round = draftRound(store, task.id, "R3 Round", "r-r3-1");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["file.txt"],
      exclusions: [],
      operationId: "cand-r3-1",
    });
    const msg = postMessage(store, { roleId: impl.id, author: "User", body: "r3 baseline", requestId: "m-r3-1" });
    const k1Draft = createKnowledge(store, {
      text: "R3_STALE_TARGET_FACT",
      sourceRefs: [{ kind: "message", id: msg.id, version: 1 }],
      requestId: "k-r3-1",
    });
    const k1 = confirmKnowledge(store, k1Draft.id, { expectedVersion: k1Draft.version, requestId: "kc-r3-1" });
    const k2Draft = createKnowledge(store, {
      text: "R3_UNCHANGED_CONTROL_FACT",
      sourceRefs: [{ kind: "message", id: msg.id, version: 1 }],
      requestId: "k-r3-2",
    });
    const k2 = confirmKnowledge(store, k2Draft.id, { expectedVersion: k2Draft.version, requestId: "kc-r3-2" });

    // -------------------------------------------------------------------------
    // CTX-F02: Pre-send freshness check in ProviderStore.verifyAgentRequestForExecution
    // -------------------------------------------------------------------------
    const dWillStale = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "r3-f02-del-stale",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      sourceIds: [k1.id],
    });
    const { request: reqWillStale } = await providerStore.createAgentRequest({
      requestId: "r3-f02-ar-stale",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: `PREFIX\n${dWillStale.contextText}`,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: dWillStale.id,
      visibility: [],
    });

    // Positive control before invalidation: verifyAgentRequestForExecution succeeds
    const verifiedBefore = await providerStore.verifyAgentRequestForExecution(reqWillStale.id);
    assert.equal(verifiedBefore.request.id, reqWillStale.id);

    // Positive control bound to k2 (remains valid after k1 is invalidated)
    const dControl = prepareContextDelivery(store, {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "r3-f02-del-ctrl",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      sourceIds: [k2.id],
    });
    const { request: reqControl } = await providerStore.createAgentRequest({
      requestId: "r3-f02-ar-ctrl",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: `PREFIX\n${dControl.contextText}`,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: dControl.id,
      visibility: [],
    });

    // Legacy control without contextDeliveryId (must remain compatible)
    const { request: reqLegacy } = await providerStore.createAgentRequest({
      requestId: "r3-f02-ar-legacy",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "LEGACY_PROMPT_NO_DELIVERY",
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      visibility: [],
    });

    // Invalidate k1 AFTER createAgentRequest but BEFORE execution
    invalidateKnowledge(store, k1.id, {
      expectedVersion: k1.version,
      requestId: "ki-r3-1",
      reason: "withdrawn after request binding",
    });

    await assert.rejects(
      () => providerStore.verifyAgentRequestForExecution(reqWillStale.id),
      /stale|rebuild required|REQUEST_CONFLICT/,
    );
    assert.equal(getContextDelivery(store, dWillStale.id).state, "rebuild_required");

    // Unchanged control and legacy request still verify cleanly
    assert.equal((await providerStore.verifyAgentRequestForExecution(reqControl.id)).request.id, reqControl.id);
    assert.equal((await providerStore.verifyAgentRequestForExecution(reqLegacy.id)).request.id, reqLegacy.id);

    // -------------------------------------------------------------------------
    // CTX-F03: Interruption recovery on prepareContextDelivery same-requestId re-entry
    // -------------------------------------------------------------------------
    const r3Input = {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning" as const,
      candidateId: cand.candidateId,
      requestId: "r3-f03-reentry-1",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      sourceIds: [k2.id],
    };
    const dRec = prepareContextDelivery(store, r3Input);
    const relPath = `.personal-agent/runtime/context-deliveries/${dRec.id}.json`;
    const absPath = join(store.root, relPath);
    const expectedConsumerId = `context-delivery:${dRec.id}`;

    const assertHealthyResource = () => {
      assert.equal(fs.existsSync(absPath), true, "metadata file must exist");
      const matches = readAllStoredResources(store).filter(
        (r) => r.projectId === store.projectId && r.path === relPath,
      );
      assert.equal(matches.length, 1, "must have exactly one ResourceStore record");
      assert.equal(matches[0]!.materialized, true, "resource must be materialized");
      const ownConsumers = matches[0]!.consumers.filter((c) => c.consumerId === expectedConsumerId);
      assert.equal(ownConsumers.length, 1, "must have exactly one own consumer");
      assert.equal(ownConsumers[0]!.state, "active", "own consumer must be active");
      return matches[0]!;
    };

    const initialRec = assertHealthyResource();

    // Boundary 1: SQL committed, metadata file missing, ResourceStore record missing
    fs.rmSync(absPath, { force: true });
    store.db.prepare("DELETE FROM requests WHERE key = ? OR key = ?").run(
      `${RESOURCE_KEY_PREFIX}${initialRec.resourceId}`,
      `${RESOURCE_OP_KEY_PREFIX}ctx-del-reg:${dRec.id}`,
    );
    assert.equal(readAllStoredResources(store).filter((r) => r.path === relPath).length, 0);

    const recovered1 = prepareContextDelivery(store, r3Input);
    assert.equal(recovered1.id, dRec.id);
    const recAfter1 = assertHealthyResource();

    // Boundary 2: SQL committed, metadata file exists, ResourceStore record missing
    store.db.prepare("DELETE FROM requests WHERE key = ? OR key = ?").run(
      `${RESOURCE_KEY_PREFIX}${recAfter1.resourceId}`,
      `${RESOURCE_OP_KEY_PREFIX}ctx-del-reg:${dRec.id}`,
    );
    assert.equal(fs.existsSync(absPath), true);
    assert.equal(readAllStoredResources(store).filter((r) => r.path === relPath).length, 0);

    const recovered2 = prepareContextDelivery(store, r3Input);
    assert.equal(recovered2.id, dRec.id);
    const recAfter2 = assertHealthyResource();

    // Boundary 3: SQL committed, metadata file exists, ResourceStore registered with materialized=false
    const rawOpRow = store.db
      .prepare("SELECT result FROM requests WHERE key = ?")
      .get(`${RESOURCE_KEY_PREFIX}${recAfter2.resourceId}`) as { result: string };
    const unmatObj = JSON.parse(rawOpRow.result) as Record<string, unknown>;
    unmatObj.materialized = false;
    unmatObj.rootIdentity = null;
    store.db
      .prepare("UPDATE requests SET result = ? WHERE key = ?")
      .run(JSON.stringify(unmatObj), `${RESOURCE_KEY_PREFIX}${recAfter2.resourceId}`);
    assert.equal(
      readAllStoredResources(store).find((r) => r.resourceId === recAfter2.resourceId)?.materialized,
      false,
    );

    const recovered3 = prepareContextDelivery(store, r3Input);
    assert.equal(recovered3.id, dRec.id);
    assertHealthyResource();

    // Repeated healthy re-entry stays idempotent with no duplicate resources or consumers
    const recovered4 = prepareContextDelivery(store, r3Input);
    assert.equal(recovered4.id, dRec.id);
    assertHealthyResource();

    // Tampered metadata file (wrong deliveryId) MUST be rejected rather than silently overwritten
    const tamperedContent = JSON.stringify({ deliveryId: "other-delivery-id", projectId: store.projectId });
    writeFileSync(absPath, tamperedContent, "utf8");
    assert.throws(
      () => prepareContextDelivery(store, r3Input),
      (err) => err instanceof CollaborationError && err.code === "conflict",
    );
    assert.equal(fs.readFileSync(absPath, "utf8"), tamperedContent, "tampered file must not be silently overwritten");
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P3-T03 round-004: CTX-F03 validates full authoritative delivery metadata semantically, rejects field/nested/type/missing tampering, and preserves formatting/bind/in_flight positive controls", async () => {
  const { draftRound, draftTask } = await import("../../packages/collaboration/drafts.ts");
  const { postMessage } = await import("../../packages/memory/messages.ts");
  const { readAllStoredResources } = await import("../../packages/memory/resource-store.ts");

  const base = mkdtempSync(join(resolveTestRoot(), "pa-p3t03-r4-"));
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "file.txt"), "hello r4\n", "utf8");
  const store = WorkspaceStore.initialize(proj, "P3-T03 Round4 Test", [
    { name: "Impl", kind: "implementation" },
  ]);
  const providerStore = new ProviderStore(store);
  try {
    const impl = store.listRoles()[0]!;
    const task = draftTask(store, "R4 Task", "t-r4-1");
    const round = draftRound(store, task.id, "R4 Round", "r-r4-1");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["file.txt"],
      exclusions: [],
      operationId: "cand-r4-1",
    });
    const msg = postMessage(store, { roleId: impl.id, author: "User", body: "r4 baseline", requestId: "m-r4-1" });
    const kDraft = createKnowledge(store, {
      text: "R4_AUTHORITATIVE_FACT",
      sourceRefs: [{ kind: "message", id: msg.id, version: 1 }],
      requestId: "k-r4-1",
    });
    const kConf = confirmKnowledge(store, kDraft.id, { expectedVersion: kDraft.version, requestId: "kc-r4-1" });

    const reqInput = {
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning" as const,
      candidateId: cand.candidateId,
      requestId: "r4-f03-meta-1",
      sessionId: null,
      backend: "codex-app-server",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      sourceIds: [kConf.id],
    };

    const d = prepareContextDelivery(store, reqInput);
    const relPath = `.personal-agent/runtime/context-deliveries/${d.id}.json`;
    const absPath = join(store.root, relPath);
    const originalRaw = fs.readFileSync(absPath, "utf8");
    const originalObj = JSON.parse(originalRaw) as Record<string, unknown>;
    assert.ok(Array.isArray(originalObj.sources) && originalObj.sources.length === 1);

    const assertOwnConsumerActive = () => {
      const rec = readAllStoredResources(store).find((r) => r.projectId === store.projectId && r.path === relPath);
      assert.ok(rec, "resource must stay registered");
      assert.equal(rec.materialized, true);
      const own = rec.consumers.filter((c) => c.consumerId === `context-delivery:${d.id}`);
      assert.equal(own.length, 1);
      assert.equal(own[0]!.state, "active", "own consumer must remain active on rejection");
    };

    const assertTamperRejected = (label: string, mutatedObj: Record<string, unknown>) => {
      const alteredRaw = JSON.stringify(mutatedObj, null, 2);
      writeFileSync(absPath, alteredRaw, "utf8");
      assert.throws(
        () => prepareContextDelivery(store, reqInput),
        (err) => err instanceof CollaborationError && err.code === "conflict",
        `tamper case '${label}' must throw CollaborationError('conflict')`,
      );
      assert.equal(fs.readFileSync(absPath, "utf8"), alteredRaw, `tamper case '${label}' must preserve file bytes`);
      assertOwnConsumerActive();
    };

    // 1. Five boundary.mjs altered-field counterexamples
    for (const field of ["roleId", "taskId", "roundId", "payloadHash", "sources"] as const) {
      const copy = structuredClone(originalObj);
      copy[field] = field === "sources" ? [] : "FOREIGN_OR_TAMPERED";
      assertTamperRejected(`altered-${field}`, copy);
    }

    // 2. Missing required field, unexpected extra field, wrong type, and nested source modification
    {
      const missingRole = structuredClone(originalObj);
      delete missingRole.roleId;
      assertTamperRejected("missing-roleId", missingRole);

      const extraField = structuredClone(originalObj);
      extraField.injected = "evil";
      assertTamperRejected("extra-field", extraField);

      const wrongType = structuredClone(originalObj);
      wrongType.contextBytes = String(wrongType.contextBytes);
      assertTamperRejected("wrong-type-contextBytes", wrongType);

      const nestedSource = structuredClone(originalObj);
      const srcs = nestedSource.sources as Array<Record<string, unknown>>;
      srcs[0]!.hash = "0".repeat(64);
      assertTamperRejected("nested-source-hash", nestedSource);
    }

    // 3. Positive control: unchanged original metadata accepted
    writeFileSync(absPath, originalRaw, "utf8");
    assert.equal(prepareContextDelivery(store, reqInput).id, d.id);

    // 4. Positive control: formatting-only & reversed-key-order JSON accepted semantically
    const reversedObj: Record<string, unknown> = {};
    for (const key of Object.keys(originalObj).reverse()) {
      reversedObj[key] = originalObj[key];
    }
    const reformattedRaw = JSON.stringify(reversedObj);
    writeFileSync(absPath, reformattedRaw, "utf8");
    assert.equal(prepareContextDelivery(store, reqInput).id, d.id);
    assert.equal(fs.readFileSync(absPath, "utf8"), reformattedRaw, "formatting-only match does not needlessly rewrite");

    // 5. Positive control: legitimate bind -> re-entry accepted, and tampering payloadHash after bind rejected
    const { request: boundReq } = await providerStore.createAgentRequest({
      requestId: "r4-f03-ar-1",
      taskId: task.id,
      roundId: round.id,
      roleId: impl.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: `PREFIX\n${d.contextText}`,
      backend: "codex-app-server",
      model: "gpt-5.4",
      memberConfigVersion: 1,
      memberConfigFingerprint: null,
      purpose: "planning",
      contextDeliveryId: d.id,
      visibility: [],
    });
    assert.equal(prepareContextDelivery(store, reqInput).id, d.id);
    const boundRaw = fs.readFileSync(absPath, "utf8");
    const boundObj = JSON.parse(boundRaw) as Record<string, unknown>;
    assert.ok(typeof boundObj.payloadHash === "string" && boundObj.payloadHash.length === 64);

    // Tampering payloadHash back to null after bind must be rejected
    const clearedHash = structuredClone(boundObj);
    clearedHash.payloadHash = null;
    assertTamperRejected("post-bind-cleared-payloadHash", clearedHash);
    writeFileSync(absPath, boundRaw, "utf8");

    // 6. Positive control: legitimate in_flight transition (both synced and lagging-planned recovery)
    const sess = providerStore.createSession({
      roleId: impl.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      backend: "codex-app-server",
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thread-r4-1",
      model: "gpt-5.4",
      purpose: "planning",
      visibility: [],
      effectivePolicy: computeEffectivePolicy("implementation", cand.sourcePath, "planning"),
    });
    providerStore.recordAttemptStart({
      jobId: "job-r4-1",
      runId: "run-r4-1",
      attempt: 1,
      agentRequestId: boundReq.id,
      sessionId: sess.id,
      threadId: sess.threadId,
      mode: "start",
    });
    // Synced in_flight re-entry succeeds
    assert.equal(prepareContextDelivery(store, reqInput).state, "in_flight");
    // Lagging pre-flight 'planned' metadata file recovers cleanly to 'in_flight'
    writeFileSync(absPath, boundRaw, "utf8");
    assert.equal(prepareContextDelivery(store, reqInput).state, "in_flight");
    assert.equal((JSON.parse(fs.readFileSync(absPath, "utf8")) as Record<string, unknown>).state, "in_flight");
    assertOwnConsumerActive();
  } finally {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("task graph keeps identity across fan-out, merges, return handoffs and reopen", async () => {
  const { buildProjection } = await import("../../packages/graph/projection.ts");
  const root = mkdtempSync(join(resolveTestRoot(), "pa-linked-tasks-"));
  let store = WorkspaceStore.initialize(root, "Linked tasks", [
    { id: "impl", name: "Impl", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
  ]);
  try {
    writeFileSync(join(root, "a.ts"), "v1");
    const collab = new CollaborationStore(store);
    const a = store.createConversation({ title: "A" });
    const b = store.createConversation({ title: "B" });
    const c = store.createConversation({ title: "C" });
    const src = store.sendMessage({ author: "owner", conversationId: a.id, body: "shared" });
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const task = store.createDraftTask("Same title", "task-" + n);
      const round = store.createDraftRound(task.id, "Round", "round-" + n);
      ids.push(task.id);
      const candidate = await createCandidate(store, {
        projectId: store.projectId, taskId: task.id, roundId: round.id,
        inputs: ["a.ts"], exclusions: [], operationId: "candidate-" + n,
      });
      await collab.createPlan({
        requestId: "plan-" + n, taskId: task.id, roundId: round.id, sourceMessageId: src.id,
        candidateId: candidate.candidateId, title: "Same title", body: "Change",
        paths: [{path: "a.ts", operation: "modify"}],
        inputs: [{ path: "a.ts", hash: sha256Text("v1") }],
        acceptance: [{id: "A1", assertion: "ok"}], visibility: n === 1 ? ["review"] : [],
      });
    }
    const before = buildProjection(store);
    assert.equal(before.messageBindings[src.id], undefined);
    const transfer = (fromConversationId: string, toConversationId: string, taskId?: string, message = src.id) =>
      store.handoffConversation({ fromConversationId, toConversationId, taskId, content: "same", sourceMessageIds: [message] });
    assert.throws(() => transfer(b.id, c.id, ids[0]), { code: "invalid_input" });
    assert.throws(() => transfer(a.id, c.id, "bogus"), { code: "invalid_input" });
    assert.throws(() => transfer(a.id, a.id, ids[0]), { code: "invalid_input" });
    assert.equal(store.listConversationHandoffs().length, 0);
    const textOnly = transfer(a.id, c.id);
    assert.equal(buildProjection(store).messageBindings[textOnly.message.id], undefined);
    const first = transfer(a.id, b.id, ids[0]);
    const second = transfer(a.id, b.id, ids[1]);
    assert.throws(() => transfer(b.id, c.id, ids[0], second.message.id), { code: "invalid_input" });
    assert.throws(() => transfer(b.id, c.id, ids[0], src.id), { code: "invalid_input" });
    transfer(b.id, c.id, ids[0], first.message.id);
    transfer(b.id, a.id, ids[0], first.message.id);
    const privateMsg = store.sendMessage({ author: "owner", conversationId: a.id, body: "private", audience: ["review"] });
    const restricted = transfer(a.id, b.id, ids[0], privateMsg.id);
    assert.equal(store.isMessageVisible(restricted.message.id, "impl"), false);
    store.close();
    store = WorkspaceStore.open(root);
    const graph = buildProjection(store);
    assert.deepEqual(graph.nodes, before.nodes);
    assert.deepEqual(graph.edges, before.edges);
    assert.notEqual(graph.revision, before.revision);
    assert.deepEqual(new Set(graph.taskConversations[ids[0]]), new Set([a.id, b.id, c.id]));
    assert.deepEqual(new Set(graph.taskConversations[ids[1]]), new Set([a.id, b.id]));
    assert.equal(graph.messageBindings[first.message.id].taskId, ids[0]);
    assert.equal(graph.messageBindings[second.message.id].taskId, ids[1]);
    const filtered = buildProjection(store, { viewerRoleId: "impl" });
    assert.equal(filtered.taskConversations[ids[0]], undefined);
    assert.equal(filtered.messageBindings[first.message.id], undefined);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
